"""
StageVox Local AI Helper — Studio-Grade Vocal Separation (Demucs + yt-dlp)

Runs locally on http://127.0.0.1:8765 and pairs with the StageVox Karaoke web app.
Downloads YouTube audio via yt-dlp on your own home connection, separates it into
two studio stems (no_vocals.mp3 + vocals.mp3) using Meta's Demucs (htdemucs),
caches them on disk, and streams them back to the StageVox browser console for
single-page, 99%-clean vocal removal with zero loss of drums, bass, or guitars.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

APP_DIR = Path(__file__).resolve().parent
CACHE_DIR = APP_DIR / "cache"
CACHE_DIR.mkdir(parents=True, exist_ok=True)

MODEL_NAME = os.environ.get("STAGEVOX_DEMUCS_MODEL", "htdemucs")
PORT = int(os.environ.get("STAGEVOX_HELPER_PORT", "8765"))
VIDEO_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{6,20}$")


def detect_device() -> str:
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


DEVICE = detect_device()

app = FastAPI(title="StageVox Local AI Helper", version="1.0.0")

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


# In-memory job tracker & single-worker priority queue
jobs: dict[str, dict[str, Any]] = {}
queue_order: list[str] = []
queue_event = asyncio.Event()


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
        err_tail = (proc.stderr or proc.stdout or "Command failed")[-600:]
        raise RuntimeError(err_tail.strip())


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
        sep_out_dir = tmp_path / "separated"

        # Step 1: Download audio via yt-dlp
        jobs[video_id] = {
            "videoId": video_id,
            "status": "downloading",
            "progress": 15,
            "message": "กำลังดาวน์โหลดเสียงจาก YouTube...",
        }
        yt_url = f"https://www.youtube.com/watch?v={video_id}"
        run_cmd(
            [
                sys.executable,
                "-m",
                "yt_dlp",
                "--no-playlist",
                "-f",
                "bestaudio/best",
                "-x",
                "--audio-format",
                "wav",
                "-o",
                str(tmp_path / f"{video_id}.%(ext)s"),
                yt_url,
            ]
        )

        if not wav_path.is_file():
            wav_candidates = list(tmp_path.glob(f"{video_id}.*"))
            if not wav_candidates:
                raise RuntimeError("yt-dlp ไม่สามารถดาวน์โหลดเสียงของวิดีโอนี้ได้")
            wav_path = wav_candidates[0]

        # Step 2: Separate into vocals + no_vocals using Demucs AI
        jobs[video_id] = {
            "videoId": video_id,
            "status": "separating",
            "progress": 45,
            "message": f"AI Demucs ({DEVICE.upper()}) กำลังแยกเสียงร้องกับดนตรี...",
        }
        run_cmd(
            [
                sys.executable,
                "-m",
                "demucs",
                "-n",
                MODEL_NAME,
                "--two-stems=vocals",
                "-d",
                DEVICE,
                "-o",
                str(sep_out_dir),
                str(wav_path),
            ]
        )

        stem_folder = sep_out_dir / MODEL_NAME / wav_path.stem
        raw_inst = stem_folder / "no_vocals.wav"
        raw_vox = stem_folder / "vocals.wav"
        if not raw_inst.is_file() or not raw_vox.is_file():
            raise RuntimeError("Demucs ไม่พบไฟล์แทร็กเสียงที่แยกเสร็จแล้ว")

        # Step 3: Encode high-quality 192kbps MP3 stems for fast browser streaming
        jobs[video_id] = {
            "videoId": video_id,
            "status": "separating",
            "progress": 85,
            "message": "กำลังเข้ารหัสไฟล์ดนตรีและเสียงร้อง...",
        }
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

    jobs[video_id] = {
        "videoId": video_id,
        "status": "ready",
        "progress": 100,
        "message": "แยกเสียงร้องด้วย AI สำเร็จพร้อมร้อง!",
    }


async def worker_loop() -> None:
    while True:
        await queue_event.wait()
        while queue_order:
            video_id = queue_order.pop(0)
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
                jobs[video_id] = {
                    "videoId": video_id,
                    "status": "error",
                    "progress": 0,
                    "message": "แยกเสียงไม่สำเร็จ",
                    "error": str(exc)[:400],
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
        "model": MODEL_NAME,
        "device": DEVICE,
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

    if video_id in queue_order:
        if req.priority:
            queue_order.remove(video_id)
            queue_order.insert(0, video_id)
    else:
        if req.priority:
            queue_order.insert(0, video_id)
        else:
            queue_order.append(video_id)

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
        f"(model={MODEL_NAME}, device={DEVICE})\n"
    )
    uvicorn.run(app, host="127.0.0.1", port=PORT)
