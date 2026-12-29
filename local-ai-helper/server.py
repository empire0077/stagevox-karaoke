"""
StageVox Local AI Helper — Studio-Grade Vocal Separation (demucs-infer + yt-dlp)

Runs locally on http://127.0.0.1:8765 and pairs with the StageVox Karaoke web app.
Downloads YouTube audio via yt-dlp on your own connection, separates it into
two studio stems (no_vocals.mp3 + vocals.mp3) using Meta's Hybrid Transformer Demucs
(htdemucs) via `demucs-infer` (Python 3.10–3.13+ & PyTorch 2.x compatible, zero
torchaudio/torchcodec dependency), caches them on disk, and streams them back to
the StageVox browser console for single-page, studio-clean vocal removal.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from job_queue import JobQueue, QuotaExceeded, prune_cache

APP_DIR = Path(__file__).resolve().parent
CACHE_DIR = Path(os.environ.get("STAGEVOX_CACHE_DIR", APP_DIR / "cache"))
CACHE_DIR.mkdir(parents=True, exist_ok=True)

MODEL_NAME = os.environ.get("STAGEVOX_DEMUCS_MODEL", "htdemucs")
PORT = int(os.environ.get("STAGEVOX_HELPER_PORT", "8765"))
CACHE_MAX_BYTES = int(float(os.environ.get("STAGEVOX_CACHE_MAX_GB", "20")) * 1024**3)
MAX_SONG_SECONDS = int(os.environ.get("STAGEVOX_MAX_SONG_SECONDS", "900"))
TARGET_SAMPLE_RATE = 44100
VIDEO_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{6,20}$")


def detect_device() -> str:
    override = os.environ.get("STAGEVOX_DEMUCS_DEVICE", "").strip().lower()
    if override in ("cpu", "cuda") or override.startswith("cuda:"):
        return override
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
    except Exception:
        pass
    # Note: demucs-infer intentionally uses CUDA or CPU (Apple Silicon CPU with
    # Accelerate/NEON avoids PyTorch MPS complex-STFT failures and runs reliably).
    return "cpu"


DEVICE = detect_device()

app = FastAPI(title="StageVox Local AI Helper", version="1.1.0")

# Allow StageVox Cloud Run app, custom .cloud.run domains, and localhost
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


class SeparateRequest(BaseModel):
    videoId: str
    priority: bool = False
    # Signed-in account, filled in by the web server. Absent for local use.
    requester: str | None = None


# In-memory job tracker, single-worker priority queue, and lazy reusable model
jobs: dict[str, dict[str, Any]] = {}
waiting = JobQueue()
queue_event = asyncio.Event()

_separator_lock = threading.Lock()
_separator_instance: Any = None


def get_separator() -> Any:
    """Lazily initialize and cache DemucsSeparator in memory across songs."""
    global _separator_instance
    with _separator_lock:
        if _separator_instance is None:
            from demucs_infer import DemucsSeparator

            print(
                f"[StageVox AI Helper] Loading AI model '{MODEL_NAME}' on {DEVICE.upper()} "
                "(first run downloads ~80 MB weights)...",
                flush=True,
            )
            _separator_instance = DemucsSeparator(model=MODEL_NAME, device=DEVICE)
            print("[StageVox AI Helper] AI model ready.", flush=True)
        return _separator_instance


def validate_video_id(video_id: str) -> str:
    vid = (video_id or "").strip()
    if not VIDEO_ID_RE.match(vid):
        raise HTTPException(status_code=400, detail="Invalid YouTube videoId")
    return vid


def stem_paths(video_id: str) -> tuple[Path, Path]:
    song_dir = CACHE_DIR / video_id
    return song_dir / "no_vocals.mp3", song_dir / "vocals.mp3"


def is_cached(video_id: str) -> bool:
    inst, vox = stem_paths(video_id)
    return inst.is_file() and vox.is_file() and inst.stat().st_size > 1024


def run_cmd(cmd: list[str]) -> None:
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        combined = (proc.stderr or proc.stdout or "Command failed").strip()
        print(f"[StageVox AI Helper] Command failed ({' '.join(cmd[:4])}):\n{combined}", file=sys.stderr, flush=True)
        lines = [line.strip() for line in combined.splitlines() if line.strip()]
        summary = " | ".join(lines[-4:]) if lines else "Command failed"
        raise RuntimeError(summary[-500:])


_ytdlp_upgrade_lock = threading.Lock()
_ytdlp_last_upgrade = 0.0


def upgrade_ytdlp() -> bool:
    """YouTube changes break old yt-dlp releases; refresh it at most every 6 hours."""
    global _ytdlp_last_upgrade
    with _ytdlp_upgrade_lock:
        if _ytdlp_last_upgrade and time.monotonic() - _ytdlp_last_upgrade < 6 * 3600:
            return False
        _ytdlp_last_upgrade = time.monotonic()
        try:
            run_cmd([sys.executable, "-m", "pip", "install", "-q", "-U", "yt-dlp[default]"])
            return True
        except RuntimeError:
            return False


def download_audio(video_id: str, tmp_path: Path) -> Path:
    cmd = [
        sys.executable,
        "-m",
        "yt_dlp",
        "--no-playlist",
        "--no-warnings",
        "--js-runtimes",
        "deno",
        "--js-runtimes",
        "node",
        "--match-filter",
        f"!is_live & duration <=? {MAX_SONG_SECONDS}",
        "-f",
        "bestaudio/best",
        "-o",
        str(tmp_path / "raw_audio.%(ext)s"),
        f"https://www.youtube.com/watch?v={video_id}",
    ]
    try:
        run_cmd(cmd)
    except RuntimeError:
        if not upgrade_ytdlp():
            raise
        run_cmd(cmd)

    found = [
        p for p in sorted(tmp_path.glob("raw_audio.*")) if p.suffix not in (".part", ".ytdl")
    ]
    if not found:
        raise RuntimeError(
            f"ตัดเสียงได้เฉพาะเพลงที่ยาวไม่เกิน {MAX_SONG_SECONDS // 60} นาทีและไม่ใช่ไลฟ์สด"
        )
    return found[0]


def prevent_clip(audio: np.ndarray) -> np.ndarray:
    """Gently rescale if peak exceeds -0.1 dBFS to prevent digital clipping."""
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 0.99:
        audio = audio * (0.99 / peak)
    return np.clip(audio, -1.0, 1.0)


def separate_sync(video_id: str) -> None:
    if is_cached(video_id):
        jobs[video_id] = {
            "videoId": video_id,
            "status": "ready",
            "progress": 100,
            "message": "พร้อมเล่น (โหลดจากแคช)",
        }
        return

    if not shutil.which("ffmpeg"):
        raise RuntimeError(
            "ไม่พบ ffmpeg ในเครื่อง กรุณาติดตั้ง ffmpeg ก่อน (Windows: winget install Gyan.FFmpeg / Mac: brew install ffmpeg)"
        )

    song_dir = CACHE_DIR / video_id
    song_dir.mkdir(parents=True, exist_ok=True)
    inst_out, vox_out = stem_paths(video_id)

    with tempfile.TemporaryDirectory(prefix=f"stagevox_{video_id}_") as tmp:
        tmp_path = Path(tmp)
        wav_path = tmp_path / f"{video_id}.wav"

        # Step 1: Download best audio via yt-dlp
        jobs[video_id] = {
            "videoId": video_id,
            "status": "downloading",
            "progress": 15,
            "message": "กำลังดาวน์โหลดเสียงจาก YouTube...",
        }
        raw_audio = download_audio(video_id, tmp_path)

        # Normalize to exact 44.1 kHz stereo PCM WAV for Demucs (no torchaudio needed)
        run_cmd(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(raw_audio),
                "-vn",
                "-ar",
                str(TARGET_SAMPLE_RATE),
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(wav_path),
            ]
        )

        # Step 2: Separate into vocals + no_vocals using demucs-infer (PyTorch 2.x / Python 3.13+)
        jobs[video_id] = {
            "videoId": video_id,
            "status": "separating",
            "progress": 40,
            "message": f"AI Demucs ({DEVICE.upper()}) กำลังแยกเสียงร้องกับดนตรี...",
        }
        import torch

        separator = get_separator()
        audio_np, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
        # soundfile returns [time, channels]; Demucs expects [channels, time]
        waveform = torch.from_numpy(audio_np.T.copy())

        with torch.no_grad():
            _, stems = separator(waveform, sample_rate=int(sr))

        if "vocals" not in stems:
            raise RuntimeError(f"โมเดล {MODEL_NAME} ไม่ส่งออกแทร็ก vocals (พบ: {', '.join(stems.keys())})")

        vox_tensor = stems["vocals"].detach().cpu().float()
        if "no_vocals" in stems:
            inst_tensor = stems["no_vocals"].detach().cpu().float()
        elif "non_vocals" in stems:
            inst_tensor = stems["non_vocals"].detach().cpu().float()
        else:
            other_stems = [
                tensor.detach().cpu().float()
                for name, tensor in stems.items()
                if name != "vocals"
            ]
            if not other_stems:
                raise RuntimeError("ไม่พบแทร็กเสียงดนตรีหลังแยกเสียง")
            inst_tensor = torch.stack(other_stems, dim=0).sum(dim=0)

        # Step 3: Write clean WAV stems and encode 192 kbps MP3 for instant browser streaming
        jobs[video_id] = {
            "videoId": video_id,
            "status": "separating",
            "progress": 85,
            "message": "กำลังเข้ารหัสไฟล์ดนตรีและเสียงร้อง...",
        }
        raw_inst = tmp_path / "no_vocals.wav"
        raw_vox = tmp_path / "vocals.wav"
        sf.write(str(raw_inst), prevent_clip(inst_tensor.numpy().T), int(sr), subtype="PCM_16")
        sf.write(str(raw_vox), prevent_clip(vox_tensor.numpy().T), int(sr), subtype="PCM_16")

        inst_tmp = song_dir / "no_vocals.tmp.mp3"
        vox_tmp = song_dir / "vocals.tmp.mp3"
        run_cmd(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(raw_inst),
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "192k",
                str(inst_tmp),
            ]
        )
        run_cmd(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(raw_vox),
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "192k",
                str(vox_tmp),
            ]
        )
        inst_tmp.replace(inst_out)
        vox_tmp.replace(vox_out)
        for removed in prune_cache(CACHE_DIR, CACHE_MAX_BYTES, keep=video_id):
            jobs.pop(removed, None)

    jobs[video_id] = {
        "videoId": video_id,
        "status": "ready",
        "progress": 100,
        "message": "แยกเสียงร้องด้วย AI สำเร็จพร้อมร้อง!",
    }


async def worker_loop() -> None:
    while True:
        await queue_event.wait()
        while (video_id := waiting.pop()) is not None:
            if is_cached(video_id):
                jobs[video_id] = {
                    "videoId": video_id,
                    "status": "ready",
                    "progress": 100,
                    "message": "พร้อมเล่น (โหลดจากแคช)",
                }
                continue
            try:
                await asyncio.to_thread(separate_sync, video_id)
            except Exception as exc:
                print(
                    f"[StageVox AI Helper] Separation failed for {video_id}:",
                    file=sys.stderr,
                    flush=True,
                )
                traceback.print_exc(file=sys.stderr)
                err_msg = f"{type(exc).__name__}: {exc}".strip()
                jobs[video_id] = {
                    "videoId": video_id,
                    "status": "error",
                    "progress": 0,
                    "message": "แยกเสียงไม่สำเร็จ",
                    "error": err_msg[-400:],
                }
        queue_event.clear()


@app.on_event("startup")
async def on_startup() -> None:
    asyncio.create_task(worker_loop())


@app.get("/health")
async def health() -> dict[str, Any]:
    cached = sum(1 for d in CACHE_DIR.iterdir() if d.is_dir() and is_cached(d.name))
    return {
        "status": "ok",
        "service": "stagevox-local-ai-helper",
        "engine": "demucs-infer",
        "model": MODEL_NAME,
        "device": DEVICE,
        "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "ffmpeg": bool(shutil.which("ffmpeg")),
        "cachedCount": cached,
    }


@app.post("/api/separate")
async def request_separate(req: SeparateRequest) -> dict[str, Any]:
    video_id = validate_video_id(req.videoId)

    if is_cached(video_id):
        status = {
            "videoId": video_id,
            "status": "ready",
            "progress": 100,
            "message": "พร้อมเล่น (โหลดจากแคช)",
        }
        jobs[video_id] = status
        return status

    existing = jobs.get(video_id)
    if existing and existing.get("status") in ("downloading", "separating"):
        return existing

    try:
        dropped = waiting.submit(video_id, req.requester, req.priority)
    except QuotaExceeded as exc:
        raise HTTPException(status_code=429, detail=str(exc)) from exc
    for old in dropped:
        jobs.pop(old, None)

    status = {
        "videoId": video_id,
        "status": "queued",
        "progress": 5,
        "message": "อยู่ในคิวรอ AI แยกเสียง...",
    }
    jobs[video_id] = status
    queue_event.set()
    return status


@app.get("/api/status/{video_id}")
async def get_status(video_id: str) -> dict[str, Any]:
    vid = validate_video_id(video_id)
    if is_cached(vid):
        return {
            "videoId": vid,
            "status": "ready",
            "progress": 100,
            "message": "พร้อมเล่น (AI แยกเสียงแล้ว)",
        }
    position = waiting.position(vid)
    if position:
        return {**jobs[vid], "message": f"รอตัดเสียงร้อง ลำดับที่ {position}"}
    return jobs.get(
        vid,
        {
            "videoId": vid,
            "status": "idle",
            "progress": 0,
            "message": "ยังไม่ได้แยกเสียง",
        },
    )


@app.get("/api/stems/{video_id}/{stem}")
async def serve_stem(video_id: str, stem: str) -> FileResponse:
    vid = validate_video_id(video_id)
    inst, vox = stem_paths(vid)
    if stem == "no_vocals.mp3":
        target = inst
    elif stem == "vocals.mp3":
        target = vox
    else:
        raise HTTPException(status_code=400, detail="Invalid stem name")

    if not target.is_file():
        raise HTTPException(status_code=404, detail="Stem not ready yet")

    os.utime(target.parent)  # mark as recently played so the cache keeps it
    return FileResponse(
        path=target,
        media_type="audio/mpeg",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.delete("/api/cache/{video_id}")
async def delete_cached_song(video_id: str) -> dict[str, str]:
    vid = validate_video_id(video_id)
    song_dir = CACHE_DIR / vid
    if song_dir.is_dir():
        shutil.rmtree(song_dir, ignore_errors=True)
    jobs.pop(vid, None)
    return {"status": "deleted", "videoId": vid}


if __name__ == "__main__":
    import uvicorn

    print(
        f"\n[StageVox AI Helper] Starting on http://127.0.0.1:{PORT} "
        f"(engine=demucs-infer, model={MODEL_NAME}, device={DEVICE})\n"
    )
    uvicorn.run(app, host="127.0.0.1", port=PORT)
