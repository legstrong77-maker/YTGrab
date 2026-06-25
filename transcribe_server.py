# -*- coding: utf-8 -*-
"""
逐字稿小工具 — 本機影音轉繁體中文逐字稿
使用 MediaTek-Research/Breeze-ASR-25 (Whisper-large-v2 微調，台灣中文 / 中英夾雜)
重用你 YTGrab 的 yt-dlp + ffmpeg，支援「貼網址」或「上傳本機檔案」。

啟動：  python transcribe_server.py
然後開：http://localhost:8001
"""

import os
import re
import sys
import json
import time
import uuid
import shutil
import threading
import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Body
from fastapi.responses import FileResponse, JSONResponse, HTMLResponse, Response
from fastapi.middleware.cors import CORSMiddleware
import io
import zipfile
from transformers import WhisperProcessor, WhisperForConditionalGeneration

# 安靜輸出：避免每段辨識都噴 transformers 警告（也減少在背景視窗卡住寫入的風險）
import warnings
warnings.filterwarnings("ignore")
try:
    from transformers.utils import logging as hf_logging
    hf_logging.set_verbosity_error()
except Exception:
    pass

# ---------------------------------------------------------------------------
# 設定
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
WORK_DIR = BASE_DIR / "transcribe_work"
WORK_DIR.mkdir(exist_ok=True)

# 與 server.js 相同的 ffmpeg 位置；找不到就退回系統 PATH
FFMPEG_DIR = r"C:\Users\User\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-8.1-full_build\bin"
FFMPEG = str(Path(FFMPEG_DIR) / "ffmpeg.exe")
if not Path(FFMPEG).exists():
    FFMPEG = shutil.which("ffmpeg") or "ffmpeg"

MODEL_ID = "MediaTek-Research/Breeze-ASR-25"
SAMPLE_RATE = 16000
CHUNK_SECONDS = 28          # 每段音訊長度（Whisper 上限 30s，留點餘裕）
BATCH_SIZE = 8              # 批次推論一次處理幾段（實測 8 段約 4.4x 加速、輸出不變）
PORT = 8001

# ---------------------------------------------------------------------------
# 繁體中文轉換（保證輸出繁體）
# ---------------------------------------------------------------------------
try:
    from opencc import OpenCC
    try:
        _cc = OpenCC("s2twp")    # 簡 -> 繁（台灣慣用詞）
    except Exception:
        _cc = OpenCC("s2tw")
    def to_traditional(text: str) -> str:
        try:
            return _cc.convert(text)
        except Exception:
            return text
except Exception:
    print("[警告] 找不到 opencc，輸出可能含簡體字。請 pip install opencc-python-reimplemented")
    def to_traditional(text: str) -> str:
        return text

# ---------------------------------------------------------------------------
# 中文斷詞（讓自動斷句不切在詞中間）；沒裝 jieba 時退回字元級切法
# ---------------------------------------------------------------------------
try:
    import jieba
    jieba.setLogLevel(20)
    _HAS_JIEBA = True
except Exception:
    _HAS_JIEBA = False
    print("[提示] 未安裝 jieba，自動斷句改用字元級切法。可 pip install jieba 取得更自然的斷句。")


# ---------------------------------------------------------------------------
# 載入模型（啟動時載入一次，常駐記憶體）
# ---------------------------------------------------------------------------
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
DTYPE = torch.bfloat16 if DEVICE == "cuda" else torch.float32

print(f"[模型] 載入 {MODEL_ID} ... device={DEVICE} dtype={DTYPE}")
if DEVICE == "cpu":
    print("[警告] 偵測不到 CUDA，將用 CPU 跑，速度會很慢。請確認已安裝 CUDA 版 PyTorch。")

_t0 = time.time()
processor = WhisperProcessor.from_pretrained(MODEL_ID)
model = WhisperForConditionalGeneration.from_pretrained(
    MODEL_ID, torch_dtype=DTYPE
).to(DEVICE).eval()
GPU_LOCK = threading.Lock()   # 序列化 GPU 推論
print(f"[模型] 載入完成，耗時 {time.time() - _t0:.1f}s")


def transcribe_chunk(wave: np.ndarray) -> str:
    """轉一段音訊（<=30s）成文字。"""
    inputs = processor(
        wave, sampling_rate=SAMPLE_RATE, return_tensors="pt"
    ).input_features.to(DEVICE, dtype=DTYPE)
    with torch.no_grad(), GPU_LOCK:
        try:
            # 新版 transformers：直接指定語言/任務
            ids = model.generate(
                inputs, language="zh", task="transcribe", max_new_tokens=440
            )
        except TypeError:
            # 舊版退回 forced_decoder_ids
            forced = processor.get_decoder_prompt_ids(language="zh", task="transcribe")
            ids = model.generate(
                inputs, forced_decoder_ids=forced, max_new_tokens=440
            )
    text = processor.batch_decode(ids, skip_special_tokens=True)[0]
    return to_traditional(text.strip())


def transcribe_batch(waves: list) -> list:
    """一次轉多段（批次推論，GPU 利用率高、長影片快很多）。回傳繁體文字列表。"""
    inputs = processor(
        waves, sampling_rate=SAMPLE_RATE, return_tensors="pt"
    ).input_features.to(DEVICE, dtype=DTYPE)
    with torch.no_grad(), GPU_LOCK:
        try:
            ids = model.generate(
                inputs, language="zh", task="transcribe", max_new_tokens=440
            )
        except TypeError:
            forced = processor.get_decoder_prompt_ids(language="zh", task="transcribe")
            ids = model.generate(
                inputs, forced_decoder_ids=forced, max_new_tokens=440
            )
    texts = processor.batch_decode(ids, skip_special_tokens=True)
    return [to_traditional(t.strip()) for t in texts]


