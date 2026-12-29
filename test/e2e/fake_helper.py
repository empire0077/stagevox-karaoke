"""The real helper with YouTube and the AI model replaced by generated tones."""
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "local-ai-helper"))
import server  # noqa: E402
import uvicorn  # noqa: E402


def separate(video_id):
    server.jobs[video_id] = {"videoId": video_id, "status": "separating", "progress": 40, "message": "กำลังแยกเสียง"}
    time.sleep(3)
    if video_id.startswith("bad"):
        raise RuntimeError("วิดีโอนี้ใช้ไม่ได้")
    song = server.CACHE_DIR / video_id
    song.mkdir(parents=True, exist_ok=True)
    for name, hz in (("no_vocals", 220), ("vocals", 880)):
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", f"sine={hz}:d=40", "-b:a", "192k", str(song / f"{name}.mp3")],
            check=True,
        )


server.separate_sync = separate
uvicorn.run(server.app, host="127.0.0.1", port=server.PORT, log_level="warning")
