const fs = require("fs");
const path = require("path");

const srcHtmlPath = path.join(__dirname, "..", "public", "index.html");
const destHtmlPath = path.join(__dirname, "public", "index.html");

if (!fs.existsSync(srcHtmlPath)) {
  console.error("找不到原始 public/index.html");
  process.exit(1);
}

let html = fs.readFileSync(srcHtmlPath, "utf8");

// 1. 替換標題描述與特點標籤 (Pills)
html = html.replace(
  /<p class="hero-desc">[\s\S]*?<\/p>/,
  `<p class="hero-desc">\n          下載多平台影片，並輕鬆擷取 MP3 音訊 — 全程在你的電腦本機安全完成\n        </p>`
);

html = html.replace(
  /<div class="feature-pills">[\s\S]*?<\/div>/s,
  `<div class="feature-pills">
          <span class="pill"><svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm3.7 5.7-4 4a1 1 0 0 1-1.4 0l-2-2a1 1 0 0 1 1.4-1.4L7 8.58l3.3-3.3a1 1 0 0 1 1.4 1.42z"/></svg>多平台下載</span>
          <span class="pill"><svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm3.7 5.7-4 4a1 1 0 0 1-1.4 0l-2-2a1 1 0 0 1 1.4-1.4L7 8.58l3.3-3.3a1 1 0 0 1 1.4 1.42z"/></svg>MP3 音訊擷取</span>
        </div>`
);

// 2. 移除切換標籤頁 (Tool Switcher)
html = html.replace(
  /<!-- Tool Switcher -->[\s\S]*?<!-- Theme color swatches -->/s,
  `<!-- Theme color swatches -->`
);

// 3. 移除非下載的其它 Tab 視窗 (Transcribe, Subtitle, Toolbox)
html = html.replace(
  /<!-- ============ TRANSCRIBE VIEW ============ -->[\s\S]*?<\/div><!-- \/view-toolbox -->/s,
  ""
);

// 4. 移除防盜認證密碼彈窗 (Password Overlay)
html = html.replace(
  /<!-- Password Overlay -->[\s\S]*?<\/div>\s*<\/div>/s,
  ""
);

// 5. 清理非必要的腳本標籤
html = html.replace(
  /<script src="batch-download\.js"><\/script>\s*<script src="download-history\.js"><\/script>\s*<script src="burn\.js"><\/script>\s*<script src="toolbox\.js"><\/script>\s*<script src="transcribe\.js"><\/script>/s,
  `<script src="download-history.js"></script>`
);

fs.writeFileSync(destHtmlPath, html, "utf8");
console.log("index.html 乾淨生成！已完美移除防盜彈窗與非必要腳本。");
