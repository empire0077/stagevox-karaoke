# StageVox Karaoke

Zero-install YouTube Karaoke web application with real-time browser vocal removal, pitch shifting, 3-band EQ, loudness normalization, real-time QR code queue syncing, and low-latency wireless phone microphones.

## Features

- **YouTube Search & Temporary Karaoke Queue:** Search YouTube directly or paste any YouTube URL, toggle Karaoke/Instrumental mode, queue songs, play next (ลัดคิว), drag-and-drop reorder, skip, replay, clear session queue, and save favorites with preferred key and vocal guide level.
- **Real-Time Browser Audio Studio (Web Audio API + AudioWorklets):**
  - **1024-pt STFT Spectral Vocal Remover** (`public/vocal-remover-worklet.js`): Sub-bass preservation + center-channel cancellation + Wiener stereo-coherence mask to suppress stereo vocal reverb and bleed, with Vocal Volume slider (`0%–100%`) and 3 modes (`Standard`, `Deep`, `Ultra`).
  - **Real-Time Pitch / Key Shifter** (`public/pitch-worklet.js`): `-6` to `+6` semitones via dual-tap Hann-windowed granular delay AudioWorklet.
  - **Tempo Control:** `0.75x` to `1.25x` playback rate.
  - **3-Band Equalizer & Loudness Normalizer:** Bass (100Hz), Mid (1.2kHz), Treble (6.5kHz) with presets plus automatic studio compression.
  - **Companion TV Stage (`player.html`):** Syncs via `BroadcastChannel` for dual-screen TV output and Chrome/Edge Tab Audio Capture (`suppressLocalAudioPlayback: true`).
  - **Local File Mode:** Drag or select local MP3/MP4/WAV files directly into the DSP console.
- **QR Code Mobile Remote & Wireless Microphone:**
  - Scan the room QR code on mobile to join the room queue in real time (synced via Firestore).
  - Use a phone as a wireless microphone streamed directly to the host PC speakers via WebRTC (`src/webrtc-mic.js`) with calibrated studio mic pad, compressor, and Echo/Hall Reverb.

## Stack

- **Backend:** Node.js + Express (`server.js`) with YouTube search & oEmbed metadata endpoints
- **Frontend:** Vanilla JS + CSS bundled with Vite (`index.html`, `player.html`, `src/`)
- **Realtime Sync & Auth:** Firebase Auth (Google Sign-In) + Cloud Firestore (`firestore.rules`, `firebase-blueprint.json`)
- **Hosting:** Google Cloud Run (`asia-east1`)

## Local Development

```bash
npm install
npm run build
npm start
```

Open `http://localhost:8080`.
