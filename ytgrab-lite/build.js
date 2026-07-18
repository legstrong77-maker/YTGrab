const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const http = require("https");

// 注入 Cargo 到 PATH
const cargoPath = path.join(process.env.USERPROFILE || "C:\\Users\\User", ".cargo", "bin");
process.env.PATH = `${cargoPath};${process.env.PATH}`;

const WRAPPER_DIR = __dirname;
const BIN_DIR = path.join(WRAPPER_DIR, "bin");
const RESOURCES_DIR = path.join(WRAPPER_DIR, "resources");
const TEMP_DIR = path.join(WRAPPER_DIR, "temp");

// 確保目錄存在
[BIN_DIR, RESOURCES_DIR, TEMP_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`[INFO] 建立目錄: ${dir}`);
  }
});

// 1. 蒐集外部二進位檔案 (FFmpeg, Deno, yt-dlp)
console.log("\n====== [1/3] 蒐集外部二進位檔案 ======");

// 複製本機 FFmpeg
const localFfmpegDir = String.raw`C:\Users\User\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-8.1-full_build\bin`;
const ffmpegSrc = path.join(localFfmpegDir, "ffmpeg.exe");
const ffprobeSrc = path.join(localFfmpegDir, "ffprobe.exe");
const ffmpegDest = path.join(BIN_DIR, "ffmpeg.exe");
const ffprobeDest = path.join(BIN_DIR, "ffprobe.exe");

if (fs.existsSync(ffmpegSrc) && fs.existsSync(ffprobeSrc)) {
  fs.copyFileSync(ffmpegSrc, ffmpegDest);
  fs.copyFileSync(ffprobeSrc, ffprobeDest);
  console.log(`[OK] 已成功複製 FFmpeg 執行檔至: ${BIN_DIR}`);
} else {
  console.log(`[WARN] 未偵測到本機 WinGet FFmpeg。請手動將 ffmpeg.exe 與 ffprobe.exe 複製到: ${BIN_DIR}`);
}

// Deno 已停用：會導致 YouTube HTTP 403 Forbidden，不再打包進 bin/
// const localDenoDir = String.raw`C:\Users\User\AppData\Local\Microsoft\WinGet\Packages\DenoLand.Deno_Microsoft.Winget.Source_8wekyb3d8bbwe`;
// const denoSrc = path.join(localDenoDir, "deno.exe");
// const denoDest = path.join(BIN_DIR, "deno.exe");
//
// if (fs.existsSync(denoSrc)) {
//   fs.copyFileSync(denoSrc, denoDest);
//   console.log(`[OK] 已成功複製 Deno 執行檔至: ${BIN_DIR}`);
// } else {
//   console.log(`[WARN] 未偵測到本機 WinGet Deno。請確認您的環境中是否需要 Deno，或手動複製 deno.exe 到: ${BIN_DIR}`);
// }

// 下載最新的 yt-dlp.exe
const ytdlpDest = path.join(BIN_DIR, "yt-dlp.exe");
if (fs.existsSync(ytdlpDest) && fs.statSync(ytdlpDest).size < 1000000) {
  fs.unlinkSync(ytdlpDest);
}
if (!fs.existsSync(ytdlpDest)) {
  console.log("[INFO] 正在下載最新的 yt-dlp.exe...");
  const file = fs.createWriteStream(ytdlpDest);
  http.get("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe", (response) => {
    if (response.statusCode === 302 || response.statusCode === 301) {
      // 處理重導向
      http.get(response.headers.location, (redirectResp) => {
        redirectResp.pipe(file);
        file.on("finish", () => {
          file.close();
          console.log("[OK] yt-dlp.exe 下載完成。");
          compileNode();
        });
      });
    } else {
      response.pipe(file);
      file.on("finish", () => {
        file.close();
        console.log("[OK] yt-dlp.exe 下載完成。");
        compileNode();
      });
    }
  }).on("error", (err) => {
    fs.unlinkSync(ytdlpDest);
    console.error(`[ERROR] 下載 yt-dlp.exe 失敗: ${err.message}`);
    compileNode();
  });
} else {
  console.log("[OK] yt-dlp.exe 已存在，跳過下載。");
  compileNode();
}

