(() => {
  const $ = (s) => document.querySelector(s);
  const socket = io(); // 工具箱專用 socket

  const sourceSel = $("#tbSource");
  let op = "convert";
  const sub = { format: "mp4", quality: "medium", scale: "keep", fit: "blur", dir: "cw", rate: "2", pos: "bottom", color: "white", shortFit: "blur", ovPos: "tr", mixMode: "mix", rawFmt: "mp4" };
  const ALL_OPS = ["convert", "compress", "gif", "thumb", "normalize", "vertical", "rotate", "speed", "sheet", "split", "merge", "fade", "vocal", "audioclip", "watermark", "trim", "overlay", "audiomix", "short", "raw"];
  let ovFile = null; // 圖片疊加用的圖檔

  // ---- 載入下載紀錄當來源 ----
  async function loadSources() {
    try {
      const r = await fetch("/api/downloads", { cache: "no-store" });
      const d = r.ok ? await r.json() : [];
      const vids = d.filter((x) => x.ext && /\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(x.ext));
      if (!vids.length) {
        sourceSel.innerHTML = '<option value="">（尚無可處理的影片，請先到「影片下載」下載）</option>';
        mergeList.innerHTML = '<p class="ts-hint" style="margin:0">尚無可合併的影片。</p>';
      } else {
        sourceSel.innerHTML = vids
          .map((x) => `<option value="${x.id}">${escAttr(x.title || x.filename)}</option>`)
          .join("");
        mergeList.innerHTML = vids
          .map((x) => `<label class="merge-item"><input type="checkbox" value="${x.id}" /><span>${escAttr(x.title || x.filename)}</span></label>`)
          .join("");
      }
      // 自動短影音的配樂下拉：列出下載過的音檔
      const auds = d.filter((x) => x.ext && /\.(mp3|m4a|wav|opus|flac|aac)$/i.test(x.ext));
      const bgmOpts = auds.map((x) => `<option value="${x.id}">${escAttr(x.title || x.filename)}</option>`).join("");
      const bgmSel = $("#tbShortBgm");
      if (bgmSel) bgmSel.innerHTML = '<option value="">（不配樂）</option>' + bgmOpts;
      const mixSel = $("#tbMixBgm");
      if (mixSel) mixSel.innerHTML = auds.length ? bgmOpts : '<option value="">（尚無音檔，請先到「影片下載」下載音樂）</option>';
    } catch {
      sourceSel.innerHTML = '<option value="">（無法連線下載伺服器）</option>';
    }
  }
  const mergeList = $("#tbMergeList");
  window.loadToolboxSources = loadSources;
  function escAttr(s) {
    return (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }
  $("#tbRefresh").addEventListener("click", () => {
    loadSources();
    window.toast("已重新整理");
  });

  // ---- 操作切換 ----
  document.querySelectorAll("#tbOps .bd-seg").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll("#tbOps .bd-seg").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      op = b.dataset.op;
      ALL_OPS.forEach((o) => $("#tbp-" + o).classList.toggle("hidden", o !== op));
      $("#tbSingleSource").classList.toggle("hidden", op === "merge");
    })
  );

  // ---- 子選項 ----
  segGroup("#tbFmt", "fmt", (v) => (sub.format = v));
  segGroup("#tbQ", "q", (v) => (sub.quality = v));
  segGroup("#tbScale", "scale", (v) => (sub.scale = v));
  segGroup("#tbFit", "fit", (v) => (sub.fit = v));
  segGroup("#tbDir", "dir", (v) => (sub.dir = v));
  segGroup("#tbRate", "rate", (v) => (sub.rate = v));
  segGroup("#tbWmPos", "pos", (v) => (sub.pos = v));
  segGroup("#tbWmColor", "color", (v) => (sub.color = v));
  segGroup("#tbShortFit", "fit", (v) => (sub.shortFit = v));
  segGroup("#tbOvPos", "pos", (v) => (sub.ovPos = v));
  segGroup("#tbMixMode", "mix", (v) => (sub.mixMode = v));
  segGroup("#tbRawFmt", "rfmt", (v) => (sub.rawFmt = v));
  function segGroup(sel, attr, set) {
    document.querySelectorAll(sel + " .bd-seg").forEach((b) =>
      b.addEventListener("click", () => {
        document.querySelectorAll(sel + " .bd-seg").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        set(b.dataset[attr]);
      })
    );
  }

  // ---- 圖片疊加：選圖 ----
  const ovDrop = $("#tbOvDrop"), ovInput = $("#tbOvFile"), ovName = $("#tbOvName");
  ovDrop.addEventListener("click", () => ovInput.click());
  ovInput.addEventListener("change", () => pickOv(ovInput.files[0]));
  ["dragover", "dragenter"].forEach((e) => ovDrop.addEventListener(e, (ev) => { ev.preventDefault(); ev.stopPropagation(); ovDrop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((e) => ovDrop.addEventListener(e, (ev) => { ev.preventDefault(); ev.stopPropagation(); ovDrop.classList.remove("over"); }));
  ovDrop.addEventListener("drop", (ev) => pickOv(ev.dataTransfer.files[0]));
  function pickOv(f) { if (!f) return; ovFile = f; ovName.textContent = "已選擇：" + f.name; }

  // ---- 送出 ----
  const go = $("#tbGo");
  const prog = $("#tbProg");
  const bar = $("#tbBar");
  const stage = $("#tbStage");
  const err = $("#tbErr");
  const result = $("#tbResult");
  const opLabel = {
    convert: "轉檔", compress: "壓縮", gif: "製作 GIF", thumb: "擷取縮圖",
    normalize: "音量正規化", vertical: "轉直式", rotate: "旋轉", speed: "變速",
    sheet: "產生九宮格", split: "章節切割", merge: "合併影片",
    fade: "淡入淡出", vocal: "去人聲", audioclip: "擷取音訊片段", watermark: "加浮水印",
    short: "自動短影音", trim: "裁切", overlay: "圖片疊加", audiomix: "混音配樂", raw: "Raw 指令",
  };

  // ---- 影片資訊（ffprobe）----
  $("#tbProbe").addEventListener("click", async () => {
    const id = sourceSel.value;
    const info = $("#tbInfo");
    if (!id) return showErr("請先選擇一個來源影片");
    info.classList.remove("hidden");
    info.innerHTML = "讀取中…";
    try {
      const r = await fetch("/api/probe/" + id, { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) throw 0;
      const v = (d.streams || []).find((s) => s.codec_type === "video") || {};
      const a = (d.streams || []).find((s) => s.codec_type === "audio") || {};
      const f = d.format || {};
      const dur = f.duration ? fmtDur(parseFloat(f.duration)) : "?";
      const mb = f.size ? (f.size / 1048576).toFixed(1) + " MB" : "?";
      const br = f.bit_rate ? Math.round(f.bit_rate / 1000) + " kbps" : "?";
      let fps = "?";
      if (v.r_frame_rate) {
        const [n, d] = v.r_frame_rate.split("/").map(Number);
        fps = (d ? n / d : n || 0).toFixed(0);
      }
      info.innerHTML = `
        <div class="tb-info-grid">
          <div><b>解析度</b>${v.width || "?"}×${v.height || "?"}</div>
          <div><b>影像編碼</b>${v.codec_name || "—"}</div>
          <div><b>FPS</b>${fps}</div>
          <div><b>時長</b>${dur}</div>
          <div><b>音訊</b>${a.codec_name || "無"}${a.channels ? " · " + a.channels + "ch" : ""}</div>
          <div><b>總位元率</b>${br}</div>
          <div><b>檔案大小</b>${mb}</div>
        </div>`;
    } catch {
      info.innerHTML = '<span style="color:#ff9bb4">讀取資訊失敗</span>';
    }
  });
  function fmtDur(s) {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
    return (h ? h + ":" : "") + String(m).padStart(h ? 2 : 1, "0") + ":" + String(x).padStart(2, "0");
  }

  go.addEventListener("click", async () => {
    err.classList.add("hidden");
    window.notifyAsk();

    // 合併：用勾選的多個來源
    if (op === "merge") {
      const ids = [...mergeList.querySelectorAll("input:checked")].map((c) => c.value);
      if (ids.length < 2) return showErr("請至少勾選 2 支影片");
      startProgress(true);
      socket.emit("merge", { sourceIds: ids });
      return;
    }

    const sourceId = sourceSel.value;
    if (!sourceId) return showErr("請先選擇一個來源影片");

    // 自動短影音：來源影片 + 配樂 + 字幕 → 直式短影音
    if (op === "short") {
      startProgress(true);
      socket.emit("shortmaker", {
        sourceId,
        bgmId: $("#tbShortBgm").value,
        caption: $("#tbShortCap").value,
        fit: sub.shortFit,
      });
      return;
    }

    // 圖片疊加：需把圖片以二進位傳給後端
    if (op === "overlay") {
      if (!ovFile) return showErr("請先選擇要疊加的圖片");
      let buf;
      try { buf = await ovFile.arrayBuffer(); } catch { return showErr("讀取圖片失敗"); }
      startProgress(true);
      socket.emit("overlay", {
        sourceId, image: buf, imageName: ovFile.name,
        pos: sub.ovPos, scale: $("#tbOvScale").value,
        opacity: $("#tbOvOpacity").value, margin: $("#tbOvMargin").value,
      });
      return;
    }

    // 混音 / 換配樂
    if (op === "audiomix") {
      const bgmId = $("#tbMixBgm").value;
      if (!bgmId) return showErr("請選擇背景音樂（需先下載過音檔）");
      startProgress(true);
      socket.emit("audiomix", {
        sourceId, bgmId, mode: sub.mixMode,
        origVol: $("#tbMixOrig").value, bgmVol: $("#tbMixBgmVol").value,
        fade: $("#tbMixFade").checked,
      });
      return;
    }

    const r = paramsForOp(op);
    if (r.error) return showErr(r.error);

    startProgress(["compress", "vertical", "rotate", "speed", "fade", "watermark", "trim", "raw"].includes(op));
    socket.emit("tool", { sourceId, op, params: r.params });
  });

  // ---- 參數收集（單次處理 / 串接共用）----
  function paramsForOp(op) {
    const params = {};
    if (op === "convert") params.format = sub.format;
    else if (op === "compress") { params.quality = sub.quality; params.scale = sub.scale; }
    else if (op === "gif") { params.start = $("#tbGifStart").value; params.end = $("#tbGifEnd").value; params.fps = $("#tbGifFps").value; params.width = $("#tbGifW").value; }
    else if (op === "thumb") params.time = $("#tbThumbTime").value;
    else if (op === "vertical") params.fit = sub.fit;
    else if (op === "rotate") params.dir = sub.dir;
    else if (op === "speed") params.rate = sub.rate;
    else if (op === "split") params.segLen = $("#tbSegLen").value;
    else if (op === "fade") params.dur = $("#tbFadeDur").value;
    else if (op === "audioclip") { params.start = $("#tbAcStart").value; params.end = $("#tbAcEnd").value; }
    else if (op === "watermark") {
      const text = $("#tbWmText").value.trim();
      if (!text) return { error: "請先輸入浮水印文字" };
      params.text = text; params.pos = sub.pos; params.color = sub.color; params.size = $("#tbWmSize").value;
    } else if (op === "trim") { params.start = $("#tbTrimStart").value; params.end = $("#tbTrimEnd").value; }
    else if (op === "raw") {
      const a = $("#tbRawArgs").value.trim();
      if (!a) return { error: "請先輸入 ffmpeg 參數" };
      params.args = a; params.format = sub.rawFmt;
    }
    return { params };
  }

  // ---- 一鍵串接 ----
  const CHAINABLE = ["convert", "compress", "gif", "thumb", "sheet", "normalize", "vertical", "rotate", "speed", "fade", "vocal", "audioclip", "watermark", "trim", "raw"];
  const chain = [];
  const chainList = $("#tbChainList");
  const chainRun = $("#tbChainRun");
  function renderChain() {
    if (!chain.length) {
      chainList.innerHTML = '<div class="tb-chain-empty">還沒有步驟。設定好一個操作後，按「加入目前設定」。</div>';
      chainRun.classList.add("hidden");
      return;
    }
    chainList.innerHTML = chain.map((s, i) =>
      (i ? '<div class="tb-chain-arrow">▾</div>' : "") +
      `<div class="tb-chain-item"><span class="ci-idx">${i + 1}</span><span class="ci-label">${escAttr(s.label)}</span><button type="button" class="ci-del" data-i="${i}">🗑</button></div>`
    ).join("");
    chainList.querySelectorAll(".ci-del").forEach((b) =>
      b.addEventListener("click", () => { chain.splice(+b.dataset.i, 1); renderChain(); })
    );
    chainRun.querySelector("span").textContent = `▶ 執行串接（${chain.length} 步）`;
    chainRun.classList.remove("hidden");
  }
  $("#tbChainAdd").addEventListener("click", () => {
    err.classList.add("hidden");
    if (!CHAINABLE.includes(op)) return showErr("此操作不支援串接（合併 / 短影音 / 圖片疊加 / 混音 / 章節切割請單獨執行）");
    const r = paramsForOp(op);
    if (r.error) return showErr(r.error);
    let label = opLabel[op] || op;
    if (op === "convert") label += " " + sub.format.toUpperCase();
    else if (op === "trim") label += ` ${$("#tbTrimStart").value || "0"}→${$("#tbTrimEnd").value || "結尾"}`;
    else if (op === "raw") label += "：" + ($("#tbRawArgs").value || "").slice(0, 24);
    else if (op === "watermark") label += "：" + ($("#tbWmText").value || "").slice(0, 12);
    chain.push({ op, params: r.params, label });
    renderChain();
    window.toast("已加入串接（共 " + chain.length + " 步）");
  });
  chainRun.addEventListener("click", () => {
    err.classList.add("hidden");
    window.notifyAsk();
    if (!chain.length) return;
    const sourceId = sourceSel.value;
    if (!sourceId) return showErr("請先選擇一個來源影片");
    go.disabled = true;
    chainRun.disabled = true;
    result.classList.add("hidden");
    prog.classList.remove("hidden");
    bar.style.width = "5%";
    stage.textContent = "串接處理中…（多步驟，請稍候）";
    socket.emit("chain", { sourceId, steps: chain.map((s) => ({ op: s.op, params: s.params })) });
  });
  renderChain();

  function startProgress(heavy) {
    go.disabled = true;
    result.classList.add("hidden");
    prog.classList.remove("hidden");
    bar.style.width = "5%";
    stage.textContent = (opLabel[op] || "處理") + "中…" + (heavy ? "（重新編碼，可能需要一些時間）" : "");
  }

  socket.on("tool-progress", (d) => {
    bar.style.width = Math.max(5, d.percent || 0) + "%";
    if (d.stage) stage.textContent = d.stage;
  });
  socket.on("tool-done", (d) => {
    go.disabled = false;
    chainRun.disabled = false;
    prog.classList.add("hidden");
    $("#tbResultName").textContent = d.filename;
    // 多檔（章節切割）：不給單一下載鍵，導去下載紀錄
    $("#tbDownload").classList.toggle("hidden", !!d.multi);
    if (!d.multi) $("#tbDownload").href = d.downloadUrl;
    result.classList.remove("hidden");
    result.scrollIntoView({ behavior: "smooth", block: "center" });
    window.toast(d.multi ? `已產生 ${d.count} 段` : "處理完成");
    window.notify("影片工具完成", d.filename || "");
    if (window.loadDownloads) window.loadDownloads();
    loadSources();
  });
  socket.on("tool-error", (msg) => {
    go.disabled = false;
    chainRun.disabled = false;
    prog.classList.add("hidden");
    showErr(typeof msg === "string" ? msg : "處理失敗");
  });
  socket.on("tool-cancelled", () => {
    go.disabled = false;
    chainRun.disabled = false;
    prog.classList.add("hidden");
    window.toast("已取消");
  });
  $("#tbCancel").addEventListener("click", () => socket.emit("cancel"));

  function showErr(m) {
    err.textContent = m;
    err.classList.remove("hidden");
  }

  $("#tbAgain").addEventListener("click", () => {
    result.classList.add("hidden");
    loadSources();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  loadSources();
})();
