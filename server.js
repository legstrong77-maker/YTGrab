const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const os = require("os");
const DOWNLOAD_DIR = path.join(os.homedir(), "Downloads", "YTGrab");
if (!fs.existsSync(DOWNLOAD_DIR)) fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

// ffmpeg path - explicit location for yt-dlp
const FFMPEG_DIR = (() => {
  if (process.env.FFMPEG_DIR && fs.existsSync(process.env.FFMPEG_DIR)) {
    return process.env.FFMPEG_DIR;
  }
  const exeDir = path.dirname(process.execPath);
  const p2 = path.join(exeDir, "bin");
  if (fs.existsSync(p2)) return p2;
  return String.raw`C:\Users\User\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-8.1-full_build\bin`;
})();
const FFMPEG = path.join(FFMPEG_DIR, "ffmpeg.exe");
const FFPROBE = path.join(FFMPEG_DIR, "ffprobe.exe");
// drawtext 用字型（微軟正黑，支援中文）；路徑在 filter 內需跳脫冒號
const FONT = "C\\:/Windows/Fonts/msjh.ttc";

app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  const indexPath = path.join(__dirname, "public", "index.html");
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.status(404).send("Cannot find index.html");
});

// ffprobe 取得影片長度（秒），給進度估算用
function ffprobeDuration(file) {
  return new Promise((resolve) => {
    const pr = spawn(FFPROBE, [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=nw=1:nk=1", file,
    ]);
    let o = "";
    pr.stdout.on("data", (c) => (o += c.toString()));
    pr.on("close", () => {
      const d = parseFloat(o.trim());
      resolve(isFinite(d) ? d : 0);
    });
    pr.on("error", () => resolve(0));
  });
}
function parseFfmpegTime(line) {
  const m = line.match(/time=(\d+):(\d+):(\d+\.?\d*)/);
  if (!m) return null;
  return +m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]);
}
function runFfmpeg(args, duration, socket, onDone, fallbackArgs, cwd) {
  const proc = spawn(FFMPEG, args, cwd ? { cwd } : undefined);
  socket.activeProc = proc;
  proc.stderr.on("data", (c) => {
    const t = parseFfmpegTime(c.toString());
    if (t != null && duration > 0) {
      socket.emit("tool-progress", { percent: Math.min(99, Math.round((t / duration) * 100)) });
    }
  });
  proc.on("close", (code) => {
    socket.activeProc = null;
    if (socket.cancelled) {
      socket.cancelled = false;
      socket.emit("tool-cancelled");
      return;
    }
    if (code === 0) return onDone();
    if (fallbackArgs) return runFfmpeg(fallbackArgs, duration, socket, onDone, null, cwd);
    socket.emit("tool-error", "處理失敗（ffmpeg 退出碼 " + code + "）");
  });
  proc.on("error", (e) => socket.emit("tool-error", "無法啟動 ffmpeg：" + e.message));
}

function getPlatform(url) {
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return {
      key: "invalid",
      label: "無效網址",
      supported: false,
      error: "請貼上完整網址，例如 https://www.instagram.com/reel/...",
    };
  }

  if (host.includes("threads.net")) {
    return {
      key: "threads",
      label: "Threads",
      supported: false,
      error:
        "Threads 目前不穩定，yt-dlp 尚未提供可靠支援。請先使用 YouTube、Facebook Reels 或 Instagram 影片連結。",
    };
  }

  if (host.includes("youtube.com") || host.includes("youtu.be")) {
    return { key: "youtube", label: "YouTube", supported: true };
  }

  if (host.includes("facebook.com") || host.includes("fb.watch")) {
    return { key: "facebook", label: "Facebook", supported: true };
  }

  if (host.includes("instagram.com")) {
    return { key: "instagram", label: "Instagram", supported: true };
  }

  return {
    key: "unknown",
    label: "未支援平台",
    supported: false,
    error:
      "目前支援 YouTube、Facebook Reels、Instagram Reels / 單篇影片。Threads 先列為暫不支援。",
  };
}

function buildBaseArgs() {
  return [
    "--no-playlist",
    "--ffmpeg-location",
    FFMPEG_DIR,
    "--extractor-args",
    "youtube:player_client=android_vr,android",
  ];
}

// ── 自動短影音 helpers（技術參考 video-autopilot-kit / MIT，重寫為 Node）──
// BGM 高光偵測：用 ebur128 短期響度找最 energetic 的 dur 秒窗（Shorts 不從前奏播）
function findMusicHighlight(bgm, dur) {
  return new Promise((resolve) => {
    const pr = spawn(FFMPEG, ["-hide_banner", "-i", bgm, "-af", "ebur128", "-f", "null", "-"]);
    let err = "";
    pr.stderr.on("data", (c) => (err += c.toString()));
    pr.on("close", () => {
      const pts = [];
      for (const line of err.split("\n")) {
        const mt = line.match(/t:\s*([\d.]+)/);
        const ms = line.match(/S:\s*(-?[\d.]+|-?inf)/);
        if (mt && ms) pts.push([parseFloat(mt[1]), ms[1].includes("inf") ? -120 : parseFloat(ms[1])]);
      }
      if (pts.length < 5) return resolve(0);
      const total = pts[pts.length - 1][0];
      if (total <= dur + 0.5) return resolve(0);
      let bestT = 0, bestE = -1e9;
      for (let i = 0; i < pts.length; i++) {
        const t0 = pts[i][0];
        if (t0 + dur > total + 0.01) break;
        let sum = 0, n = 0;
        for (let j = i; j < pts.length && pts[j][0] <= t0 + dur; j++) { sum += pts[j][1]; n++; }
        if (n && sum / n > bestE) { bestE = sum / n; bestT = t0; }
      }
      resolve(Math.max(0, Math.round(bestT * 100) / 100));
    });
    pr.on("error", () => resolve(0));
  });
}
// 跑單一 ffmpeg 步驟（Promise + 可取消）
function ffmpegStep(args, socket, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args, cwd ? { cwd } : undefined);
    socket.activeProc = proc;
    let err = "";
    proc.stderr.on("data", (c) => (err += c.toString().slice(-300)));
    proc.on("close", (code) => {
      socket.activeProc = null;
      if (socket.cancelled) { socket.cancelled = false; return reject({ cancelled: true }); }
      code === 0 ? resolve() : reject(new Error(err.slice(-300)));
    });
    proc.on("error", (e) => reject(e));
  });
}
// 產生置中大字幕 ASS（單行白字＋黑邊，微軟正黑）
function writeShortAss(text, assPath) {
  const safe = String(text || "").replace(/[{}\\]/g, "").replace(/[\r\n]+/g, "\\N").slice(0, 120);
  const ass = "[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 2\n\n" +
    "[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n" +
    "Style: MAIN,Microsoft JhengHei,104,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,10,4,5,40,40,0,1\n\n" +
    "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
    "Dialogue: 0,0:00:00.00,9:59:59.00,MAIN,,0,0,0,,{\\an5\\pos(540,1180)}" + safe + "\n";
  fs.writeFileSync(assPath, ass, "utf-8");
}

