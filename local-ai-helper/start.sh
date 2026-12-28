#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 not found. Please install Python 3.10+ first."
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Warning: ffmpeg not found on PATH."
  echo "  macOS:  brew install ffmpeg"
  echo "  Ubuntu: sudo apt install ffmpeg"
fi

if [ ! -d ".venv" ]; then
  echo "[StageVox AI Helper] Creating virtual environment (.venv)..."
  python3 -m venv .venv
fi

source .venv/bin/activate
echo "[StageVox AI Helper] Installing / verifying dependencies (Demucs + yt-dlp + FastAPI)..."
pip install --upgrade pip >/dev/null
pip install -r requirements.txt

echo "[StageVox AI Helper] Starting on http://127.0.0.1:8765 ..."
python3 server.py