# ---------------------------------------------------------------------------
# 音訊處理
# ---------------------------------------------------------------------------
def run(cmd: list) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )


def fetch_audio_from_url(url: str, out_base: Path) -> tuple[str, Path]:
    """用 yt-dlp 抓最佳音訊，回傳 (標題, 下載到的檔案路徑)。
    一次呼叫同時下載並寫出 info.json 取標題（原本拆成 dump-json + 下載兩次呼叫）。"""
    out_tmpl = str(out_base) + ".%(ext)s"
    dl = run([sys.executable, "-m", "yt_dlp", "--no-playlist",
              "--ffmpeg-location", FFMPEG_DIR, "-f", "bestaudio/best",
              "--write-info-json", "-o", out_tmpl, url])
    if dl.returncode != 0:
        raise RuntimeError("下載失敗：" + (dl.stderr or "未知錯誤，若為私人內容可能需要 cookies"))

    title = "audio"
    infos = sorted(out_base.parent.glob(out_base.name + "*.info.json"),
                   key=lambda p: p.stat().st_mtime, reverse=True)
    if infos:
        try:
            title = json.loads(infos[0].read_text(encoding="utf-8", errors="replace")).get("title", "audio")
        except Exception:
            pass

    files = sorted(
        [p for p in out_base.parent.glob(out_base.name + ".*") if not p.name.endswith(".info.json")],
        key=lambda p: p.stat().st_mtime, reverse=True,
    )
    if not files:
        raise RuntimeError("下載完成但找不到音訊檔")
    return title, files[0]


def to_wav16k(src: Path, dst: Path):
    """任意影音 -> 16kHz 單聲道 wav。"""
    r = run([FFMPEG, "-y", "-i", str(src), "-ar", str(SAMPLE_RATE),
             "-ac", "1", "-f", "wav", str(dst)])
    if r.returncode != 0 or not dst.exists():
        raise RuntimeError("音訊轉檔失敗：" + (r.stderr[-500:] if r.stderr else ""))


