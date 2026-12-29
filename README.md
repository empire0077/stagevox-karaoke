# StageVox Karaoke

Zero-install YouTube Karaoke web application with real-time vocal removal, pitch shifting, 3-band EQ, loudness normalization, QR code mobile queue syncing, wireless phone microphones, **Manifest V3 Chrome Extension** (single-page quick mode), and **Local AI Helper (Meta Demucs)** for studio-grade 99% vocal separation.

🔗 **Live App:** https://karaoke.nawapat.tech

## How it works

Hosts open the site in any browser and sign in with Google; they are registered automatically and get a room code and QR. Guests scan the QR (or type the code), enter a nickname, and can queue songs and use their phone as a microphone. **Nothing is installed on hosts' or guests' devices.**

A Mac mini runs the web server and the AI vocal separation (`yt-dlp` + Demucs `htdemucs`) and is published through Cloudflare Tunnel. Setup: [`deploy/mac/README.md`](deploy/mac/README.md).

Fallbacks when the server has no AI: [`local-ai-helper/`](local-ai-helper/README.md) on the host's own computer, the [`chrome-extension/`](chrome-extension/README.md), or browser tab capture.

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


## Tests

```bash
npm test
python3 -m pytest local-ai-helper/tests
```

`npm run test:e2e` drives a host and phones in Chromium. It needs Playwright, the Firebase Auth (9099) and Firestore (8085) emulators for project `asymmetric-density-r5zxv`, and `python test/e2e/fake_helper.py` running.
