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

// ffmpeg path
const FFMPEG_DIR = (() => {
  if (process.env.FFMPEG_DIR && fs.existsSync(process.env.FFMPEG_DIR)) {
    return process.env.FFMPEG_DIR;
  }
  const exeDir = path.dirname(process.execPath);
  const p2 = path.join(exeDir, "bin");
  if (fs.existsSync(p2)) return p2;
  return path.join(__dirname, "bin");
})();

// yt-dlp path
const YTDLP_EXE = (() => {
  if (process.env.FFMPEG_DIR) {
    const p1 = path.join(process.env.FFMPEG_DIR, "yt-dlp.exe");
    if (fs.existsSync(p1)) return p1;
  }
  const exeDir = path.dirname(process.execPath);
  const p2 = path.join(exeDir, "bin", "yt-dlp.exe");
  if (fs.existsSync(p2)) return p2;
  const p3 = path.join(exeDir, "yt-dlp.exe");
  if (fs.existsSync(p3)) return p3;

  const local = path.join(__dirname, "bin", "yt-dlp.exe");
  if (fs.existsSync(local)) return local;

  return "yt-dlp.exe";
})();

app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  const indexPath = path.join(__dirname, "public", "index.html");
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.status(404).send("Cannot find index.html");
});

// Platform detection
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

  if (host.includes("youtube.com") || host.includes("youtu.be")) {
    return { key: "youtube", label: "YouTube", supported: true };
  }
  if (host.includes("facebook.com") || host.includes("fb.watch")) {
    return { key: "facebook", label: "Facebook", supported: true };
  }
  if (host.includes("instagram.com")) {
    return { key: "instagram", label: "Instagram", supported: true };
  }

  return { key: "generic", label: "通用網頁", supported: true };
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

const VALID_BROWSERS = ["chrome", "edge", "firefox", "brave", "opera", "vivaldi", "chromium"];
function cookieArgs(browser) {
  return VALID_BROWSERS.includes(browser) ? ["--cookies-from-browser", browser] : [];
}

// Download metadata storage
const downloadMeta = {};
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

// Load metadata on startup
for (const r of loadDlHistory()) {
  if (r.id && r.filepath && fs.existsSync(r.filepath)) {
    downloadMeta[r.id] = { filepath: r.filepath, title: r.title };
  }
}

// APIs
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

app.get("/api/file/:id", (req, res) => {
  const id = req.params.id;
  const meta = downloadMeta[id];
  if (!meta || !fs.existsSync(meta.filepath)) {
    return res.status(404).send("檔案不存在");
  }
  const ext = path.extname(meta.filepath);
  const safeName = (meta.title || id) + ext;
  res.download(meta.filepath, safeName);
});

// Fetch video info
app.get("/api/info", (req, res) => {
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

  const proc = spawn(YTDLP_EXE, args, {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });

  let data = "";
  let err = "";
  proc.stdout.on("data", (chunk) => (data += chunk.toString("utf-8")));
  proc.stderr.on("data", (chunk) => (err += chunk.toString("utf-8")));
  proc.on("close", (code) => {
    if (code !== 0) {
      return res.status(500).json({
        error: err || `${platform.label} 影片資訊解析失敗。`,
        platform,
      });
    }
    try {
      const info = JSON.parse(data);
      res.json({
        platform: platform.label,
        title: info.title,
        thumbnail: info.thumbnail,
        duration: info.duration,
        formats: (info.formats || []).map((f) => ({
          format_id: f.format_id,
          ext: f.ext,
          resolution: f.resolution || `${f.width}x${f.height}`,
          filesize: f.filesize || f.filesize_approx,
          note: f.format_note,
        })),
      });
    } catch (e) {
      res.status(500).json({ error: "解析 JSON 錯誤：" + e.message });
    }
  });
});

// Playlist fetch
app.get("/api/playlist", (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "缺少 URL" });

  const args = [
    ...buildBaseArgs(),
    "--flat-playlist",
    "--dump-json",
    url,
  ];
  const proc = spawn(YTDLP_EXE, args, {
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
        const item = JSON.parse(s);
        items.push({
          title: item.title,
          url: item.url || `https://www.youtube.com/watch?v=${item.id}`,
          duration: item.duration,
        });
      } catch {}
    }
    res.json({ count: items.length, items });
  });
});

// ── SSE-based download endpoint (純 HTTP，Tauri WebView 相容) ──
const activeSSEProcs = {};