def fmt_ts(seconds: float) -> str:
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = int(seconds % 60)
    ms = int((seconds - int(seconds)) * 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


# ---------------------------------------------------------------------------
# YouTube / 平台「現成字幕」快速通道（有字幕就秒出，免下載音訊、免跑 GPU）
# ---------------------------------------------------------------------------
SUB_LANG_PREF = ["zh-hant", "zh-tw", "zh-hk", "zh", "zh-hans", "zh-cn", "en"]


def get_title(url: str) -> str:
    r = run([sys.executable, "-m", "yt_dlp", "--no-playlist",
             "--skip-download", "--print", "%(title)s", url])
    if r.returncode == 0 and r.stdout.strip():
        return r.stdout.strip().splitlines()[0]
    return "video"


def _subs_to_text(raw: str) -> str:
    """把 srt/vtt 內文抽成純逐字稿，並清掉自動字幕常見的滾動重複。"""
    out = []
    for line in raw.splitlines():
        s = line.strip()
        if not s or s.upper().startswith("WEBVTT"):
            continue
        if s.isdigit() or "-->" in s:
            continue
        s = re.sub(r"<[^>]+>", "", s)          # 去掉 <00:00:00.000>、<c> 等標籤
        s = re.sub(r"\{\\[^}]*\}", "", s)       # 去掉樣式標籤
        s = s.strip()
        if not s:
            continue
        # 自動字幕常見：上一行是這一行的前綴（滾動式），保留較長的那行
        if out and (s.startswith(out[-1]) or out[-1].startswith(s)):
            out[-1] = s if len(s) >= len(out[-1]) else out[-1]
            continue
        # 近窗去重：自動字幕常出現 A-B-A 的重複，比對最近幾行
        if s in out[-4:]:
            continue
        out.append(s)
    return "\n".join(out).strip()


def _find_sub(base: Path):
    cands = list(base.parent.glob(base.name + ".*.srt"))
    if not cands:
        return None

    def score(p):
        low = p.name.lower()
        for i, lang in enumerate(SUB_LANG_PREF):
            if f".{lang}." in low:
                return i
        return 999
    cands.sort(key=score)
    return cands[0]


def fetch_existing_subs(url: str, base: Path):
    """嘗試抓現成字幕：先人工字幕（乾淨），再退回自動字幕。回傳 (text, srt) 或 None。"""
    langs = "zh-Hant,zh-TW,zh-HK,zh,zh-Hans,zh-CN,en.*,en"
    common = [sys.executable, "-m", "yt_dlp", "--no-playlist",
              "--ffmpeg-location", FFMPEG_DIR, "--skip-download",
              "--sub-langs", langs, "--convert-subs", "srt", "-o", str(base)]
    # 第一輪：只抓人工字幕
    run(common + ["--write-subs", url])
    pick = _find_sub(base)
    # 第二輪：沒有人工字幕才抓自動字幕
    if pick is None:
        run(common + ["--write-auto-subs", url])
        pick = _find_sub(base)
    if pick is None:
        return None
    srt_raw = pick.read_text(encoding="utf-8", errors="replace")
    text = to_traditional(_subs_to_text(srt_raw))
    srt = to_traditional(srt_raw)
    if not text.strip():
        return None
    return text, srt


# ---------------------------------------------------------------------------
# 工作佇列（單一背景執行緒處理，輪詢取進度）
# ---------------------------------------------------------------------------
JOBS: dict[str, dict] = {}

# ---------------------------------------------------------------------------
# 歷史紀錄（持久化到 history.json，重開機後仍可瀏覽/下載）
# ---------------------------------------------------------------------------
HISTORY_FILE = WORK_DIR / "history.json"
HISTORY_LOCK = threading.Lock()


def load_history() -> list:
    try:
        return json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
    except Exception:
        return []


def record_history(job_id: str, title: str, source: str, chars: int):
    with HISTORY_LOCK:
        hist = load_history()
        hist = [r for r in hist if r.get("id") != job_id]   # 去重
        hist.insert(0, {"id": job_id, "title": title or job_id,
                        "source": source, "chars": chars, "ts": time.time()})
        hist = hist[:500]                                    # 最多保留 500 筆
        try:
            HISTORY_FILE.write_text(json.dumps(hist, ensure_ascii=False),
                                    encoding="utf-8")
        except Exception:
            pass


def valid_id(job_id: str) -> bool:
    return bool(re.fullmatch(r"[A-Za-z0-9]+", job_id or ""))


def title_for(job_id: str) -> str:
    j = JOBS.get(job_id)
    if j and j.get("title"):
        return j["title"]
    for r in load_history():
        if r.get("id") == job_id:
            return r.get("title") or job_id
    return job_id


def _transcribe_segments(media_path: Path, job: dict, base: Path,
                         prog_lo: float = 0.05, prog_hi: float = 0.95):
    """任意影音 → 帶時間軸的字幕段落 [(start, end, text)]。
    進度更新落在 [prog_lo, prog_hi]。回傳 None 代表使用者已取消。"""
    job.update(stage="轉換音訊格式…", progress=prog_lo)
    wav_path = base.with_suffix(".16k.wav")
    to_wav16k(media_path, wav_path)

    wave, sr = sf.read(str(wav_path), dtype="float32")
    if wave.ndim > 1:
        wave = wave.mean(axis=1)
    duration = len(wave) / sr
    step = CHUNK_SECONDS * sr
    total = max(1, int(np.ceil(len(wave) / step)))
    job["duration"] = duration

    valid = [i for i in range(total) if len(wave[i * step:(i + 1) * step]) >= sr * 0.2]
    nvalid = max(1, len(valid))
    segments = []
    done = 0
    for b in range(0, len(valid), BATCH_SIZE):
        if job.get("cancel"):
            job.update(state="cancelled", stage="已取消")
            return None
        grp = valid[b:b + BATCH_SIZE]
        pieces = [wave[i * step:(i + 1) * step] for i in grp]
        texts = transcribe_batch(pieces)
        for i, text in zip(grp, texts):
            if text:
                start = i * CHUNK_SECONDS
                end = min((i + 1) * CHUNK_SECONDS, duration)
                segments.append((start, end, text))
        done += len(grp)
        job.update(
            stage=f"辨識語音中… {done}/{nvalid} 段",
            progress=prog_lo + (prog_hi - prog_lo) * done / nvalid,
        )
    return segments


def segments_to_srt(segments) -> str:
    """段落 → SRT 文字。"""
    lines = []
    for idx, (start, end, text) in enumerate(segments, 1):
        lines.append(f"{idx}\n{fmt_ts(start)} --> {fmt_ts(end)}\n{text}\n")
    return "\n".join(lines)


def parse_ts(s: str) -> float:
    """時間字串 → 秒。支援 H:MM:SS,mmm / MM:SS.mmm / SS.mmm。"""
    s = (s or "").strip().replace(",", ".")
    try:
        sec = 0.0
        for p in s.split(":"):
            sec = sec * 60 + float(p)
        return max(0.0, sec)
    except ValueError:
        return 0.0


def parse_srt(raw: str):
    """SRT/VTT 文字 → [{start, end, text}]（秒）。容錯：忽略序號、合併多行、去標籤。"""
    cues = []
    raw = (raw or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    for blk in re.split(r"\n\s*\n", raw):
        lines = blk.split("\n")
        ti = next((i for i, l in enumerate(lines) if "-->" in l), None)
        if ti is None:
            continue
        m = re.search(r"([\d:.,]+)\s*-->\s*([\d:.,]+)", lines[ti])
        if not m:
            continue
        text = "\n".join(lines[ti + 1:]).strip()
        text = re.sub(r"<[^>]+>", "", re.sub(r"\{\\[^}]*\}", "", text)).strip()
        if text and not text.upper().startswith("WEBVTT"):
            cues.append({"start": parse_ts(m.group(1)), "end": parse_ts(m.group(2)), "text": text})
    return cues


_SENT_END = "。！？!?…；;"        # 句末標點：硬邊界
# 黏著字：一行不要停在這些字（它們和後字相連，例：的/了/和），避免「…的」斷行
_LEADING_BIND = set("的地得了和與跟或而把被在對從向給讓使之其且或於")


def _wrap_units(units, max_len):
    """把最小單位（jieba 詞或單字）平衡組行：每行盡量接近且不超過 max_len，
    且行尾不停在黏著字。回傳行字串列表。"""
    units = [u for u in units if u]
    total = sum(len(u) for u in units)
    if total == 0:
        return []
    if total <= max_len:
        return ["".join(units)]
    n = max(1, -(-total // max_len))     # 目標行數（無條件進位）
    target = total / n                    # 每行理想字數，讓長度平衡
    lines, cur = [], ""
    for u in units:
        if len(u) > max_len:              # 單一超長詞：硬切
            if cur:
                lines.append(cur)
                cur = ""
            for i in range(0, len(u), max_len):
                lines.append(u[i:i + max_len])
            continue
        if not cur:
            cur = u
            continue
        over = len(cur) + len(u) > max_len
        binder = cur[-1] in _LEADING_BIND
        if over and (not binder or len(cur) + len(u) > int(max_len * 1.3)):
            lines.append(cur)
            cur = u
        elif (not over) and len(cur) >= target and not binder:
            lines.append(cur)
            cur = u
        else:
            cur += u
    if cur:
        lines.append(cur)
    return [l for l in lines if l]


def split_segment_text(start: float, end: float, text: str, max_len: int = 18):
    """把一段辨識文字切成較短、好讀的字幕句（詞彙感知、不切詞中間），
    時間依字數比例分配。回傳 [{start,end,text}]。"""
    text = (text or "").strip()
    if not text:
        return []
    max_len = max(6, min(40, int(max_len) if str(max_len).strip() else 18))
    # 1) 先依句末標點切（保留標點當硬邊界）
    sentences, buf = [], ""
    for ch in text:
        buf += ch
        if ch in _SENT_END:
            sentences.append(buf.strip())
            buf = ""
    if buf.strip():
        sentences.append(buf.strip())
    # 2) 每句再平衡換行；有 jieba 用詞、否則退回單字
    refined = []
    for sent in sentences:
        if len(sent) <= max_len:
            refined.append(sent)
            continue
        units = jieba.lcut(sent) if _HAS_JIEBA else list(sent)
        refined.extend(_wrap_units(units, max_len))
    refined = [p for p in (x.strip() for x in refined) if p]
    if not refined:
        return [{"start": round(start, 3), "end": round(end, 3), "text": text}]
    # 3) 依字數比例分配時間
    total = sum(len(p) for p in refined) or 1
    span = max(0.001, end - start)
    out, t = [], start
    for i, p in enumerate(refined):
        e2 = end if i == len(refined) - 1 else t + span * len(p) / total
        out.append({"start": round(t, 3), "end": round(e2, 3), "text": p})
        t = e2
    return out


def expand_segments(segments, max_len: int = 18):
    """tuple 段落 [(s,e,text)] → 細切後的 cue dicts（更短、更像逐句字幕）。"""
    cues = []
    for (s, e, text) in segments:
        cues.extend(split_segment_text(s, e, text, max_len))
    return cues


def cues_to_srt(cues) -> str:
    """cue dicts → SRT 文字（排序、過濾空白、修正 end<=start）。"""
    clean = []
    for c in cues or []:
        text = str(c.get("text") or "").strip()
        if not text:
            continue
        try:
            s = max(0.0, float(c.get("start") or 0))
            e = float(c.get("end") or 0)
        except (TypeError, ValueError):
            continue
        if e <= s:
            e = s + 1.2
        clean.append((s, e, text))
    clean.sort(key=lambda x: x[0])
    lines = []
    for idx, (s, e, text) in enumerate(clean, 1):
        lines.append(f"{idx}\n{fmt_ts(s)} --> {fmt_ts(e)}\n{text}\n")
    return "\n".join(lines)


def process_job(job_id: str):
    job = JOBS[job_id]
    base = WORK_DIR / job_id
    try:
        # 0) 現成字幕快速通道：有字幕就秒出，免下載音訊、免跑模型
        if job["mode"] == "url" and job.get("prefer_subs"):
            job.update(stage="嘗試取得現成字幕…", progress=0.0)
            job["title"] = get_title(job["url"])
            try:
                subs = fetch_existing_subs(job["url"], base)
            except Exception:
                subs = None
            if subs:
                text, srt = subs
                (base.parent / f"{job_id}.txt").write_text(text, encoding="utf-8")
                (base.parent / f"{job_id}.srt").write_text(srt, encoding="utf-8")
                job.update(stage="完成（現成字幕）", progress=1.0, state="done",
                           text=text, srt=srt, source="subs")
                record_history(job_id, job["title"], "subs", len(text))
                return
            job.update(stage="無現成字幕，改用 AI 辨識…", progress=0.0)

        # 1) 取得音訊來源
        if job["mode"] == "url":
            job.update(stage="下載影片音訊中…", progress=0.0)
            title, raw = fetch_audio_from_url(job["url"], base)
            job["title"] = title
        else:
            raw = Path(job["upload_path"])
            job["title"] = job.get("title") or raw.stem

        # 2~3) 轉 16k wav 並分段批次辨識（共用函式）
        segments = _transcribe_segments(raw, job, base, prog_lo=0.05, prog_hi=0.98)
        if segments is None:   # 已取消
            return

        # 4) 組合結果
        full_text = "\n".join(s[2] for s in segments).strip()
        srt = segments_to_srt(segments)

        (base.parent / f"{job_id}.txt").write_text(full_text, encoding="utf-8")
        (base.parent / f"{job_id}.srt").write_text(srt, encoding="utf-8")

        job.update(stage="完成", progress=1.0, state="done",
                   text=full_text, srt=srt, source="asr")
        record_history(job_id, job["title"], "asr", len(full_text))
    except Exception as e:
        job.update(state="error", error=str(e), stage="發生錯誤")


# ASS 顏色為 &HBBGGRR（注意位元組順序與一般 RGB 相反）
ASS_COLORS = {
    "white": "&HFFFFFF", "black": "&H000000", "yellow": "&H00FFFF",
    "cyan": "&HFFFF00", "green": "&H00FF00", "red": "&H0000FF",
    "orange": "&H0080FF", "pink": "&HC1B6FF",
}


def _clamp_int(v, lo, hi, default):
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def build_force_style(s: dict) -> str:
    """把前端字幕樣式參數轉成 ffmpeg subtitles 濾鏡的 force_style 字串。"""
    s = s or {}
    font = str(s.get("font") or "Microsoft JhengHei").replace(",", " ").replace("'", "")
    size = _clamp_int(s.get("size"), 10, 80, 24)
    primary = ASS_COLORS.get(s.get("color"), "&HFFFFFF")
    outline_col = ASS_COLORS.get(s.get("outlineColor"), "&H000000")
    bold = -1 if s.get("bold") else 0
    align = {"bottom": 2, "middle": 5, "top": 8}.get(s.get("pos"), 2)
    margin_v = _clamp_int(s.get("marginV"), 0, 600, 40)
    parts = [
        f"FontName={font}", f"FontSize={size}",
        f"PrimaryColour={primary}", f"OutlineColour={outline_col}",
        f"Bold={bold}", f"Alignment={align}", f"MarginV={margin_v}",
    ]
    if s.get("box") == "black":
        # 不透明背景條（半透明黑底，&HAABBGGRR，AA=80 約 50%）
        parts += ["BorderStyle=3", "BackColour=&H80000000", "Outline=0", "Shadow=0"]
    else:
        outline = _clamp_int(s.get("outline"), 0, 6, 2)
        parts += ["BorderStyle=1", f"Outline={outline}", "Shadow=1"]
    return ",".join(parts)


def process_burn(job_id: str):
    """把字幕合進影片：soft=軟字幕軌（快）；hard=燒錄硬字幕（重新編碼，優先用 GPU）。
    auto=True 時先用 Whisper 辨識影片語音、自動產生字幕，再燒錄。"""
    job = JOBS[job_id]
    try:
        vid = Path(job["video_path"])
        srt = WORK_DIR / f"{job_id}.sub.srt"
        out = WORK_DIR / f"{job_id}.out.mp4"

        # 0) 自動辨識：沒有現成字幕，先從影片語音產生字幕
        if job.get("auto"):
            enc_lo = 0.55   # 辨識佔前半進度，編碼佔後半
            segments = _transcribe_segments(vid, job, WORK_DIR / job_id,
                                            prog_lo=0.03, prog_hi=enc_lo)
            if segments is None:   # 已取消
                return
            if not segments:
                raise RuntimeError("辨識不到語音內容，無法自動產生字幕")
            srt.write_text(segments_to_srt(segments), encoding="utf-8")
        else:
            enc_lo = 0.3

        if not srt.exists():
            raise RuntimeError("找不到字幕檔")

        if job["burn_mode"] == "soft":
            job.update(stage="封裝軟字幕中…", progress=max(enc_lo, 0.4))
            r = run([FFMPEG, "-y", "-i", str(vid), "-i", str(srt),
                     "-c", "copy", "-c:s", "mov_text",
                     "-metadata:s:s:0", "language=chi", str(out)])
            if r.returncode != 0 or not out.exists():
                raise RuntimeError("軟字幕封裝失敗：" + (r.stderr[-400:] if r.stderr else ""))
        else:
            job.update(stage="燒錄硬字幕中…（重新編碼，可能需要數分鐘）", progress=enc_lo)
            # 用相對檔名避開 Windows subtitles 濾鏡的路徑跳脫問題（cwd 設為 WORK_DIR）
            rel = f"{job_id}.sub.srt"
            style = build_force_style(job.get("style"))
            # 解析度縮放（維持原樣則不加）；縮放需在燒字幕前，故串在同一條 -vf
            scale = _clamp_int(job.get("scale"), 0, 4320, 0)
            vf_parts = []
            if scale and scale >= 144:
                vf_parts.append(f"scale=-2:{scale}")
            vf_parts.append(f"subtitles={rel}:force_style='{style}'")
            vf = ",".join(vf_parts)
            cq = _clamp_int(job.get("cq"), 0, 51, 23)
            base = [FFMPEG, "-y", "-i", str(vid), "-vf", vf, "-c:a", "copy"]
            kw = dict(capture_output=True, text=True, encoding="utf-8", errors="replace",
                      cwd=str(WORK_DIR), env={**os.environ, "PYTHONIOENCODING": "utf-8"})
            # 先試 GPU（nvenc），失敗退回 CPU（libx264）
            r = subprocess.run(base + ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", str(cq), str(out)], **kw)
            if r.returncode != 0 or not out.exists():
                job.update(stage="GPU 編碼不可用，改用 CPU 編碼…")
                r = subprocess.run(base + ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(cq), str(out)], **kw)
            if r.returncode != 0 or not out.exists():
                raise RuntimeError("字幕燒錄失敗：" + (r.stderr[-400:] if r.stderr else ""))

        job.update(stage="完成", progress=1.0, state="done")
    except Exception as e:
        job.update(state="error", error=str(e), stage="發生錯誤")


# ---------------------------------------------------------------------------
# FastAPI
# ---------------------------------------------------------------------------
app = FastAPI()

# 允許從 YTGrab 整合頁（http://localhost:3000）跨來源呼叫本服務
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)


@app.get("/", response_class=HTMLResponse)
def index():
    return (BASE_DIR / "transcribe.html").read_text(encoding="utf-8")


@app.post("/api/job")
async def create_job(
    mode: str = Form(...),
    url: str = Form(""),
    prefer_subs: str = Form("0"),
    file: UploadFile | None = File(None),
):
    # 限制記憶體：保留最近的工作，丟掉最舊且已結束的（檔案與歷史仍在磁碟）
    if len(JOBS) > 80:
        for k in list(JOBS.keys()):
            if len(JOBS) <= 60:
                break
            if JOBS[k].get("state") in ("done", "error"):
                JOBS.pop(k, None)

    job_id = uuid.uuid4().hex[:12]
    job = {"id": job_id, "mode": mode, "url": url, "state": "running",
           "stage": "排隊中…", "progress": 0.0, "title": "",
           "text": "", "srt": "", "error": "", "source": "",
           "prefer_subs": prefer_subs not in ("0", "", "false", "False")}

    if mode == "file":
        if file is None:
            raise HTTPException(400, "沒有收到檔案")
        suffix = Path(file.filename or "upload").suffix or ".bin"
        upload_path = WORK_DIR / f"{job_id}{suffix}"
        with open(upload_path, "wb") as f:
            shutil.copyfileobj(file.file, f)
        job["upload_path"] = str(upload_path)
        job["title"] = Path(file.filename or "upload").stem
    elif mode == "url":
        if not url.strip():
            raise HTTPException(400, "請貼上網址")
    else:
        raise HTTPException(400, "未知模式")

    JOBS[job_id] = job
    threading.Thread(target=process_job, args=(job_id,), daemon=True).start()
    return {"job_id": job_id}


@app.get("/api/status/{job_id}")
def status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "找不到工作")
    return {k: job.get(k) for k in
            ("id", "state", "stage", "progress", "title", "text", "srt",
             "error", "duration", "source")}


@app.get("/api/download/{job_id}/{fmt}")
def download(job_id: str, fmt: str):
    if fmt not in ("txt", "srt") or not valid_id(job_id):
        raise HTTPException(400, "參數錯誤")
    path = WORK_DIR / f"{job_id}.{fmt}"
    if not path.exists():
        raise HTTPException(404, "檔案不存在")
    safe = re.sub(r'[\\/:*?"<>|]', "_", title_for(job_id))
    return FileResponse(path, filename=f"{safe}.{fmt}",
                        media_type="text/plain; charset=utf-8")


@app.get("/api/download_zip")
def download_zip(ids: str, fmt: str = "txt"):
    """把多個已完成工作的逐字稿打包成一個 zip 下載。
    ids: 逗號分隔的 job_id；fmt: txt / srt / both。"""
    job_ids = [x for x in ids.split(",") if x]
    fmts = ["txt", "srt"] if fmt == "both" else [fmt]
    if any(f not in ("txt", "srt") for f in fmts):
        raise HTTPException(400, "格式錯誤")

    buf = io.BytesIO()
    used = set()
    count = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for jid in job_ids:
            if not valid_id(jid):
                continue
            safe = re.sub(r'[\\/:*?"<>|]', "_", title_for(jid))
            for f in fmts:
                p = WORK_DIR / f"{jid}.{f}"
                if not p.exists():
                    continue
                name = f"{safe}.{f}"
                k = 1
                while name in used:               # 避免同名覆蓋
                    name = f"{safe} ({k}).{f}"
                    k += 1
                used.add(name)
                zf.write(p, name)
                count += 1

    if count == 0:
        raise HTTPException(404, "沒有可下載的已完成逐字稿")
    return Response(
        content=buf.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="transcripts.zip"'},
    )


@app.get("/api/history")
def history():
    """回傳歷史紀錄（最新在前），只列出檔案還在的項目。"""
    out = []
    for r in load_history():
        if valid_id(r.get("id", "")) and (WORK_DIR / f"{r['id']}.txt").exists():
            out.append(r)
    return out


def translate_text(text: str, target: str) -> str:
    """用 Google（免金鑰）翻譯。中文來源用 auto 會失效，故以 CJK 偵測設來源。"""
    from deep_translator import GoogleTranslator
    src = "zh-CN" if re.search(r"[一-鿿]", text) else "auto"

    def tr(s: str) -> str:
        if not s.strip():
            return s
        return GoogleTranslator(source=src, target=target).translate(s)

    # Google 端點單次上限約 5000 字，按行切塊
    out, buf = [], ""
    for line in text.split("\n"):
        if len(buf) + len(line) + 1 > 4500:
            out.append(tr(buf))
            buf = ""
        buf += line + "\n"
    if buf.strip():
        out.append(tr(buf))
    return "\n".join(out).strip()


@app.post("/api/translate")
async def api_translate(text: str = Form(...), target: str = Form("en")):
    if not text.strip():
        raise HTTPException(400, "沒有內容可翻譯")
    try:
        return {"text": translate_text(text, target)}
    except Exception as e:
        raise HTTPException(500, f"翻譯失敗（雲端服務忙碌或被限流，請稍後再試）：{e}")


@app.get("/api/search")
def search(q: str = ""):
    """在歷史逐字稿中做全文搜尋（標題 + 內文），回傳含命中片段。"""
    q = (q or "").strip()
    if not q:
        return []
    ql = q.lower()
    out = []
    for r in load_history():
        jid = r.get("id", "")
        if not valid_id(jid):
            continue
        p = WORK_DIR / f"{jid}.txt"
        if not p.exists():
            continue
        title = r.get("title", "")
        text = p.read_text(encoding="utf-8", errors="replace")
        idx = text.lower().find(ql)
        in_title = ql in title.lower()
        if idx < 0 and not in_title:
            continue
        snippet = ""
        if idx >= 0:
            s = max(0, idx - 30)
            e = min(len(text), idx + len(q) + 50)
            snippet = ("…" if s > 0 else "") + text[s:e].replace("\n", " ") + ("…" if e < len(text) else "")
        out.append({**r, "snippet": snippet, "in_title": in_title})
    return out


@app.get("/api/result/{job_id}")
def result(job_id: str):
    """從磁碟讀回某次逐字稿的全文與字幕（供歷史重看，重開機後也行）。"""
    if not valid_id(job_id):
        raise HTTPException(400, "參數錯誤")
    txt = WORK_DIR / f"{job_id}.txt"
    srt = WORK_DIR / f"{job_id}.srt"
    if not txt.exists():
        raise HTTPException(404, "找不到逐字稿")
    return {
        "id": job_id,
        "title": title_for(job_id),
        "text": txt.read_text(encoding="utf-8", errors="replace"),
        "srt": srt.read_text(encoding="utf-8", errors="replace") if srt.exists() else "",
    }


@app.delete("/api/history")
def clear_history():
    """清空所有歷史逐字稿（檔案 + 紀錄）。"""
    with HISTORY_LOCK:
        for r in load_history():
            jid = r.get("id", "")
            if valid_id(jid):
                for p in WORK_DIR.glob(f"{jid}.*"):
                    try:
                        p.unlink()
                    except Exception:
                        pass
        try:
            HISTORY_FILE.write_text("[]", encoding="utf-8")
        except Exception:
            pass
    return {"ok": True}


@app.delete("/api/result/{job_id}")
def delete_result(job_id: str):
    """從歷史與磁碟刪除某次逐字稿。"""
    if not valid_id(job_id):
        raise HTTPException(400, "參數錯誤")
    for p in WORK_DIR.glob(f"{job_id}.*"):
        try:
            p.unlink()
        except Exception:
            pass
    with HISTORY_LOCK:
        hist = [r for r in load_history() if r.get("id") != job_id]
        try:
            HISTORY_FILE.write_text(json.dumps(hist, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
    JOBS.pop(job_id, None)
    return {"ok": True}


@app.post("/api/burn")
async def burn(
    mode: str = Form("soft"),
    source: str = Form("history"),    # history | file | auto
    history_id: str = Form(""),
    style: str = Form(""),            # JSON 字串：字幕樣式
    cq: str = Form("23"),             # 硬字幕畫質（越小越清晰）
    scale: str = Form("0"),           # 解析度高度，0=維持原樣
    video: UploadFile = File(...),
    srt: UploadFile | None = File(None),
):
    job_id = uuid.uuid4().hex[:12]
    vext = Path(video.filename or "video.mp4").suffix or ".mp4"
    vpath = WORK_DIR / f"{job_id}.invid{vext}"
    with open(vpath, "wb") as f:
        shutil.copyfileobj(video.file, f)

    auto = source == "auto"
    srt_path = WORK_DIR / f"{job_id}.sub.srt"
    if auto:
        pass   # 字幕由 process_burn 內辨識產生
    elif srt is not None and srt.filename:
        with open(srt_path, "wb") as f:
            shutil.copyfileobj(srt.file, f)
    elif valid_id(history_id) and (WORK_DIR / f"{history_id}.srt").exists():
        shutil.copyfile(WORK_DIR / f"{history_id}.srt", srt_path)
    else:
        raise HTTPException(400, "請提供字幕：自動辨識、上傳 .srt 或選擇一個歷史逐字稿")

    try:
        style_obj = json.loads(style) if style else {}
        if not isinstance(style_obj, dict):
            style_obj = {}
    except Exception:
        style_obj = {}

    JOBS[job_id] = {
        "id": job_id, "state": "running", "stage": "準備中…", "progress": 0.0,
        "title": Path(video.filename or "video").stem,
        "burn_mode": "hard" if mode == "hard" else "soft",
        "video_path": str(vpath), "error": "",
        "auto": auto, "style": style_obj,
        "cq": _clamp_int(cq, 0, 51, 23), "scale": _clamp_int(scale, 0, 4320, 0),
    }
    threading.Thread(target=process_burn, args=(job_id,), daemon=True).start()
    return {"job_id": job_id}


def process_prepare(job_id: str, source: str, history_id: str):
    """取得待校對字幕：auto=辨識影片語音；file/history=解析既有 SRT。"""
    job = JOBS[job_id]
    try:
        if source == "auto":
            segs = _transcribe_segments(Path(job["video_path"]), job,
                                        WORK_DIR / job_id, prog_lo=0.05, prog_hi=0.97)
            if segs is None:   # 已取消
                return
            cues = expand_segments(segs)
        elif source == "file":
            srt_file = WORK_DIR / f"{job_id}.src.srt"
            if not srt_file.exists():
                raise RuntimeError("找不到上傳的字幕檔")
            cues = parse_srt(srt_file.read_text(encoding="utf-8", errors="replace"))
        elif source == "history":
            hist = WORK_DIR / f"{history_id}.srt"
            if not (valid_id(history_id) and hist.exists()):
                raise RuntimeError("找不到該歷史逐字稿的字幕")
            cues = parse_srt(hist.read_text(encoding="utf-8", errors="replace"))
        else:
            raise RuntimeError("未知字幕來源")
        if not cues:
            raise RuntimeError("沒有可校對的字幕內容（可能是無語音或空字幕）")
        job.update(state="done", stage="字幕已就緒", progress=1.0, segments=cues)
    except Exception as e:
        job.update(state="error", error=str(e), stage="發生錯誤")


@app.post("/api/burn/prepare")
async def burn_prepare(
    source: str = Form("auto"),       # auto | history | file
    history_id: str = Form(""),
    video: UploadFile = File(...),
    srt: UploadFile | None = File(None),
):
    # 記憶體上限：丟掉最舊且已結束的工作
    if len(JOBS) > 80:
        for k in list(JOBS.keys()):
            if len(JOBS) <= 60:
                break
            if JOBS[k].get("state") in ("done", "error"):
                JOBS.pop(k, None)

    job_id = uuid.uuid4().hex[:12]
    vext = Path(video.filename or "video.mp4").suffix or ".mp4"
    vpath = WORK_DIR / f"{job_id}.invid{vext}"
    with open(vpath, "wb") as f:
        shutil.copyfileobj(video.file, f)
    if source == "file" and srt is not None and srt.filename:
        with open(WORK_DIR / f"{job_id}.src.srt", "wb") as f:
            shutil.copyfileobj(srt.file, f)

    JOBS[job_id] = {
        "id": job_id, "state": "running", "stage": "準備中…", "progress": 0.0,
        "title": Path(video.filename or "video").stem,
        "video_path": str(vpath), "error": "", "segments": [], "duration": 0,
    }
    threading.Thread(target=process_prepare, args=(job_id, source, history_id), daemon=True).start()
    return {"job_id": job_id}


@app.get("/api/burn/segments/{job_id}")
def burn_segments(job_id: str):
    """取回某次 prepare 產生、待校對的字幕段落。"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "找不到工作（可能已逾時，請重新辨識）")
    return {"title": job.get("title"), "duration": job.get("duration", 0),
            "segments": job.get("segments", [])}


@app.post("/api/burn/render")
def burn_render(payload: dict = Body(...)):
    """用校對後的字幕燒錄影片（影片沿用 prepare 時上傳的，不需重傳）。"""
    media_id = str(payload.get("media_id", ""))
    if not valid_id(media_id):
        raise HTTPException(400, "參數錯誤")
    media = next(iter(WORK_DIR.glob(f"{media_id}.invid.*")), None)
    if media is None:
        raise HTTPException(404, "找不到影片（可能已逾時，請重新選擇影片）")

    srt_text = cues_to_srt(payload.get("cues") or [])
    if not srt_text.strip():
        raise HTTPException(400, "沒有字幕內容可燒錄")

    job_id = uuid.uuid4().hex[:12]
    (WORK_DIR / f"{job_id}.sub.srt").write_text(srt_text, encoding="utf-8")
    style = payload.get("style") if isinstance(payload.get("style"), dict) else {}
    JOBS[job_id] = {
        "id": job_id, "state": "running", "stage": "準備中…", "progress": 0.0,
        "title": (JOBS.get(media_id) or {}).get("title") or media_id,
        "burn_mode": "hard" if payload.get("mode") == "hard" else "soft",
        "video_path": str(media), "error": "", "auto": False, "style": style,
        "cq": _clamp_int(payload.get("cq"), 0, 51, 23),
        "scale": _clamp_int(payload.get("scale"), 0, 4320, 0),
    }
    threading.Thread(target=process_burn, args=(job_id,), daemon=True).start()
    return {"job_id": job_id}


@app.post("/api/burn/resegment")
def burn_resegment(payload: dict = Body(...)):
    """依指定每行字數，對現有字幕重新自動斷句：先把相鄰相接的句子併回原語流，
    再以新長度重切（時間依字數比例重分配）。"""
    line_len = _clamp_int(payload.get("line_len"), 6, 40, 18)
    segs = []
    for c in payload.get("cues") or []:
        text = str(c.get("text") or "").strip()
        if not text:
            continue
        try:
            s = max(0.0, float(c.get("start") or 0))
            e = float(c.get("end") or 0)
        except (TypeError, ValueError):
            continue
        if e <= s:
            e = s + 1.2
        segs.append((s, e, text))
    segs.sort(key=lambda x: x[0])
    # 相鄰且幾乎相接（間隔 < 0.4s）的句子併回原語流，讓重切能跨句重組
    merged = []
    for (s, e, text) in segs:
        if merged and s - merged[-1][1] <= 0.4:
            ps, pe, pt = merged[-1]
            merged[-1] = (ps, e, pt + text)
        else:
            merged.append((s, e, text))
    return {"segments": expand_segments(merged, line_len)}


@app.get("/api/burn_download/{job_id}")
def burn_download(job_id: str):
    if not valid_id(job_id):
        raise HTTPException(400, "參數錯誤")
    out = WORK_DIR / f"{job_id}.out.mp4"
    if not out.exists():
        raise HTTPException(404, "尚未完成或不存在")
    safe = re.sub(r'[\\/:*?"<>|]', "_", title_for(job_id))
    return FileResponse(out, filename=f"{safe}_字幕.mp4", media_type="video/mp4")


@app.post("/api/cancel/{job_id}")
def cancel_job(job_id: str):
    job = JOBS.get(job_id)
    if job and job.get("state") == "running":
        job["cancel"] = True
    return {"ok": True}


@app.get("/api/health")
def health():
    return {"device": DEVICE, "model": MODEL_ID,
            "cuda": torch.cuda.is_available()}


if __name__ == "__main__":
    print(f"\n逐字稿工具已啟動：http://localhost:{PORT}\n")
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
