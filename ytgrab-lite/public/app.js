// 主題色切換（記住偏好）
(() => {
  const ACCENTS = {
    red: ["#ff0844", "#ff4070", "255,8,68"],
    purple: ["#a855f7", "#c084fc", "168,85,247"],
    blue: ["#3b82f6", "#60a5fa", "59,130,246"],
    green: ["#10b981", "#34d399", "16,185,129"],
    orange: ["#f59e0b", "#fbbf24", "245,158,11"],
  };
  function apply(name) {
    const a = ACCENTS[name] || ACCENTS.red;
    const r = document.documentElement.style;
    r.setProperty("--accent", a[0]);
    r.setProperty("--accent2", a[1]);
    r.setProperty("--accent-rgb", a[2]);
    localStorage.setItem("ytgrab_accent", name);
    document.querySelectorAll("#themeBar .swatch").forEach((s) =>
      s.classList.toggle("active", s.dataset.accent === name)
    );
  }
  const saved = localStorage.getItem("ytgrab_accent") || "red";
  apply(saved);
  document.querySelectorAll("#themeBar .swatch").forEach((s) =>
    s.addEventListener("click", () => apply(s.dataset.accent))
  );
})();

// 桌面通知：長時間工作完成時，若分頁在背景就跳系統通知
window.notifyAsk = () => {
  try {
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
  } catch {}
};
window.notify = (title, body) => {
  try {
    if ("Notification" in window && Notification.permission === "granted" && document.hidden) {
      new Notification(title, { body: body || "", icon: "/icon.svg" });
    }
  } catch {}
};

// 全域 Toast 通知（其他腳本可呼叫 window.toast）
window.toast = (msg, type = "ok") => {
  const wrap = document.getElementById("toastWrap");
  if (!wrap) return;
  const t = document.createElement("div");
  t.className = "toast toast-" + type;
  t.textContent = msg;
  wrap.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  setTimeout(() => {
    t.classList.remove("show");
    setTimeout(() => t.remove(), 300);
  }, 2600);
};

// 全域錯誤監聽，避免任何未捕捉錯誤靜音
window.addEventListener("error", (e) => {
  if (window.toast) window.toast("畫面錯誤: " + (e.message || e), "err");
});
window.addEventListener("unhandledrejection", (e) => {
  const msg = e.reason ? (e.reason.message || String(e.reason)) : "未知的網路或請求拒絕";
  // 過濾 Tauri 內部 IPC Scope 警告（非功能性錯誤）
  if (msg.includes("Scope not defined") || msg.includes("tauri.app")) return;
  if (window.toast) window.toast("請求失敗: " + msg, "err");
});

