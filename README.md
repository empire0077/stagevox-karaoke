# StageVox Karaoke

Zero-install YouTube Karaoke web application with real-time vocal removal, pitch shifting, 3-band EQ, loudness normalization, QR code mobile queue syncing, wireless phone microphones, **Manifest V3 Chrome Extension** (single-page quick mode), and **Local AI Helper (Meta Demucs)** for studio-grade 99% vocal separation.

🔗 **Live App:** https://stagevox-karaoke-638035331950.asia-east1.run.app

## 3 Audio Modes (Choose what fits your setup)

1. **Local AI Helper (`local-ai-helper/`) — 99% Clean Studio Vocal Separation on 1 Single Page**
   - Uses `yt-dlp` + Meta **Demucs (`htdemucs`)** locally on your computer to separate songs into two true stems (`no_vocals.mp3` + `vocals.mp3`).
   - Drums, snare, bass, and guitars remain **100% intact** while vocals drop to 0% (or smoothly adjust 0–100% as guide vocals).
   - Automatically pre-processes the next 2 songs in your karaoke queue in the background while you sing, and caches separated tracks on disk.
   - See [`local-ai-helper/README.md`](local-ai-helper/README.md) for 1-click setup (`start.bat` / `./start.sh`).

2. **Chrome Extension (`chrome-extension/`) — Instant Single-Page Mode (No Python/AI required)**
   - Manifest V3 extension using `chrome.tabCapture` + Offscreen Document running our 1024-pt STFT Vocal Remover, Pitch Shifter, 3-Band EQ, and Loudness Normalizer on the exact same page (no 2nd tab, no Share dialog).
   - Syncs automatically with all sliders on the StageVox web page, and also works standalone on `youtube.com`.
   - See [`chrome-extension/README.md`](chrome-extension/README.md) for `chrome://extensions` Load Unpacked instructions.

3. **Zero-Install Web Mode**
   - Works out of the box in Chrome/Edge with no installation (2-tab audio capture or local MP3/MP4 files).

## Core Features

- **YouTube Search & Temporary Karaoke Queue:** Search YouTube directly or paste any YouTube URL, toggle Karaoke/Instrumental mode, queue songs, play next (ลัดคิว), drag-and-drop reorder, skip, replay, clear session queue, and save favorites with preferred key and vocal guide level.
- **QR Code Mobile Remote & Wireless Microphone:** Scan the room QR code on mobile to add/reorder/skip songs in real time (Firestore) and stream your phone's microphone to the host PC speakers over WebRTC with calibrated mic leveling and Echo/Hall Reverb.

## Local Web App Development

```bash
npm install
npm run build
npm start
```

Open `http://localhost:8080`.