// 2. 修補並編譯 Node.js server.js
function compileNode() {
  console.log("\n====== [2/3] 修補並編譯 Node.js 服務 ======");
  
  const serverSrc = path.join(WRAPPER_DIR, "server.js");
  const serverPatched = path.join(WRAPPER_DIR, "server-patched.js");

  if (!fs.existsSync(serverSrc)) {
    console.error(`[ERROR] 找不到原始 server.js，路徑: ${serverSrc}`);
    process.exit(1);
  }

  let code = fs.readFileSync(serverSrc, "utf8");
  
  // 替換 FFMPEG_DIR
  const targetStr = "const FFMPEG_DIR = process.env.FFMPEG_DIR || path.join(__dirname, \"bin\");";
  // 已是相對路徑，無須特別修補，但安全起見做一次寫入
  fs.writeFileSync(serverPatched, code, "utf8");

  // 使用 pkg 編譯 Node.js
  console.log("[INFO] 正在執行 pkg 編譯 Node.js... (這可能需要幾十秒)");
  const pkgResult = spawnSync(
    "npx",
    ["pkg", `"${serverPatched}"`, "--config", "package.json", "--targets", "node18-win-x64", "--output", `"${path.join(RESOURCES_DIR, "server.exe")}"`],
    { stdio: "inherit", shell: true }
  );

  if (pkgResult.status === 0) {
    console.log("[OK] server.exe 編譯完成，輸出至 resources/server.exe");
  } else {
    console.error("[ERROR] pkg 編譯失敗！請確認是否已安裝 pkg。");
  }

  // 刪除暫存檔
  if (fs.existsSync(serverPatched)) {
    try { fs.unlinkSync(serverPatched); } catch {}
  }

  buildTauri();
}

// 3. 建置 Tauri 案 (移除 Python 部分)
function buildTauri() {
  console.log("\n====== [3/3] 開始建置 Tauri 桌面應用程式 ======");
  
  // 把 bin 資料夾配置進 resources
  console.log("[INFO] 正在複製 bin/ 的依賴至 resources/bin/ 以便打包");
  const destBinDir = path.join(RESOURCES_DIR, "bin");
  if (!fs.existsSync(destBinDir)) {
    fs.mkdirSync(destBinDir, { recursive: true });
  }

  // 複製所有 bin 執行檔至 resources/bin
  fs.readdirSync(BIN_DIR).forEach((file) => {
    fs.copyFileSync(path.join(BIN_DIR, file), path.join(destBinDir, file));
  });
  console.log("[OK] 已將所有 bin 依賴準備就緒。");

  // 更新 tauri.conf.json 來打包 resources/ 底下的所有內容 (不包含 Python)
  const tauriConfPath = path.join(WRAPPER_DIR, "src-tauri", "tauri.conf.json");
  if (fs.existsSync(tauriConfPath)) {
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
    
    // 設定打包資源 (只打包 Node.js server.exe 與 bin 依賴)
    tauriConf.tauri.bundle.resources = [
      "../resources/server.exe",
      "../resources/bin/*"
    ];
    
    fs.writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2), "utf8");
    console.log("[OK] 已更新 tauri.conf.json 的 resources 設定。");
  }

  console.log("[INFO] 正在執行 npm run build 打包 Tauri...");
  const tauriBuildResult = spawnSync("npm", ["run", "build"], { stdio: "inherit", shell: true });

  if (tauriBuildResult.status === 0) {
    console.log("\n=======================================================");
    console.log("[CONGRATS] 桌面端打包完成！");
    console.log("免安裝的獨立執行檔已輸出在: src-tauri/target/release/bundle/nsis/");
    console.log("=======================================================");
  } else {
    console.error("[ERROR] Tauri 建置失敗，請確認 Rust 環境與環境變數設定。");
  }
}