(() => {
  const $ = (sel) => document.querySelector(sel);
  // socket.io 可能因 server 尚未就緒而失敗，用 try/catch 隔離，不影響解析按鈕
  let _io = null;
  try { if (typeof io === "function") _io = io(); } catch {}

  // Elements
  const urlInput = $("#urlInput");
  const clearBtn = $("#clearBtn");
  const fetchBtn = $("#fetchBtn");
  const loadingSection = $("#loadingSection");
  const infoSection = $("#infoSection");
  const progressSection = $("#progressSection");
  const doneSection = $("#doneSection");

  const thumbnail = $("#thumbnail");
  const videoTitle = $("#videoTitle");
  const duration = $("#duration");
  const platformChip = $("#platformChip span");
  const uploader = $("#uploader span");
  const views = $("#views span");
  const qualitySection = $("#qualitySection");
  const qualityOptions = $("#qualityOptions");
  const downloadBtn = $("#downloadBtn");
  const platformStatus = $("#platformStatus");

  const progressBar = $("#progressBar");
  const progressFilename = $("#progressFilename");
  const progressPercent = $("#progressPercent");
  const progressSize = $("#progressSize");
  const progressSpeed = $("#progressSpeed");
  const progressEta = $("#progressEta");
  const logArea = $("#logArea");

  const doneFilename = $("#doneFilename");
  const doneDownloadLink = $("#doneDownloadLink");
  const newDownloadBtn = $("#newDownloadBtn");



  let currentMode = "video";
  let currentQuality = null;
  let currentUrl = "";
  let currentPlatform = "";
  let videoFormats = [];

  // --- URL Input ---
  urlInput.addEventListener("input", () => {
    clearBtn.classList.toggle("visible", urlInput.value.length > 0);
    renderPlatformStatus(urlInput.value.trim());
  });

  clearBtn.addEventListener("click", () => {
    urlInput.value = "";
    clearBtn.classList.remove("visible");
    renderPlatformStatus("");
    urlInput.focus();
  });

  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") fetchBtn.click();
  });

  // --- Fetch Info ---
  fetchBtn.addEventListener("click", async () => {
    let url = urlInput.value.trim();
    if (!url) {
      if (window.toast) window.toast("請先貼上影片網址！", "err");
      return urlInput.focus();
    }

    const detected = detectPlatform(url);
    if (!detected.supported) {
      renderPlatformStatus(url);
      if (window.toast) window.toast("錯誤：" + detected.message, "err");
      return;
    }

    url = detected.url || url;
    urlInput.value = url;

    currentUrl = url;
    showOnly("loading");
    fetchBtn.disabled = true;

    try {
      const ck = (window.ytgrabSettings && window.ytgrabSettings().cookiesBrowser) || "";
      const res = await fetch(`/api/info?url=${encodeURIComponent(url)}${ck ? "&cookies=" + ck : ""}`);
      const data = await res.json();

      if (!res.ok) throw new Error(data.error || "無法解析影片資訊");

      // Populate
      currentPlatform = data.platform || detected.label;
      if (thumbnail) thumbnail.src = data.thumbnail || "";
      if (videoTitle) videoTitle.textContent = data.title || "未命名影片";
      if (duration) duration.textContent = formatDuration(data.duration);
      if (platformChip) platformChip.textContent = currentPlatform;
      if (uploader) uploader.textContent = data.uploader || "未知";
      if (views) views.textContent = data.view_count
        ? Number(data.view_count).toLocaleString() + " 次觀看"
        : "--";

      // Formats
      videoFormats = data.formats || [];
      renderQuality();

      showOnly("info");
      if (window.toast) window.toast("影片解析成功！", "ok");
    } catch (err) {
      if (window.toast) window.toast("解析失敗：" + (err.message || "無法取得影片資訊，請確認網址或網路連線"), "err");
      showOnly("input");
    } finally {
      fetchBtn.disabled = false;
    }
  });

  // --- Mode --- (限定下載器自己的格式按鈕，避免影響逐字稿/字幕分頁的 .mode-btn)
  const dlModeBtns = document.querySelectorAll("#infoSection .mode-selector .mode-btn");
  const clipBox = document.querySelector(".clip-box");
  dlModeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      dlModeBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentMode = btn.dataset.mode;
      qualitySection.classList.toggle("hidden", currentMode !== "video");
      if (clipBox) clipBox.classList.toggle("hidden", currentMode === "subtitle");
    });
  });

  // --- Quality ---
  function renderQuality() {
    if (!qualityOptions) return;
    try {
      qualityOptions.innerHTML = "";
      currentQuality = null;
      videoFormats = Array.isArray(videoFormats) ? videoFormats : [];
      const heights = [2160, 1440, 1080, 720, 480, 360];
      const labels = {
        2160: "4K",
        1440: "2K",
        1080: "1080p",
        720: "720p",
        480: "480p",
        360: "360p",
      };

      const available = heights.filter((h) =>
        videoFormats.some((f) => f && f.height >= h)
      );

      if (available.length === 0) {
        available.push(
          ...new Set(videoFormats.filter((f) => f && f.height).map((f) => f.height).sort((a, b) => b - a))
        );
      }

      if (available.length === 0) {
        const chip = document.createElement("button");
        chip.className = "quality-chip active";
        chip.textContent = "最佳";
        chip.dataset.quality = "";
        currentQuality = null;
        qualityOptions.appendChild(chip);
        return;
      }

      available.forEach((h, i) => {
        const chip = document.createElement("button");
        chip.className = "quality-chip" + (i === 0 ? " active" : "");
        chip.textContent = labels[h] || `${h}p`;
        chip.dataset.quality = h;
        if (i === 0) currentQuality = h;

        chip.addEventListener("click", () => {
          document
            .querySelectorAll(".quality-chip")
            .forEach((c) => c.classList.remove("active"));
          chip.classList.add("active");
          currentQuality = h;
        });

        qualityOptions.appendChild(chip);
      });

      // 套用設定的預設畫質（若該畫質可選）
      const sv = window.ytgrabSettings ? window.ytgrabSettings() : null;
      if (sv && sv.dlQuality !== undefined) {
        const want = String(sv.dlQuality);
        const chips = [...qualityOptions.querySelectorAll(".quality-chip")];
        const match = chips.find((c) => c.dataset.quality === want);
        if (match) {
          chips.forEach((c) => c.classList.remove("active"));
          match.classList.add("active");
          currentQuality = want === "" ? null : Number(want);
        }
      }
    } catch (err) {
      console.error("renderQuality failed:", err);
    }
  }

  // --- Socket & Download ---
  function getSocket() {
    if (_io) return _io;
    try {
      if (typeof io === "function") {
        _io = io();
        setupSocketEvents(_io);
      }
    } catch (e) {
      console.error("Socket.io init error:", e);
    }
    return _io;
  }

  function setupSocketEvents(s) {
    if (!s || s._eventsBound) return;
    s._eventsBound = true;

    s.on("progress", (data) => {
      progressBar.style.width = data.percent + "%";
      progressPercent.textContent = data.percent.toFixed(1) + "%";
      progressSize.textContent = data.size || "--";
      progressSpeed.textContent = data.speed || "--";
      progressEta.textContent = data.eta ? `ETA ${data.eta}` : "--";
    });

    s.on("log", (text) => {
      logArea.textContent += text;
      logArea.scrollTop = logArea.scrollHeight;
    });

    s.on("done", (data) => {
      showOnly("done");
      doneFilename.textContent = data.filename;
      doneDownloadLink.href = data.downloadUrl;
      if (window.loadDownloads) window.loadDownloads();
      window.notify("下載完成", data.filename);
    });

    s.on("error", (msg) => {
      if (window.toast) window.toast("下載失敗：" + msg, "err");
      showOnly("info");
    });

    s.on("cancelled", () => {
      showOnly("info");
      if (window.toast) window.toast("已取消下載");
    });
  }

  // --- Download (SSE-based, 純 HTTP，避開 Tauri WebView socket 限制) ---
  let currentDownloadId = null;
  let currentSSE = null;

  downloadBtn.addEventListener("click", () => {
    window.notifyAsk();
    showOnly("progress");
    progressBar.style.width = "0%";
    progressPercent.textContent = "0%";
    progressSize.textContent = "--";
    progressSpeed.textContent = "--";
    progressEta.textContent = "--";
    progressFilename.textContent = `${currentPlatform || "影片"} · ${videoTitle.textContent || "下載中"}`;
    logArea.textContent = "";

    const cs = $("#clipStart");
    const ce = $("#clipEnd");
    const ck = (window.ytgrabSettings && window.ytgrabSettings().cookiesBrowser) || "";

    const params = new URLSearchParams({
      url: currentUrl,
      mode: currentMode,
      quality: currentMode === "video" && currentQuality ? currentQuality : "",
      title: videoTitle.textContent || "",
      clipStart: cs ? cs.value : "",
      clipEnd: ce ? ce.value : "",
      cookies: ck,
    });

    if (currentSSE) { currentSSE.close(); currentSSE = null; }

    const sse = new EventSource(`/api/download?${params}`);
    currentSSE = sse;

    sse.addEventListener("progress", (e) => {
      const d = JSON.parse(e.data);
      progressBar.style.width = d.percent + "%";
      progressPercent.textContent = d.percent.toFixed(1) + "%";
      progressSize.textContent = d.size || "--";
      progressSpeed.textContent = d.speed || "--";
      progressEta.textContent = d.eta ? `ETA ${d.eta}` : "--";
    });

    sse.addEventListener("log", (e) => {
      const d = JSON.parse(e.data);
      logArea.textContent += d.text || "";
      logArea.scrollTop = logArea.scrollHeight;
    });

    sse.addEventListener("done", (e) => {
      const d = JSON.parse(e.data);
      currentDownloadId = d.id;
      sse.close(); currentSSE = null;
      showOnly("done");
      doneFilename.textContent = d.filename;
      doneDownloadLink.href = d.downloadUrl;
      if (window.loadDownloads) window.loadDownloads();
      window.notify("下載完成", d.filename);
    });

    sse.addEventListener("error", (e) => {
      sse.close(); currentSSE = null;
      let msg = "下載失敗";
      try { msg = JSON.parse(e.data).msg || msg; } catch {}
      if (window.toast) window.toast("下載失敗：" + msg, "err");
      showOnly("info");
    });
  });

  const cancelBtn = $("#cancelDownloadBtn");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      if (currentSSE) { currentSSE.close(); currentSSE = null; }
      if (currentDownloadId) {
        fetch(`/api/download/cancel/${currentDownloadId}`).catch(() => {});
      }
      showOnly("info");
      if (window.toast) window.toast("已取消下載");
    });
  }


  // --- New Download ---
  newDownloadBtn.addEventListener("click", () => {
    urlInput.value = "";
    clearBtn.classList.remove("visible");
    const cs = $("#clipStart");
    const ce = $("#clipEnd");
    if (cs) cs.value = "";
    if (ce) ce.value = "";
    renderPlatformStatus("");
    showOnly("input");
    urlInput.focus();
  });

  // --- Helpers ---
  function showOnly(section) {
    const map = {
      input: [true, false, false, false, false],
      loading: [true, true, false, false, false],
      info: [true, false, true, false, false],
      progress: [true, false, false, true, false],
      done: [true, false, false, false, true],
    };
    const sections = [
      $("#inputSection"),
      loadingSection,
      infoSection,
      progressSection,
      doneSection,
    ];
    const vis = map[section];
    sections.forEach((s, i) => s.classList.toggle("hidden", !vis[i]));
  }

  function formatDuration(seconds) {
    if (!seconds) return "--:--";
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function detectPlatform(rawUrl) {
    if (!rawUrl) {
      return {
        label: "等待連結",
        supported: true,
        tone: "neutral",
        message: "支援 YouTube、Facebook Reels、Instagram Reels、TikTok 等多平台影片。",
      };
    }

    let urlToParse = rawUrl.trim();
    if (!/^https?:\/\//i.test(urlToParse)) {
      urlToParse = "https://" + urlToParse;
    }

    let host = "";
    try {
      host = new URL(urlToParse).hostname.replace(/^www\./, "").toLowerCase();
    } catch {
      return {
        label: "網址格式錯誤",
        supported: false,
        tone: "bad",
        message: "請貼上有效的影片網址，例如 https://www.youtube.com/watch?v=...",
      };
    }

    if (host.includes("threads.net")) {
      return {
        label: "Threads",
        supported: false,
        tone: "bad",
        message: "Threads 目前不穩定，先列為暫不支援。",
      };
    }

    if (host.includes("youtube.com") || host.includes("youtu.be")) {
      return { label: "YouTube", supported: true, tone: "good", message: "支援 YouTube 影片與 Shorts。", url: urlToParse };
    }

    if (host.includes("facebook.com") || host.includes("fb.watch")) {
      return { label: "Facebook", supported: true, tone: "good", message: "支援 Facebook Reels 與公開影片。", url: urlToParse };
    }

    if (host.includes("instagram.com")) {
      return { label: "Instagram", supported: true, tone: "good", message: "支援 Instagram Reels 與公開單篇影片。", url: urlToParse };
    }

    return {
      label: host || "通用網頁",
      supported: true,
      tone: "good",
      message: `準備解析 ${host} 影片。`,
      url: urlToParse,
    };
  }

  function renderPlatformStatus(rawUrl) {
    const detected = detectPlatform(rawUrl);
    platformStatus.classList.remove("status-good", "status-bad", "status-neutral");
    platformStatus.classList.add(`status-${detected.tone}`);
    platformStatus.querySelector("span:last-child").textContent = `${detected.label}：${detected.message}`;
  }

  renderPlatformStatus("");
})();