app.get("/api/download", (req, res) => {
  const { url, mode, quality, title, clipStart, clipEnd, cookies } = req.query;
  const platform = getPlatform(url);
  if (!platform.supported) {
    res.status(400).json({ error: platform.error });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const outTemplate = path.join(DOWNLOAD_DIR, `${id}.%(ext)s`);

  let args = [...buildBaseArgs(), "--newline", "--progress"];

  if (mode === "subtitle") {
    args.push("--skip-download", "--write-subs", "--write-auto-subs",
      "--sub-langs", "zh-Hant,zh-TW,zh,zh-Hans,zh-CN,en",
      "--convert-subs", "srt");
  } else if (mode === "audio") {
    args.push("-x", "--audio-format", "mp3", "--audio-quality", "0",
      "--embed-thumbnail", "--embed-metadata");
  } else {
    const fmt = quality
      ? `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]/best`
      : "bestvideo+bestaudio/best";
    args.push("-f", fmt, "--merge-output-format", "mp4",
      "--embed-metadata", "--embed-chapters");
  }

  const ts = (s) => String(s || "").trim();
  if (ts(clipStart) || ts(clipEnd)) {
    const section = `*${ts(clipStart) || "0:00"}-${ts(clipEnd) || "inf"}`;
    args.push("--download-sections", section, "--force-keyframes-at-cuts");
  }

  args.push(...cookieArgs(cookies || ""));
  args.push("-o", outTemplate, url);

  const proc = spawn(YTDLP_EXE, args, {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  activeSSEProcs[id] = proc;

  proc.stdout.on("data", (chunk) => {
    const text = chunk.toString("utf-8");
    const match = text.match(
      /\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+\w+)\s+at\s+([\d.]+\w+\/s|Unknown speed)\s+ETA\s+([\d:]+|Unknown)/
    );
    if (match) {
      send("progress", {
        percent: parseFloat(match[1]),
        size: match[2],
        speed: match[3],
        eta: match[4],
      });
    }
  });

  proc.stderr.on("data", (chunk) => {
    send("log", { text: chunk.toString("utf-8") });
  });

  proc.on("close", (code) => {
    delete activeSSEProcs[id];
    if (code === 0) {
      const files = fs.readdirSync(DOWNLOAD_DIR)
        .filter((f) => f.startsWith(id))
        .map((f) => ({ name: f, time: fs.statSync(path.join(DOWNLOAD_DIR, f)).mtimeMs }))
        .sort((a, b) => b.time - a.time);

      if (files.length > 0) {
        const filepath = path.join(DOWNLOAD_DIR, files[0].name);
        const ext = path.extname(files[0].name);
        downloadMeta[id] = { filepath, title: title || id };
        let size = 0;
        try { size = fs.statSync(filepath).size; } catch {}
        recordDownload({ id, title: title || id, filename: (title || id) + ext, mode: mode || "video", ext, size, ts: Date.now(), filepath });
        send("done", { id, filename: (title || id) + ext, downloadUrl: `/api/file/${id}` });
      } else {
        send("error", { msg: mode === "subtitle" ? "這支影片沒有可下載的字幕" : "下載完成但找不到檔案" });
      }
    } else {
      send("error", { msg: `${platform.label} 下載失敗。` });
    }
    res.end();
  });

  req.on("close", () => {
    if (activeSSEProcs[id]) {
      try { activeSSEProcs[id].kill(); } catch {}
      delete activeSSEProcs[id];
    }
  });
});

app.get("/api/download/cancel/:id", (req, res) => {
  const proc = activeSSEProcs[req.params.id];
  if (proc) {
    try { proc.kill(); } catch {}
    delete activeSSEProcs[req.params.id];
  }
  res.json({ ok: true });
});

// Socket.io connection for download progress
io.on("connection", (socket) => {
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
    const outTemplate = path.join(DOWNLOAD_DIR, `${id}.%(ext)s`);

    let args = [
      ...buildBaseArgs(),
      "--newline",
      "--progress",
    ];

    if (mode === "subtitle") {
      args.push("--skip-download", "--write-subs", "--write-auto-subs",
        "--sub-langs", "zh-Hant,zh-TW,zh,zh-Hans,zh-CN,en",
        "--convert-subs", "srt");
    } else if (mode === "audio") {
      args.push("-x", "--audio-format", "mp3", "--audio-quality", "0",
        "--embed-thumbnail", "--embed-metadata");
    } else {
      const fmt = quality
        ? `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]/best`
        : "bestvideo+bestaudio/best";
      args.push("-f", fmt, "--merge-output-format", "mp4",
        "--embed-metadata", "--embed-chapters");
    }

    const ts = (s) => String(s || "").trim();
    if (ts(clipStart) || ts(clipEnd)) {
      const section = `*${ts(clipStart) || "0:00"}-${ts(clipEnd) || "inf"}`;
      args.push("--download-sections", section, "--force-keyframes-at-cuts");
    }

    args.push(...cookieArgs(cookiesBrowser));
    args.push("-o", outTemplate, url);

    const proc = spawn(YTDLP_EXE, args, {
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    socket.activeProc = proc;

    proc.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf-8");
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
      socket.emit("log", chunk.toString("utf-8"));
    });

    proc.on("close", (code) => {
      socket.activeProc = null;
      if (socket.cancelled) {
        socket.cancelled = false;
        try {
          fs.readdirSync(DOWNLOAD_DIR)
            .filter((f) => f.startsWith(id))
            .forEach((f) => { try { fs.unlinkSync(path.join(DOWNLOAD_DIR, f)); } catch {} });
        } catch {}
        socket.emit("cancelled");
        return;
      }

      if (code === 0) {
        const files = fs
          .readdirSync(DOWNLOAD_DIR)
          .filter((f) => f.startsWith(id))
          .map((f) => ({
            name: f,
            time: fs.statSync(path.join(DOWNLOAD_DIR, f)).mtimeMs,
          }))
          .sort((a, b) => b.time - a.time);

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
        socket.emit("error", `${platform.label} 下載失敗。`);
      }
    });

    socket.on("disconnect", () => {
      proc.kill();
    });
  });
});

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`YTGrab Lite server running on http://localhost:${PORT}`);
});
