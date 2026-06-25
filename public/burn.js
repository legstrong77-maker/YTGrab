(() => {
  const API = "http://localhost:8001";
  const $ = (s) => document.querySelector(s);

  let videoFile = null;
  let srtFile = null;
  let subSrc = "auto"; // auto | history | file
  let burnMode = "soft"; // soft | hard
  let mediaId = null;    // prepare 後的影片識別碼（燒錄時沿用，免重傳）
  let poll = null;

  // ---- 檔案拖放 ----
  function setupDrop(drop, input, nameEl, set) {
    drop.addEventListener("click", () => input.click());
    input.addEventListener("change", () => pick(input.files[0]));
    ["dragover", "dragenter"].forEach((e) =>
      drop.addEventListener(e, (ev) => { ev.preventDefault(); ev.stopPropagation(); drop.classList.add("over"); })
    );
    ["dragleave", "drop"].forEach((e) =>
      drop.addEventListener(e, (ev) => { ev.preventDefault(); ev.stopPropagation(); drop.classList.remove("over"); })
    );
    drop.addEventListener("drop", (ev) => pick(ev.dataTransfer.files[0]));
    function pick(f) {
      if (!f) return;
      set(f);
      nameEl.textContent = "已選擇：" + f.name;
    }
  }
  setupDrop($("#burnVidDrop"), $("#burnVid"), $("#burnVidName"), (f) => (videoFile = f));
  setupDrop($("#burnSrtDrop"), $("#burnSrt"), $("#burnSrtName"), (f) => (srtFile = f));

  // ---- 字幕來源切換 ----
  document.querySelectorAll("#burnSrc .mode-btn").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll("#burnSrc .mode-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      subSrc = b.dataset.subsrc;
      $("#burnPaneAuto").classList.toggle("hidden", subSrc !== "auto");
      $("#burnPaneHist").classList.toggle("hidden", subSrc !== "history");
      $("#burnPaneFile").classList.toggle("hidden", subSrc !== "file");
      $("#burnPrepareLabel").textContent = subSrc === "auto" ? "辨識並預覽字幕" : "載入字幕預覽";
      if (subSrc === "history") loadBurnHistory();
      if (subSrc === "auto" && burnMode !== "hard") setMode("hard");
    })
  );

  // ---- 字幕方式（軟/硬）----
  function setMode(m) {
    burnMode = m;
    document.querySelectorAll("#burnMode .mode-btn").forEach((x) =>
      x.classList.toggle("active", x.dataset.burn === m)
    );
    $("#burnStyleWrap").classList.toggle("style-off", m === "soft");
  }
  document.querySelectorAll("#burnMode .mode-btn").forEach((b) =>
    b.addEventListener("click", () => setMode(b.dataset.burn))
  );
  setMode("hard");

  // ---- 歷史逐字稿下拉 ----
  const histSel = $("#burnHistSel");
  async function loadBurnHistory() {
    try {
      const r = await fetch(API + "/api/history", { cache: "no-store" });
      const h = r.ok ? await r.json() : [];
      histSel.innerHTML = h.length
        ? h.map((r) => `<option value="${r.id}">${escAttr(r.title || r.id)}</option>`).join("")
        : '<option value="">（尚無歷史逐字稿，請改用「自動辨識」或上傳 .srt）</option>';
    } catch {
      histSel.innerHTML = '<option value="">（無法連線逐字稿伺服器）</option>';
    }
  }
  window.loadBurnHistory = loadBurnHistory;
  function escAttr(s) {
    return (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  // ================= 即時預覽 =================
  const PREV_COLORS = {
    white: "#ffffff", yellow: "#ffe600", cyan: "#00e5ff", green: "#3cff7a",
    orange: "#ff9a3c", pink: "#ff9bc4", black: "#000000",
  };
  let previewText = "這是字幕預覽 Subtitle preview";
  function readStyle() {
    return {
      font: $("#bsFont").value,
      size: parseInt($("#bsSize").value, 10),
      color: $("#bsColor").value,
      pos: $("#bsPos").value,
      box: $("#bsBox").value === "box" ? "black" : "outline",
      outline: parseInt($("#bsOutline").value, 10),
      marginV: parseInt($("#bsMargin").value, 10),
      bold: $("#bsBold").checked,
    };
  }
  function updatePreview() {
    const s = readStyle();
    const box = $("#burnPreview");
    const cap = $("#burnPreviewCap");
    cap.textContent = previewText || "（空字幕）";
    box.classList.remove("pos-middle", "pos-top");
    if (s.pos === "middle") box.classList.add("pos-middle");
    else if (s.pos === "top") box.classList.add("pos-top");
    cap.style.fontFamily = `"${s.font}", system-ui, sans-serif`;
    cap.style.fontSize = Math.round(s.size * 0.85) + "px";
    cap.style.fontWeight = s.bold ? 800 : 600;
    cap.style.color = PREV_COLORS[s.color] || "#fff";
    const m = Math.round(s.marginV * 0.35);
    cap.style.margin = s.pos === "top" ? `${m}px 14px 14px` : s.pos === "middle" ? "14px" : `14px 14px ${m}px`;
    if (s.box === "black") {
      cap.classList.add("box");
      cap.style.webkitTextStroke = "0";
    } else {
      cap.classList.remove("box");
      cap.style.webkitTextStroke = s.outline ? `${s.outline}px #000` : "0";
    }
  }
  ["bsFont", "bsSize", "bsColor", "bsPos", "bsBox", "bsOutline", "bsMargin", "bsBold"]
    .forEach((id) => $("#" + id).addEventListener("change", updatePreview));
  updatePreview();

  // ================= 時間格式 =================
  function secToLabel(s) {
    s = Math.max(0, +s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    const ss = (s % 60).toFixed(1).padStart(4, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }
  function labelToSec(str) {
    str = String(str || "").trim().replace(",", ".");
    if (!str) return NaN;
    const parts = str.split(":").map((p) => parseFloat(p));
    if (parts.some((p) => isNaN(p))) return NaN;
    return parts.reduce((a, p) => a * 60 + p, 0);
  }

  // ================= 字幕編輯器 =================
  const editor = $("#burnEditor");

  function makeCue(cue, idx) {
    const el = document.createElement("div");
    el.className = "cue";
    el.innerHTML =
      '<div class="cue-head">' +
        `<span class="cue-idx">${idx + 1}</span>` +
        `<input class="cue-t cue-start" value="${secToLabel(cue.start)}" title="開始時間 分:秒" />` +
        '<span class="cue-arrow">→</span>' +
        `<input class="cue-t cue-end" value="${secToLabel(cue.end)}" title="結束時間 分:秒" />` +
        '<button type="button" class="cue-del" title="刪除這句">🗑</button>' +
      "</div>" +
      '<textarea class="cue-text" rows="2" placeholder="字幕文字…"></textarea>';
    el.querySelector(".cue-text").value = cue.text || "";

    const ta = el.querySelector(".cue-text");
    const focusCue = () => {
      document.querySelectorAll("#burnEditor .cue").forEach((c) => c.classList.remove("focus"));
      el.classList.add("focus");
      previewText = ta.value;
      updatePreview();
    };
    ta.addEventListener("focus", focusCue);
    ta.addEventListener("input", () => { previewText = ta.value; updatePreview(); });
    el.querySelector(".cue-del").addEventListener("click", () => { el.remove(); renumber(); });
    return el;
  }

  function renumber() {
    const cues = editor.querySelectorAll(".cue");
    cues.forEach((c, i) => (c.querySelector(".cue-idx").textContent = i + 1));
    $("#burnCueCount").textContent = cues.length ? `共 ${cues.length} 句` : "";
    if (!cues.length) editor.innerHTML = '<div class="burn-editor-empty">沒有字幕了，點「＋ 新增一句」加入。</div>';
  }

  function renderEditor(cues) {
    editor.innerHTML = "";
    if (!cues.length) { renumber(); return; }
    cues.forEach((c, i) => editor.appendChild(makeCue(c, i)));
    renumber();
    // 預設用第一句當預覽
    const first = cues[0];
    if (first) { previewText = first.text; updatePreview(); }
  }

  $("#burnAddCue").addEventListener("click", () => {
    const empty = editor.querySelector(".burn-editor-empty");
    if (empty) empty.remove();
    const cues = editor.querySelectorAll(".cue");
    const last = cues[cues.length - 1];
    const start = last ? (labelToSec(last.querySelector(".cue-end").value) || 0) : 0;
    const el = makeCue({ start, end: start + 2, text: "" }, cues.length);
    editor.appendChild(el);
    renumber();
    el.querySelector(".cue-text").focus();
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });

  $("#burnReseg").addEventListener("click", async () => {
    hideErr("#burnErr");
    const { cues, bad } = collectCues();
    if (bad) return showErr("#burnErr", "有字幕的時間格式不正確（請用 分:秒，例如 1:23.5）");
    if (!cues.length) return;
    const btn = $("#burnReseg");
    btn.disabled = true;
    btn.textContent = "斷句中…";
    try {
      const r = await fetch(API + "/api/burn/resegment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cues, line_len: parseInt($("#burnLineLen").value, 10) }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || "重新斷句失敗");
      renderEditor(j.segments || []);
      window.toast && window.toast("已依每行 " + $("#burnLineLen").value + " 字重新斷句");
    } catch (e) {
      showErr("#burnErr", connErr(e));
    } finally {
      btn.disabled = false;
      btn.textContent = "↻ 重新斷句";
    }
  });

  function collectCues() {
    const cues = [];
    let bad = false;
    editor.querySelectorAll(".cue").forEach((c) => {
      const text = c.querySelector(".cue-text").value.trim();
      const s = labelToSec(c.querySelector(".cue-start").value);
      const e = labelToSec(c.querySelector(".cue-end").value);
      c.classList.remove("focus");
      if (isNaN(s) || isNaN(e)) { bad = true; c.classList.add("focus"); return; }
      if (!text) return; // 空白句自動略過
      cues.push({ start: s, end: e, text });
    });
    return { cues, bad };
  }

  // ================= 步驟切換 =================
  function showStep(n) {
    $("#burnStep1").classList.toggle("hidden", n !== 1);
    $("#burnStep2").classList.toggle("hidden", n !== 2);
    $("#burnResult").classList.add("hidden");
    if (n === 1) window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ================= 步驟一：取得字幕 =================
  $("#burnPrepare").addEventListener("click", async () => {
    hideErr("#burnPrepErr");
    if (!videoFile) return showErr("#burnPrepErr", "請先選擇影片檔");
    const fd = new FormData();
    fd.append("video", videoFile);
    fd.append("source", subSrc);
    if (subSrc === "file") {
      if (!srtFile) return showErr("#burnPrepErr", "請先選擇 .srt 字幕檔");
      fd.append("srt", srtFile);
    } else if (subSrc === "history") {
      if (!histSel.value) return showErr("#burnPrepErr", "請先選擇一個歷史逐字稿");
      fd.append("history_id", histSel.value);
    }

    const btn = $("#burnPrepare");
    btn.disabled = true;
    $("#burnPrepProg").classList.remove("hidden");
    $("#burnPrepBar").style.width = "12%";
    $("#burnPrepStage").textContent = subSrc === "auto" ? "上傳並辨識中…" : "載入字幕中…";

    try {
      const r = await fetch(API + "/api/burn/prepare", { method: "POST", body: fd });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || "送出失敗");
      pollPrepare(j.job_id);
    } catch (e) {
      btn.disabled = false;
      $("#burnPrepProg").classList.add("hidden");
      showErr("#burnPrepErr", connErr(e));
    }
  });

  function pollPrepare(id) {
    clearInterval(poll);
    poll = setInterval(async () => {
      try {
        const r = await fetch(API + "/api/status/" + id, { cache: "no-store" });
        if (!r.ok) return;
        const j = await r.json();
        $("#burnPrepBar").style.width = Math.max(12, Math.round((j.progress || 0) * 100)) + "%";
        $("#burnPrepStage").textContent = j.stage || "";
        if (j.state === "done") {
          clearInterval(poll);
          const sr = await fetch(API + "/api/burn/segments/" + id, { cache: "no-store" });
          const sj = await sr.json();
          if (!sr.ok) throw new Error(sj.detail || "取字幕失敗");
          mediaId = id;
          $("#burnPrepare").disabled = false;
          $("#burnPrepProg").classList.add("hidden");
          $("#burnVidTag").textContent = "🎬 " + (sj.title || videoFile.name);
          renderEditor(sj.segments || []);
          showStep(2);
        } else if (j.state === "error") {
          clearInterval(poll);
          $("#burnPrepare").disabled = false;
          $("#burnPrepProg").classList.add("hidden");
          showErr("#burnPrepErr", "處理失敗：" + (j.error || "未知"));
        }
      } catch (e) {
        clearInterval(poll);
        $("#burnPrepare").disabled = false;
        $("#burnPrepProg").classList.add("hidden");
        showErr("#burnPrepErr", connErr(e));
      }
    }, 1200);
  }

  // ================= 步驟二：燒錄 =================
  $("#burnBack").addEventListener("click", () => { clearInterval(poll); showStep(1); });

  $("#burnGo").addEventListener("click", async () => {
    hideErr("#burnErr");
    if (!mediaId) return showErr("#burnErr", "請先回上一步取得字幕");
    const { cues, bad } = collectCues();
    if (bad) return showErr("#burnErr", "有字幕的時間格式不正確（請用 分:秒，例如 1:23.5）");
    if (!cues.length) return showErr("#burnErr", "至少要有一句字幕");

    const payload = {
      media_id: mediaId,
      mode: burnMode,
      style: readStyle(),
      cq: parseInt($("#bsCq").value, 10),
      scale: parseInt($("#bsScale").value, 10),
      cues,
    };

    const btn = $("#burnGo");
    btn.disabled = true;
    $("#burnProg").classList.remove("hidden");
    $("#burnBar").style.width = "15%";
    $("#burnStage").textContent = "處理中…";

    try {
      const r = await fetch(API + "/api/burn/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || "送出失敗");
      pollBurn(j.job_id);
    } catch (e) {
      btn.disabled = false;
      $("#burnProg").classList.add("hidden");
      showErr("#burnErr", connErr(e));
    }
  });

  function pollBurn(id) {
    clearInterval(poll);
    poll = setInterval(async () => {
      try {
        const r = await fetch(API + "/api/status/" + id, { cache: "no-store" });
        if (!r.ok) return;
        const j = await r.json();
        $("#burnBar").style.width = Math.max(15, Math.round((j.progress || 0) * 100)) + "%";
        $("#burnStage").textContent = j.stage || "";
        if (j.state === "done") {
          clearInterval(poll);
          $("#burnGo").disabled = false;
          $("#burnProg").classList.add("hidden");
          $("#burnDownload").href = `${API}/api/burn_download/${id}`;
          $("#burnStep2").classList.add("hidden");
          $("#burnResult").classList.remove("hidden");
          $("#burnResult").scrollIntoView({ behavior: "smooth", block: "center" });
          window.toast && window.toast("字幕影片完成");
        } else if (j.state === "error") {
          clearInterval(poll);
          $("#burnGo").disabled = false;
          $("#burnProg").classList.add("hidden");
          showErr("#burnErr", "處理失敗：" + (j.error || "未知"));
        }
      } catch (e) {
        clearInterval(poll);
        $("#burnGo").disabled = false;
        $("#burnProg").classList.add("hidden");
        showErr("#burnErr", connErr(e));
      }
    }, 1500);
  }

  // ================= 共用 =================
  function showErr(sel, m) { const el = $(sel); el.textContent = m; el.classList.remove("hidden"); }
  function hideErr(sel) { $(sel).classList.add("hidden"); }
  function connErr(e) {
    const m = (e && e.message) || "";
    if (/fetch|network|failed/i.test(m)) return "無法連線逐字稿伺服器，請確認已啟動。";
    return m || "發生未知錯誤";
  }

  $("#burnAgain").addEventListener("click", () => {
    mediaId = null;
    editor.innerHTML = "";
    showStep(1);
  });
})();