// 取得影片寬度（圖片疊加用，依主畫面寬度縮放 logo）
function ffprobeWidth(src) {
  return new Promise((res) => {
    const pr = spawn(FFPROBE, ["-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width", "-of", "csv=p=0", src]);
    let out = "";
    pr.stdout.on("data", (c) => (out += c.toString()));
    pr.on("close", () => res(parseInt(out.trim(), 10) || 1280));
    pr.on("error", () => res(1280));
  });
}

// 解析 raw ffmpeg 參數字串成 argv（支援 " 與 ' 引號）
function parseArgString(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(s || ""))) !== null) {
    out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}

// 完成輸出：寫入下載紀錄並通知前端
function finalizeToolOutput(socket, newId, outPath, title, ext) {
  if (!fs.existsSync(outPath)) return socket.emit("tool-error", "完成但找不到輸出檔");
  const niceName = `${title}.${ext}`;
  downloadMeta[newId] = { filepath: outPath, title };
  let size = 0;
  try { size = fs.statSync(outPath).size; } catch {}
  recordDownload({
    id: newId, title, filename: niceName,
    mode: ext === "mp3" || ext === "wav" ? "audio" : "video",
    ext: "." + ext, size, ts: Date.now(), filepath: outPath,
  });
  socket.emit("tool-done", { id: newId, filename: niceName, downloadUrl: `/api/file/${newId}` });
}

function clampInt(v, lo, hi, def) {
  const n = parseInt(v, 10);
  return isNaN(n) ? def : Math.max(lo, Math.min(hi, n));
}

