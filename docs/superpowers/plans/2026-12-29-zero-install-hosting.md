# Zero-install hosting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Any browser gets AI vocal removal from the Mac mini with nothing installed.
**Architecture:** Express authenticates and proxies to the loopback Python helper; Firestore keeps rooms/queue/mic signalling; cloudflared publishes the domain.
**Tech Stack:** Node 22, Express, jose, FastAPI, demucs-infer, Firebase, launchd, cloudflared.
**Spec:** ../specs/2026-12-29-zero-install-hosting-design.md

## Global Constraints
3 waiting songs/account; 40 new songs/hour/account; 100 waiting overall; 15 min/song; 20 GB cache; 30 searches/min/IP; stem links live 6 h; services bind 127.0.0.1.

## Review Focus
- AI fails or is offline: the original plays.
- Host skips while a song is separating: the late result must not take over.
- Queue empties, then a guest adds a song: it starts by itself.
- Tempo YouTube cannot play exactly (0.85x): no audio stutter.
- Room link that is dead or owned by someone else.

### Task 1: Helper queue, quotas, cache cap
Files: `local-ai-helper/job_queue.py`, `local-ai-helper/server.py`, `local-ai-helper/tests/test_job_queue.py`
- [ ] Tests, then `JobQueue.submit(video_id, requester, priority)`, `.pop()`, `.position(video_id)`, `QuotaExceeded`, `prune_cache(dir, max_bytes, keep)`

### Task 2: Authenticated gateway
Files: `server/auth.js`, `server/ai-gateway.js`, `server/rate-limit.js`, `server.js`, `test/gateway.test.js`
- [ ] Tests, then `createTokenVerifier({projectId, keys})`, `createAiGateway({helperBase, verifyToken, secret})`, `rateLimit({limit, windowMs})`

### Task 3: Playback sync and waiting for AI
Files: `src/video-sync.js`, `src/audio-engine.js`, `src/companions.js`, `src/main.js`, `test/video-sync.test.js`
- [ ] Tests, then `VideoClock.estimate(reported, nowMs, rate)`, `chooseVideoRate({tempo, drift, available, correcting})`

### Task 4: Membership, automatic room + QR, nickname guests
Files: `src/firebase.js`, `src/main.js`, `index.html`, `src/styles.css`, `firestore.rules`, `firebase.json`
- [ ] Verified end to end in Chromium against the Firebase emulators

### Task 5: Mac mini installer and docs
Files: `deploy/mac/install.sh`, `deploy/mac/uninstall.sh`, `deploy/mac/README.md`, `README.md`
