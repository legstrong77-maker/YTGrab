# YTGrab — 多平台影片下載器

一個美觀、快速、本機運行的 YouTube、Facebook Reels、Instagram Reels / 單篇影片下載工具。
使用 Node.js, Express, Socket.IO, yt-dlp 和 FFmpeg 打造。

## 🌟 特色功能

- **本機執行**：完全在你的電腦上處理，不經過第三方伺服器，安全私密。
- **多平台支援**：支援 YouTube、Facebook Reels、Instagram Reels / 單篇公開影片；Threads 目前暫不支援。
- **支援 4K 畫質**：自動抓取並合併最佳影像與音訊軌。
- **MP3 擷取**：直接將支援平台影片轉換為高品質 MP3 音檔。
- **即時進度**：透過 WebSocket 顯示毫秒級的下載進度、速度與預估剩餘時間。
- **影音工具箱**：下載後直接後製——轉檔／壓縮／裁切／GIF／旋轉／變速／淡入淡出／去人聲／浮水印／圖片疊加／混音配樂／直式短影音…，並可「一鍵串接」多步驟一次跑完（GPU 加速，失敗自動退回 CPU）。
- **自動上字幕**：AI 辨識語音 → 產生繁體字幕 → 校對編輯 → 燒錄進影片，字型／顏色／位置／畫質皆可調（需另啟逐字稿服務）。
- **現代化 UI**：採用玻璃擬態（Glassmorphism）設計的深色主題，提供極致的操作體驗。

## 🛠️ 安裝需求

在執行此專案之前，請確保您的系統已安裝以下工具：

1. **[Node.js](https://nodejs.org/)** (建議 v16 以上)
2. **[Python 3](https://www.python.org/)** (yt-dlp 需要)
3. **yt-dlp**: 影片下載核心引擎
   ```bash
   pip install -U yt-dlp
   ```
4. **FFmpeg**: 影音合併與轉碼工具。必須安裝並加入系統環境變數 (PATH)，或在 `server.js` 中指定其路徑。
5. **[Deno](https://deno.land/)** (JS runtime)：新版 yt-dlp 解析 YouTube 需要 JavaScript runtime，沒有的話某些畫質會抓不到、且擷取方式已被官方標為棄用。
   ```bash
   winget install DenoLand.Deno
   ```
   啟動器（`啟動全部.bat` / `背景啟動.vbs`）已把 deno 路徑加進 PATH。

## 🚀 快速開始

1. **複製專案並進入目錄**
2. **安裝依賴套件**
   ```bash
   npm install
   ```
3. **設定 FFmpeg 路徑**
   開啟 `server.js`，找到 `FFMPEG_DIR` 變數，將其修改為您電腦上 FFmpeg `bin` 資料夾的絕對路徑。如果您已經將 FFmpeg 加入了全域環境變數，可以將這個變數設為空字串或調整相關邏輯。
4. **啟動伺服器**
   ```bash
   npm start
   # 或
   node server.js
   ```
5. **開啟瀏覽器**
   前往 `http://localhost:3000` 即可開始下載影片！

## ✅ 支援狀態

- **YouTube / Shorts**：支援影片與 MP3。
- **Facebook Reels / 公開影片**：支援公開內容；私人或登入限定內容可能需要 cookies。
- **Instagram Reels / 公開單篇影片**：支援公開內容；私人或登入限定內容可能需要 cookies。
- **Threads**：目前 yt-dlp 尚未提供可靠支援，本工具會先擋下並提示。

## 🎬 影音工具箱與自動字幕

### 影音工具箱（「工具箱」分頁）

針對「下載紀錄」裡的影片直接後製，**不用重新上傳**。伺服器端用原生 FFmpeg，影像操作優先走 GPU（`h264_nvenc`），失敗自動退回 CPU（`libx264`）。

- 轉檔／音訊、壓縮、GIF、縮圖、九宮格預覽、音量正規化、直式短影音、旋轉、變速、章節切割、合併多支、淡入淡出、去人聲、音訊片段、文字浮水印、自動短影音（含智慧配樂）
- **裁切片段**：保留指定時間段（畫面＋聲音一起留下）。
- **圖片疊加**：把 PNG／Logo 貼到角落，可調位置、大小、透明度、邊距。
- **混音配樂**：把下載過的音樂混入或取代原聲，可調原聲／配樂音量與淡入淡出（配樂太短會自動循環補滿）。
- **Raw 指令**：進階——直接給 FFmpeg 參數（自動包成 `ffmpeg -i 來源 [你的參數] 輸出`），本機限定。
- **一鍵串接**：把多個「單進單出」操作排成清單依序跑完，前一步輸出即下一步輸入，只保留最終結果、中間檔自動清除。

### 自動上字幕（「字幕」分頁）

需另外啟動逐字稿服務（`transcribe_server.py`，預設 `http://localhost:8001`）。

1. 選影片 → 字幕來源：**🤖 自動辨識語音** ／ 歷史逐字稿 ／ 上傳 `.srt`。
2. AI 以 Whisper（`MediaTek-Research/Breeze-ASR-25`，GPU）辨識語音，並自動斷句（中文用 jieba 斷詞、不切在詞中間、長度平衡）。
3. **校對編輯**：逐句修改文字／時間、增刪句子、可調「每行字數」後一鍵重新斷句，並有即時樣式預覽。
4. **燒錄**：軟字幕（快、播放器可開關）或硬字幕（燒進畫面，字型／顏色／位置／外框／畫質可調）。

> 逐字稿服務的安裝見 `TRANSCRIBE_README.md` 與 `requirements-transcribe.txt`；GPU 加速需安裝 CUDA 版 PyTorch。可用 `啟動全部.bat` 一次啟動主站（3000）與逐字稿服務（8001）。

## 📁 資料夾結構

- `server.js`: 後端 Express 伺服器與 Socket.IO 邏輯（下載、工具箱、串接）。
- `transcribe_server.py`: 逐字稿／自動字幕服務（FastAPI + Whisper，預設埠 8001）。
- `public/`: 前端靜態檔案（`index.html`、`toolbox.js`、`burn.js`、`style.css` 等）。
- `downloads/`: 下載完成的影片與音檔預設存放位置（會自動建立）。
- `transcribe_work/`: 字幕辨識／燒錄的暫存與產物（會自動建立）。

## 📝 運作原理

1. **解析**：呼叫 `yt-dlp --dump-json` 獲取影片 Metadata 與可用格式。
2. **下載**：使用 `yt-dlp` 下載分離的影像軌與音訊軌。
3. **合併**：呼叫 `FFmpeg` 進行無損合併 (Mux) 產生 MP4，或轉碼為 MP3。
4. **回傳**：透過 Express API 將檔案提供給前端下載。

## 授權條款

MIT License
