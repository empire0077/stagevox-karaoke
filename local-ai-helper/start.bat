@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo [Error] Python 3.10+ not found. Please install Python from https://www.python.org/
  pause
  exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [Warning] ffmpeg not found! Install it via: winget install Gyan.FFmpeg
  echo Then reopen this script.
  echo.
)

if not exist ".venv" (
  echo [StageVox AI Helper] Creating virtual environment...
  python -m venv .venv
)

call .venv\Scripts\activate.bat
echo [StageVox AI Helper] Installing / upgrading demucs-infer + yt-dlp + FastAPI...
python -m pip install --upgrade pip >nul
pip uninstall -y demucs >nul 2>nul
pip install --upgrade -r requirements.txt

echo [StageVox AI Helper] Verifying AI engine imports...
python -c "import torch, soundfile, yt_dlp; from demucs_infer import DemucsSeparator; print(f'  OK: torch {torch.__version__}, demucs-infer ready')"

echo [StageVox AI Helper] Starting on http://127.0.0.1:8765 ...
python server.py
pause
