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
echo "[StageVox AI Helper] Installing / upgrading dependencies (demucs-infer + yt-dlp + FastAPI)..."
pip install --upgrade pip >/dev/null
# Remove legacy unmaintained `demucs` if present from an earlier install
pip uninstall -y demucs >/dev/null 2>&1 || true
pip install --upgrade -r requirements.txt

echo "[StageVox AI Helper] Verifying AI engine imports..."
python3 -c "import torch, soundfile, yt_dlp; from demucs_infer import DemucsSeparator; print(f'  OK: torch {torch.__version__}, demucs-infer ready')"

echo "[StageVox AI Helper] Starting on http://127.0.0.1:8765 ..."
python3 server.py