// 依 op + 參數組出 ffmpeg 參數（單進單出的工具；給「單次處理」與「串接」共用）
// 回傳 {outExt, args, fallbackArgs, label, cwd}；驗證錯誤回 {error}；未知 op 回 null
function buildToolArgs(op, p, src, newId, duration) {
  p = p || {};
  let outExt, args, fallbackArgs = null, label, cwd;
  if (op === "convert") {
    const fmt = ["mp4", "mkv", "mp3", "wav", "m4a", "flac", "opus"].includes(p.format) ? p.format : "mp4";
    outExt = fmt;
    label = "轉檔 " + fmt.toUpperCase();
    if (fmt === "mp3") args = ["-i", src, "-vn", "-c:a", "libmp3lame", "-q:a", "2"];
    else if (fmt === "wav") args = ["-i", src, "-vn", "-c:a", "pcm_s16le"];
    else if (fmt === "m4a") args = ["-i", src, "-vn", "-c:a", "aac", "-b:a", "192k"];
    else if (fmt === "flac") args = ["-i", src, "-vn", "-c:a", "flac"];
    else if (fmt === "opus") args = ["-i", src, "-vn", "-c:a", "libopus", "-b:a", "160k"];
    else args = ["-i", src, "-c", "copy"];
  } else if (op === "fade") {
    outExt = "mp4";
    label = "淡入淡出";
    const d = Math.max(0.2, Math.min(10, parseFloat(p.dur) || 1));
    const outSt = Math.max(0, (duration || d * 2) - d).toFixed(2);
    const vf = `fade=t=in:st=0:d=${d},fade=t=out:st=${outSt}:d=${d}`;
    const af = `afade=t=in:st=0:d=${d},afade=t=out:st=${outSt}:d=${d}`;
    args = ["-i", src, "-vf", vf, "-af", af, "-c:v", "h264_nvenc", "-cq", "23", "-c:a", "aac", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-vf", vf, "-af", af, "-c:v", "libx264", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart"];
  } else if (op === "vocal") {
    outExt = "mp4";
    label = "去人聲";
    args = ["-i", src, "-c:v", "copy", "-af", "pan=stereo|c0=c0-c1|c1=c1-c0", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"];
  } else if (op === "audioclip") {
    outExt = "mp3";
    label = "音訊片段";
    const ss = String(p.start || "0").trim() || "0";
    const toArg = String(p.end || "").trim() ? ["-to", String(p.end).trim()] : [];
    args = ["-ss", ss, ...toArg, "-i", src, "-vn", "-c:a", "libmp3lame", "-q:a", "2"];
  } else if (op === "watermark") {
    outExt = "mp4";
    label = "浮水印";
    const text = String(p.text || "").trim().slice(0, 200);
    if (!text) return { error: "請先輸入浮水印文字" };
    fs.writeFileSync(path.join(DOWNLOAD_DIR, `${newId}.wm.txt`), text, "utf-8");
    cwd = DOWNLOAD_DIR;
    const fs2 = clampInt(p.size, 10, 200, 32);
    const pos = {
      tl: "x=24:y=24", tr: "x=w-tw-24:y=24", bl: "x=24:y=h-th-24",
      br: "x=w-tw-24:y=h-th-24", center: "x=(w-tw)/2:y=(h-th)/2", bottom: "x=(w-tw)/2:y=h-th-30",
    }[p.pos] || "x=(w-tw)/2:y=h-th-30";
    const color = { white: "white", black: "black", yellow: "yellow", red: "red" }[p.color] || "white";
    const vf = `drawtext=fontfile='${FONT}':textfile=${newId}.wm.txt:${pos}:fontsize=${fs2}:fontcolor=${color}@0.9:box=1:boxcolor=black@0.4:boxborderw=8`;
    args = ["-i", src, "-vf", vf, "-c:v", "h264_nvenc", "-cq", "23", "-c:a", "copy", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-vf", vf, "-c:v", "libx264", "-crf", "20", "-c:a", "copy", "-movflags", "+faststart"];
  } else if (op === "compress") {
    outExt = "mp4";
    label = "壓縮";
    const cq = { high: "23", medium: "28", low: "33" }[p.quality] || "28";
    const vf = p.scale && p.scale !== "keep" ? ["-vf", "scale=-2:" + clampInt(p.scale, 144, 2160, 720)] : [];
    args = ["-i", src, "-c:v", "h264_nvenc", "-cq", cq, ...vf, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-c:v", "libx264", "-crf", cq, ...vf, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"];
  } else if (op === "gif") {
    outExt = "gif";
    label = "GIF";
    const fps = clampInt(p.fps, 1, 30, 12);
    const w = clampInt(p.width, 64, 1024, 400);
    const ss = String(p.start || "0").trim() || "0";
    const toArg = String(p.end || "").trim() ? ["-to", String(p.end).trim()] : [];
    args = ["-ss", ss, ...toArg, "-i", src, "-vf",
      `fps=${fps},scale=${w}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`];
  } else if (op === "thumb") {
    outExt = "jpg";
    label = "縮圖";
    args = ["-ss", String(p.time || "0").trim() || "0", "-i", src, "-frames:v", "1", "-q:v", "2"];
  } else if (op === "sheet") {
    outExt = "jpg";
    label = "九宮格預覽";
    const rate = duration > 0 ? Math.max(0.05, 9 / duration) : 1;
    args = ["-i", src, "-frames:v", "1", "-vf", `fps=${rate.toFixed(4)},scale=360:-1,tile=3x3`];
  } else if (op === "normalize") {
    outExt = "mp4";
    label = "音量正規化";
    args = ["-i", src, "-c:v", "copy", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"];
  } else if (op === "vertical") {
    outExt = "mp4";
    label = "直式短影音";
    const vf = p.fit === "crop"
      ? "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920"
      : "split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=20[bg];[b]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2";
    args = ["-i", src, "-vf", vf, "-c:a", "copy", "-c:v", "h264_nvenc", "-cq", "25", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-vf", vf, "-c:a", "copy", "-c:v", "libx264", "-crf", "23", "-movflags", "+faststart"];
  } else if (op === "rotate") {
    outExt = "mp4";
    label = "旋轉";
    const vf = p.dir === "ccw" ? "transpose=2" : p.dir === "180" ? "transpose=1,transpose=1" : "transpose=1";
    args = ["-i", src, "-vf", vf, "-c:a", "copy", "-c:v", "h264_nvenc", "-cq", "23", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-vf", vf, "-c:a", "copy", "-c:v", "libx264", "-crf", "20", "-movflags", "+faststart"];
  } else if (op === "speed") {
    outExt = "mp4";
    label = "變速";
    const rate = ["0.5", "1.5", "2"].includes(String(p.rate)) ? String(p.rate) : "2";
    args = ["-i", src, "-vf", `setpts=PTS/${rate}`, "-af", `atempo=${rate}`,
      "-c:v", "h264_nvenc", "-cq", "23", "-c:a", "aac", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-vf", `setpts=PTS/${rate}`, "-af", `atempo=${rate}`,
      "-c:v", "libx264", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart"];
  } else if (op === "trim") {
    outExt = "mp4";
    label = "裁切";
    const ss = String(p.start || "0").trim() || "0";
    const toArg = String(p.end || "").trim() ? ["-to", String(p.end).trim()] : [];
    args = ["-i", src, "-ss", ss, ...toArg, "-c:v", "h264_nvenc", "-cq", "23", "-c:a", "aac", "-movflags", "+faststart"];
    fallbackArgs = ["-y", "-i", src, "-ss", ss, ...toArg, "-c:v", "libx264", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart"];
  } else if (op === "raw") {
    const fmt = ["mp4", "mkv", "webm", "mov", "gif", "mp3", "wav", "m4a", "jpg", "png"].includes(p.format) ? p.format : "mp4";
    outExt = fmt;
    label = "Raw 指令";
    const userArgs = parseArgString(p.args);
    if (!userArgs.length) return { error: "請輸入 ffmpeg 參數（接在 -i 來源 之後）" };
    args = ["-i", src, ...userArgs];
  } else {
    return null;
  }
  return { outExt, args, fallbackArgs, label, cwd };
}

// 從瀏覽器讀 cookies（下載私人 / 需登入內容用）
const VALID_BROWSERS = ["chrome", "edge", "firefox", "brave", "opera", "vivaldi", "chromium"];
function cookieArgs(browser) {
  return VALID_BROWSERS.includes(browser) ? ["--cookies-from-browser", browser] : [];
}

// File download API - handles any filename safely
app.get("/api/file/:id", (req, res) => {
  const id = req.params.id;
  const meta = downloadMeta[id];
  if (!meta || !fs.existsSync(meta.filepath)) {
    return res.status(404).send("檔案不存在");
  }
  // Send with original title as download name
  const ext = path.extname(meta.filepath);
  const safeName = (meta.title || id) + ext;
  res.download(meta.filepath, safeName);
});

// Store download metadata: id -> { filepath, title }
const downloadMeta = {};

// 下載歷史持久化（重啟後 /api/file 仍可用）
const DL_HISTORY = path.join(DOWNLOAD_DIR, "history.json");
function loadDlHistory() {
  try {
    return JSON.parse(fs.readFileSync(DL_HISTORY, "utf-8"));
  } catch {
    return [];
  }
}
function saveDlHistory(list) {
  try {
    fs.writeFileSync(DL_HISTORY, JSON.stringify(list));
  } catch {}
}
function recordDownload(rec) {
  const list = loadDlHistory().filter((r) => r.id !== rec.id);
  list.unshift(rec);
  saveDlHistory(list.slice(0, 500));
}
// 啟動時把歷史載回 downloadMeta
for (const r of loadDlHistory()) {
  if (r.id && r.filepath && fs.existsSync(r.filepath)) {
    downloadMeta[r.id] = { filepath: r.filepath, title: r.title };
  }
}

// 下載歷史 API
app.get("/api/downloads", (req, res) => {
  const list = loadDlHistory().filter((r) => r.filepath && fs.existsSync(r.filepath));
  res.json(
    list.map((r) => ({
      id: r.id,
      title: r.title,
      filename: r.filename,
      mode: r.mode,
      ext: r.ext,
      size: r.size,
      ts: r.ts,
      downloadUrl: `/api/file/${r.id}`,
    }))
  );
});
app.delete("/api/downloads/:id", (req, res) => {
  const id = req.params.id;
  const list = loadDlHistory();
  const rec = list.find((r) => r.id === id);
  if (rec && rec.filepath) {
    try {
      fs.unlinkSync(rec.filepath);
    } catch {}
  }
  saveDlHistory(list.filter((r) => r.id !== id));
  delete downloadMeta[id];
  res.json({ ok: true });
});
app.delete("/api/downloads", (req, res) => {
  for (const r of loadDlHistory()) {
    if (r.filepath) {
      try {
        fs.unlinkSync(r.filepath);
      } catch {}
    }
    delete downloadMeta[r.id];
  }
  saveDlHistory([]);
  res.json({ ok: true });
});

// Fetch video info
app.get("/api/info", async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "缺少 URL" });

  const platform = getPlatform(url);
  if (!platform.supported) {
    return res.status(400).json({ error: platform.error, platform });
  }

  const args = [
    ...buildBaseArgs(),
    ...cookieArgs(req.query.cookies),
    "--dump-json",
    url,
  ];
  const proc = spawn("python", args, {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });

  let data = "";
  let err = "";
  proc.stdout.on("data", (chunk) => (data += chunk.toString("utf-8")));
  proc.stderr.on("data", (chunk) => (err += chunk.toString("utf-8")));
  proc.on("close", (code) => {
    if (code !== 0)
      return res.status(500).json({
        error:
          err ||
          `${platform.label} 影片資訊解析失敗。若是私人內容，可能需要登入 cookies。`,
        platform,
      });
    try {
      const info = JSON.parse(data);
      res.json({
        platform: platform.label,
        title: info.title,
        thumbnail: info.thumbnail,
        duration: info.duration,
        uploader: info.uploader,
        view_count: info.view_count,
        formats: (info.formats || [])
          .filter((f) => f.height && f.vcodec !== "none")
          .map((f) => ({
            format_id: f.format_id,
            ext: f.ext,
            resolution: `${f.width}x${f.height}`,
            height: f.height,
            fps: f.fps,
            filesize: f.filesize || f.filesize_approx,
          }))
          .filter(
            (f, i, arr) => arr.findIndex((x) => x.height === f.height) === i
          )
          .sort((a, b) => b.height - a.height),
      });
    } catch (e) {
      res.status(500).json({ error: "解析影片資訊失敗", platform });
    }
  });
});

// 影片資訊（ffprobe）
app.get("/api/probe/:id", (req, res) => {
  const meta = downloadMeta[req.params.id];
  if (!meta || !fs.existsSync(meta.filepath)) return res.status(404).json({ error: "找不到檔案" });
  const pr = spawn(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", meta.filepath]);
  let o = "";
  pr.stdout.on("data", (c) => (o += c.toString()));
  pr.on("close", () => {
    try {
      res.json(JSON.parse(o));
    } catch {
      res.status(500).json({ error: "解析失敗" });
    }
  });
  pr.on("error", () => res.status(500).json({ error: "無法執行 ffprobe" }));
});

// 在檔案總管開啟下載資料夾
app.post("/api/open-folder", (req, res) => {
  try {
    spawn("explorer.exe", [DOWNLOAD_DIR]);
  } catch {}
  res.json({ ok: true });
});

// 展開播放清單 → 回傳裡面每支影片的網址與標題
app.get("/api/playlist", (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "缺少 URL" });
  const args = [
    "-m", "yt_dlp",
    "--flat-playlist",
    "--dump-json",
    "--ffmpeg-location", FFMPEG_DIR,
    url,
  ];
  const proc = spawn("python", args, {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  let data = "";
  let err = "";
  proc.stdout.on("data", (c) => (data += c.toString("utf-8")));
  proc.stderr.on("data", (c) => (err += c.toString("utf-8")));
  proc.on("close", (code) => {
    if (code !== 0 && !data.trim()) {
      return res.status(500).json({ error: err || "無法解析播放清單" });
    }
    const items = [];
    for (const line of data.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      try {
        const e = JSON.parse(s);
        const vurl =
          e.url && /^https?:/.test(e.url)
            ? e.url
            : e.id
            ? `https://www.youtube.com/watch?v=${e.id}`
            : null;
        if (vurl) items.push({ url: vurl, title: e.title || vurl });
      } catch {}
    }
    if (!items.length) {
      return res.status(400).json({ error: "這個網址不是播放清單，或裡面沒有影片" });
    }
    res.json({ count: items.length, items });
  });
});

// Socket.io for download with progress
io.on("connection", (socket) => {
  // 取消：殺掉這個 socket 目前正在跑的子程序（下載 / 工具）
  socket.on("cancel", () => {
    socket.cancelled = true;
    if (socket.activeProc) {
      try { socket.activeProc.kill(); } catch {}
    }
  });

  socket.on("download", (opts) => {
    const { url, mode, quality, title, clipStart, clipEnd, cookiesBrowser } = opts;
    const platform = getPlatform(url);
    if (!platform.supported) {
      socket.emit("error", platform.error);
      return;
    }

    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    // Use ID-based filename to avoid encoding issues on Windows
    const outTemplate = path.join(DOWNLOAD_DIR, `${id}.%(ext)s`);

    let args = [
      ...buildBaseArgs(),
      "--newline",
      "--progress",
    ];

    if (mode === "subtitle") {
      // 只抓字幕檔（人工優先、自動 fallback），轉成 srt
      // 指定明確語言（避免 en.* 展開成上百種自動翻譯 → 大量請求觸發 429）
      args.push("--skip-download", "--write-subs", "--write-auto-subs",
        "--sub-langs", "zh-Hant,zh-TW,zh,zh-Hans,zh-CN,en",
        "--convert-subs", "srt");
    } else if (mode === "audio") {
      // 嵌入封面圖與中繼資料：下載的 MP3 在播放器會顯示專輯封面與標題
      args.push("-x", "--audio-format", "mp3", "--audio-quality", "0",
        "--embed-thumbnail", "--embed-metadata");
    } else {
      const fmt = quality
        ? `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]/best`
        : "bestvideo+bestaudio/best";
      args.push("-f", fmt, "--merge-output-format", "mp4",
        "--embed-metadata", "--embed-chapters");
    }

    // 剪裁：只下載指定時間段（a→b）
    const ts = (s) => String(s || "").trim();
    if (ts(clipStart) || ts(clipEnd)) {
      const section = `*${ts(clipStart) || "0:00"}-${ts(clipEnd) || "inf"}`;
      args.push("--download-sections", section, "--force-keyframes-at-cuts");
    }

    // 私人 / 需登入內容：用瀏覽器 cookies
    args.push(...cookieArgs(cookiesBrowser));

    args.push("-o", outTemplate, url);

    const proc = spawn("python", args, {
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    socket.activeProc = proc;

    proc.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf-8");
      // parse progress
      const match = text.match(
        /\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+\w+)\s+at\s+([\d.]+\w+\/s|Unknown speed)\s+ETA\s+([\d:]+|Unknown)/
      );
      if (match) {
        socket.emit("progress", {
          percent: parseFloat(match[1]),
          size: match[2],
          speed: match[3],
          eta: match[4],
        });
      }
    });

    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf-8");
      socket.emit("log", text);
    });

    proc.on("close", (code) => {
      socket.activeProc = null;
      if (socket.cancelled) {
        socket.cancelled = false;
        // 清掉被取消下載的半成品（.part 等）
        try {
          fs.readdirSync(DOWNLOAD_DIR)
            .filter((f) => f.startsWith(id))
            .forEach((f) => { try { fs.unlinkSync(path.join(DOWNLOAD_DIR, f)); } catch {} });
        } catch {}
        socket.emit("cancelled");
        return;
      }
      if (code === 0) {
        // Find the output file (id.mp4 or id.mp3 etc.)
        const files = fs
          .readdirSync(DOWNLOAD_DIR)
          .filter((f) => f.startsWith(id))
          .map((f) => ({
            name: f,
            time: fs.statSync(path.join(DOWNLOAD_DIR, f)).mtimeMs,
          }))
          .sort((a, b) => b.time - a.time);

        // 字幕模式：可能有多種語言，依偏好挑（繁中優先），且優先 .srt
        if (mode === "subtitle" && files.length > 1) {
          const PREF = ["zh-hant", "zh-tw", "zh-hk", "zh-hans", "zh-cn", "zh", "en"];
          const score = (n) => {
            const low = n.toLowerCase();
            const li = PREF.findIndex((l) => low.includes("." + l + "."));
            return (low.endsWith(".srt") ? 0 : 100) + (li < 0 ? 50 : li);
          };
          files.sort((a, b) => score(a.name) - score(b.name));
        }

        if (files.length > 0) {
          const filepath = path.join(DOWNLOAD_DIR, files[0].name);
          const ext = path.extname(files[0].name);
          downloadMeta[id] = { filepath, title: title || id };
          let size = 0;
          try {
            size = fs.statSync(filepath).size;
          } catch {}
          recordDownload({
            id,
            title: title || id,
            filename: (title || id) + ext,
            mode: mode || "video",
            ext,
            size,
            ts: Date.now(),
            filepath,
          });
          socket.emit("done", {
            id,
            filename: (title || id) + ext,
            downloadUrl: `/api/file/${id}`,
          });
        } else {
          socket.emit("error", mode === "subtitle" ? "這支影片沒有可下載的字幕" : "下載完成但找不到檔案");
        }
      } else {
        socket.emit(
          "error",
          `${platform.label} 下載失敗。若是私人內容或限登入內容，可能需要 cookies。`
        );
      }
    });

    socket.on("disconnect", () => {
      proc.kill();
    });
  });

  // 影片工具箱：拿下載紀錄裡的影片做後製（轉檔/壓縮/GIF/縮圖）
  socket.on("tool", async (opts) => {
    const { sourceId, op, params } = opts || {};
    const meta = downloadMeta[sourceId];
    if (!meta || !fs.existsSync(meta.filepath)) {
      socket.emit("tool-error", "找不到來源檔，請從下載紀錄重新選擇");
      return;
    }
    const src = meta.filepath;
    const baseTitle = meta.title || sourceId;
    const newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const p = params || {};
    const duration = await ffprobeDuration(src);

    // 特例：章節切割（輸出多段，各自進下載紀錄）
    if (op === "split") {
      const seg = clampInt(p.segLen, 3, 7200, 60);
      const tmpl = path.join(DOWNLOAD_DIR, `${newId}_part_%03d.mp4`);
      const proc = spawn(FFMPEG, ["-y", "-i", src, "-c", "copy", "-f", "segment",
        "-segment_time", String(seg), "-reset_timestamps", "1", tmpl]);
      socket.activeProc = proc;
      proc.stderr.on("data", (c) => {
        const t = parseFfmpegTime(c.toString());
        if (t != null && duration > 0) socket.emit("tool-progress", { percent: Math.min(99, Math.round((t / duration) * 100)) });
      });
      proc.on("close", (code) => {
        socket.activeProc = null;
        if (socket.cancelled) { socket.cancelled = false; socket.emit("tool-cancelled"); return; }
        if (code !== 0) return socket.emit("tool-error", "切割失敗（ffmpeg 退出碼 " + code + "）");
        const parts = fs.readdirSync(DOWNLOAD_DIR).filter((f) => f.startsWith(`${newId}_part_`)).sort();
        if (!parts.length) return socket.emit("tool-error", "切割完成但找不到分段");
        const items = parts.map((f, idx) => {
          const id2 = `${newId}p${idx}`;
          const fp = path.join(DOWNLOAD_DIR, f);
          let size = 0;
          try { size = fs.statSync(fp).size; } catch {}
          const name = `${baseTitle}_第${String(idx + 1).padStart(2, "0")}段.mp4`;
          downloadMeta[id2] = { filepath: fp, title: `${baseTitle} 第${idx + 1}段` };
          recordDownload({ id: id2, title: `${baseTitle} 第${idx + 1}段`, filename: name, mode: "video", ext: ".mp4", size, ts: Date.now(), filepath: fp });
          return { filename: name, downloadUrl: `/api/file/${id2}` };
        });
        socket.emit("tool-done", { multi: true, count: items.length, items, filename: `已切成 ${items.length} 段（已加入下載紀錄）` });
      });
      proc.on("error", (e) => socket.emit("tool-error", "無法啟動 ffmpeg：" + e.message));
      return;
    }

    const built = buildToolArgs(op, p, src, newId, duration);
    if (built === null) { socket.emit("tool-error", "未知操作"); return; }
    if (built.error) { socket.emit("tool-error", built.error); return; }
    let { outExt, args, fallbackArgs, label, cwd } = built;

    const outPath = path.join(DOWNLOAD_DIR, `${newId}.${outExt}`);
    const fullArgs = ["-y", ...args, outPath];
    if (fallbackArgs) fallbackArgs = [...fallbackArgs, outPath];

    runFfmpeg(
      fullArgs,
      duration,
      socket,
      () => {
        if (!fs.existsSync(outPath)) {
          socket.emit("tool-error", "處理完成但找不到輸出檔");
          return;
        }
        const niceName = `${baseTitle} (${label}).${outExt}`;
        downloadMeta[newId] = { filepath: outPath, title: `${baseTitle} (${label})` };
        let size = 0;
        try { size = fs.statSync(outPath).size; } catch {}
        recordDownload({
          id: newId, title: `${baseTitle} (${label})`, filename: niceName,
          mode: outExt === "mp3" || outExt === "wav" ? "audio" : "video",
          ext: "." + outExt, size, ts: Date.now(), filepath: outPath,
        });
        socket.emit("tool-done", { id: newId, filename: niceName, downloadUrl: `/api/file/${newId}` });
      },
      fallbackArgs,
      cwd
    );
  });

  // 影片合併：把多支下載的影片接成一支（統一解析度後 concat）
  socket.on("merge", async (opts) => {
    const ids = (opts && opts.sourceIds) || [];
    if (!Array.isArray(ids) || ids.length < 2) {
      socket.emit("tool-error", "請至少選擇 2 支影片");
      return;
    }
    const srcs = ids.map((id) => downloadMeta[id]).filter((m) => m && fs.existsSync(m.filepath));
    if (srcs.length < 2) {
      socket.emit("tool-error", "找不到足夠的來源檔，請重新選擇");
      return;
    }
    const newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const outPath = path.join(DOWNLOAD_DIR, `${newId}.mp4`);

    const inputs = [];
    srcs.forEach((m) => inputs.push("-i", m.filepath));
    let filter = "";
    srcs.forEach((_, i) => {
      filter += `[${i}:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:-1:-1,setsar=1[v${i}];`;
    });
    srcs.forEach((_, i) => (filter += `[v${i}][${i}:a]`));
    filter += `concat=n=${srcs.length}:v=1:a=1[v][a]`;
    const common = [...inputs, "-filter_complex", filter, "-map", "[v]", "-map", "[a]"];
    const args = ["-y", ...common, "-c:v", "h264_nvenc", "-cq", "23", "-c:a", "aac", "-movflags", "+faststart", outPath];
    const fallbackArgs = ["-y", ...common, "-c:v", "libx264", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart", outPath];

    let total = 0;
    for (const m of srcs) total += await ffprobeDuration(m.filepath);

    runFfmpeg(args, total, socket, () => {
      if (!fs.existsSync(outPath)) {
        socket.emit("tool-error", "合併完成但找不到輸出檔");
        return;
      }
      const niceName = `合併影片 (${srcs.length}支).mp4`;
      const title = `合併影片（${srcs.map((m) => m.title).join(" + ").slice(0, 60)}）`;
      downloadMeta[newId] = { filepath: outPath, title };
      let size = 0;
      try { size = fs.statSync(outPath).size; } catch {}
      recordDownload({ id: newId, title, filename: niceName, mode: "video", ext: ".mp4", size, ts: Date.now(), filepath: outPath });
      socket.emit("tool-done", { id: newId, filename: niceName, downloadUrl: `/api/file/${newId}` });
    }, fallbackArgs);
  });

  // 自動短影音：來源影片 → 直式 9:16 + 大字幕 + 智慧配樂（BGM 從下載過的音樂挑）
  socket.on("shortmaker", async (opts) => {
    const { sourceId, bgmId, caption, fit } = opts || {};
    const meta = downloadMeta[sourceId];
    if (!meta || !fs.existsSync(meta.filepath)) {
      socket.emit("tool-error", "找不到來源影片，請重新選擇");
      return;
    }
    const bgmMeta = bgmId && downloadMeta[bgmId] && fs.existsSync(downloadMeta[bgmId].filepath) ? downloadMeta[bgmId] : null;
    const newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const baseTitle = meta.title || sourceId;
    const vert = path.join(DOWNLOAD_DIR, `${newId}_vert.mp4`);
    const capOut = path.join(DOWNLOAD_DIR, `${newId}_cap.mp4`);
    const assFile = path.join(DOWNLOAD_DIR, `${newId}.ass`);
    const outPath = path.join(DOWNLOAD_DIR, `${newId}.mp4`);
    const vf = fit === "crop"
      ? "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30"
      : "split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=20[bg];[b]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30";
    const enc = (extra) => ["-c:v", "h264_nvenc", "-cq", "23", ...extra];
    const cleanup = () => { for (const f of [vert, capOut, assFile]) { try { fs.unlinkSync(f); } catch {} } };

    try {
      socket.emit("tool-progress", { percent: 10 });
      // 1) 直式（有 BGM → 去掉原音；無 BGM → 保留原音）
      await ffmpegStep(["-y", "-v", "error", "-i", meta.filepath, "-vf", vf,
        ...(bgmMeta ? ["-an"] : ["-c:a", "aac"]), ...enc([]), vert], socket);

      socket.emit("tool-progress", { percent: 45 });
      // 2) 字幕（選填）— 相對路徑 + cwd 避開 Windows 路徑跳脫
      let cur = vert;
      if (caption && caption.trim()) {
        writeShortAss(caption, assFile);
        await ffmpegStep(["-y", "-v", "error", "-i", path.basename(vert),
          "-vf", "ass=" + path.basename(assFile), ...(bgmMeta ? ["-an"] : ["-c:a", "copy"]),
          ...enc([]), path.basename(capOut)], socket, DOWNLOAD_DIR);
        cur = capOut;
      }

      socket.emit("tool-progress", { percent: 75 });
      // 3) 配樂（選填）— 找高光段 + 壓縮壓平 + 淡入淡出 + loop
      if (bgmMeta) {
        const dur = await ffprobeDuration(cur);
        const start = await findMusicHighlight(bgmMeta.filepath, dur);
        const fo = Math.max(0.3, dur - 1.2).toFixed(2);
        const af = `[1:a]acompressor=threshold=-24dB:ratio=4:attack=15:release=200:makeup=3,volume=0.5,afade=t=in:st=0:d=0.3,afade=t=out:st=${fo}:d=1.2[a]`;
        await ffmpegStep(["-y", "-v", "error", "-i", cur, "-ss", String(start),
          "-stream_loop", "-1", "-i", bgmMeta.filepath, "-filter_complex", af,
          "-map", "0:v:0", "-map", "[a]", "-t", String(dur),
          "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", outPath], socket);
      } else {
        fs.copyFileSync(cur, outPath);
      }

      cleanup();
      if (!fs.existsSync(outPath)) return socket.emit("tool-error", "完成但找不到輸出檔");
      const niceName = `${baseTitle} (短影音).mp4`;
      downloadMeta[newId] = { filepath: outPath, title: `${baseTitle} (短影音)` };
      let size = 0;
      try { size = fs.statSync(outPath).size; } catch {}
      recordDownload({ id: newId, title: `${baseTitle} (短影音)`, filename: niceName, mode: "video", ext: ".mp4", size, ts: Date.now(), filepath: outPath });
      socket.emit("tool-done", { id: newId, filename: niceName, downloadUrl: `/api/file/${newId}` });
    } catch (e) {
      cleanup();
      if (e && e.cancelled) socket.emit("tool-cancelled");
      else socket.emit("tool-error", "自動短影音失敗：" + ((e && e.message) || "未知錯誤"));
    }
  });

  // 圖片/Logo 疊加：把上傳的圖片貼到影片角落（可調大小、透明度、位置）
  socket.on("overlay", async (opts) => {
    const { sourceId, image, imageName, pos, scale, opacity, margin } = opts || {};
    const meta = downloadMeta[sourceId];
    if (!meta || !fs.existsSync(meta.filepath)) return socket.emit("tool-error", "找不到來源影片，請重新選擇");
    if (!image) return socket.emit("tool-error", "請先選擇要疊加的圖片");
    const newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const baseTitle = meta.title || sourceId;
    const ext = (path.extname(imageName || "") || ".png").toLowerCase();
    const logo = path.join(DOWNLOAD_DIR, `${newId}.logo${/^\.(png|jpe?g|webp|gif|bmp)$/.test(ext) ? ext : ".png"}`);
    const outPath = path.join(DOWNLOAD_DIR, `${newId}.mp4`);
    const cleanup = () => { try { fs.unlinkSync(logo); } catch {} };
    try {
      fs.writeFileSync(logo, Buffer.from(image));
      const w = await ffprobeWidth(meta.filepath);
      const sc = Math.max(2, Math.min(100, parseInt(scale, 10) || 18));
      const px = Math.max(16, Math.round((w * sc) / 100));
      const alpha = Math.max(0, Math.min(1, (parseInt(opacity, 10) || 100) / 100));
      const M = Math.max(0, Math.min(400, parseInt(margin, 10) || 24));
      const POS = { tl: `${M}:${M}`, tr: `W-w-${M}:${M}`, bl: `${M}:H-h-${M}`,
        br: `W-w-${M}:H-h-${M}`, center: `(W-w)/2:(H-h)/2` }[pos] || `W-w-${M}:${M}`;
      const fc = `[1:v]format=rgba,colorchannelmixer=aa=${alpha.toFixed(3)},scale=${px}:-1[lg];[0:v][lg]overlay=${POS}[v]`;
      const base = ["-y", "-v", "error", "-i", meta.filepath, "-i", logo, "-filter_complex", fc,
        "-map", "[v]", "-map", "0:a?", "-c:a", "copy", "-movflags", "+faststart"];
      socket.emit("tool-progress", { percent: 25 });
      try {
        await ffmpegStep([...base, "-c:v", "h264_nvenc", "-cq", "23", outPath], socket);
      } catch (e) {
        if (e && e.cancelled) throw e;
        await ffmpegStep([...base, "-c:v", "libx264", "-crf", "20", outPath], socket);
      }
      cleanup();
      finalizeToolOutput(socket, newId, outPath, `${baseTitle} (浮水印圖)`, "mp4");
    } catch (e) {
      cleanup();
      if (e && e.cancelled) socket.emit("tool-cancelled");
      else socket.emit("tool-error", "圖片疊加失敗：" + ((e && e.message) || "未知錯誤"));
    }
  });

  // 混音 / 換背景音樂：把下載過的音樂混入或取代影片聲音（可調音量、淡入淡出）
  socket.on("audiomix", async (opts) => {
    const { sourceId, bgmId, mode, origVol, bgmVol, fade } = opts || {};
    const meta = downloadMeta[sourceId];
    if (!meta || !fs.existsSync(meta.filepath)) return socket.emit("tool-error", "找不到來源影片，請重新選擇");
    const bgm = bgmId && downloadMeta[bgmId] && fs.existsSync(downloadMeta[bgmId].filepath) ? downloadMeta[bgmId] : null;
    if (!bgm) return socket.emit("tool-error", "請選擇背景音樂（需先在「影片下載」下載過音檔）");
    const newId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const baseTitle = meta.title || sourceId;
    const outPath = path.join(DOWNLOAD_DIR, `${newId}.mp4`);
    try {
      const dur = await ffprobeDuration(meta.filepath);
      const bv = Math.max(0, Math.min(3, (parseInt(bgmVol, 10) || 50) / 100));
      const ov = Math.max(0, Math.min(3, (parseInt(origVol, 10) || 100) / 100));
      const fo = Math.max(0.3, (dur || 2) - 1.2).toFixed(2);
      const tail = fade ? `,afade=t=in:st=0:d=0.4,afade=t=out:st=${fo}:d=1.2` : "";
      let fc;
      if (mode === "replace") {
        fc = `[1:a]volume=${bv}${tail}[a]`;
      } else {
        fc = `[0:a]volume=${ov}[a0];[1:a]volume=${bv}[a1];[a0][a1]amix=inputs=2:duration=first:dropout_transition=0,volume=2${tail}[a]`;
      }
      socket.emit("tool-progress", { percent: 25 });
      await ffmpegStep(["-y", "-v", "error", "-i", meta.filepath, "-stream_loop", "-1", "-i", bgm.filepath,
        "-filter_complex", fc, "-map", "0:v:0", "-map", "[a]", "-t", String(dur || 0.1),
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", outPath], socket);
      finalizeToolOutput(socket, newId, outPath, `${baseTitle} (${mode === "replace" ? "換配樂" : "混音"})`, "mp4");
    } catch (e) {
      if (e && e.cancelled) socket.emit("tool-cancelled");
      else socket.emit("tool-error", "混音失敗：" + ((e && e.message) || "未知錯誤"));
    }
  });

  // 一鍵串接：多個單進單出的工具依序處理，前一步輸出當下一步輸入；只留最終結果
  socket.on("chain", async (opts) => {
    const { sourceId, steps } = opts || {};
    const meta = downloadMeta[sourceId];
    if (!meta || !fs.existsSync(meta.filepath)) return socket.emit("tool-error", "找不到來源影片，請重新選擇");
    if (!Array.isArray(steps) || !steps.length) return socket.emit("tool-error", "請先加入至少一個步驟");
    const chainId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const baseTitle = meta.title || sourceId;
    let cur = meta.filepath;
    const temps = [];     // 中間檔，最後刪掉（不含原始來源與最終輸出）
    const labels = [];
    try {
      for (let i = 0; i < steps.length; i++) {
        const { op, params } = steps[i] || {};
        const stepId = `${chainId}_s${i}`;
        const dur = await ffprobeDuration(cur);
        const built = buildToolArgs(op, params, cur, stepId, dur);
        if (built === null) throw new Error(`第 ${i + 1} 步：未知操作`);
        if (built.error) throw new Error(`第 ${i + 1} 步：${built.error}`);
        const outPath = path.join(DOWNLOAD_DIR, `${stepId}.${built.outExt}`);
        const base = ["-y", ...built.args, outPath];
        const fb = built.fallbackArgs ? [...built.fallbackArgs, outPath] : null;
        socket.emit("tool-progress", { percent: Math.round((i / steps.length) * 100), stage: `串接中… 第 ${i + 1}/${steps.length} 步：${built.label}` });
        try {
          await ffmpegStep(base, socket, built.cwd);
        } catch (e) {
          if (e && e.cancelled) throw e;
          if (fb) await ffmpegStep(fb, socket, built.cwd);
          else throw e;
        }
        if (!fs.existsSync(outPath)) throw new Error(`第 ${i + 1} 步（${built.label}）沒有產生輸出`);
        labels.push(built.label);
        if (cur !== meta.filepath) temps.push(cur);   // 上一個中間檔可刪
        cur = outPath;
      }
      for (const t of temps) { try { fs.unlinkSync(t); } catch {} }
      const finalExt = path.extname(cur).slice(1) || "mp4";
      socket.emit("tool-progress", { percent: 99, stage: "完成" });
      finalizeToolOutput(socket, `${chainId}_out`, cur, `${baseTitle} (串接 ${labels.length} 步)`, finalExt);
    } catch (e) {
      for (const t of temps) { try { fs.unlinkSync(t); } catch {} }
      try { if (cur !== meta.filepath) fs.unlinkSync(cur); } catch {}
      if (e && e.cancelled) socket.emit("tool-cancelled");
      else socket.emit("tool-error", "串接失敗：" + ((e && e.message) || "未知錯誤"));
    }
  });
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`YTGrab 多平台下載器已啟動：http://localhost:${PORT}`);
});
