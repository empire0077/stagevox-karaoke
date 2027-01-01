import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ytSearch from 'yt-search';
import { createAiGateway } from './server/ai-gateway.js';
import { createTokenVerifier } from './server/auth.js';
import { rateLimit } from './server/rate-limit.js';
import { securityHeaders } from './server/security-headers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');

const distDir = path.join(__dirname, 'dist');

// Kept on disk so links to songs that are playing survive a restart
function loadSigningSecret() {
  const file = path.join(__dirname, 'data', 'signing-secret');
  try {
    return readFileSync(file, 'utf8');
  } catch {
    const secret = randomBytes(32).toString('hex');
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, secret, { mode: 0o600 });
    } catch (err) {
      console.warn('Could not save signing secret:', err.message);
    }
    return secret;
  }
}

const firebaseConfig = JSON.parse(
  readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);

app.use(securityHeaders({ authDomain: firebaseConfig.authDomain }));
app.use(express.json({ limit: '1mb' }));

app.use(
  '/api/ai',
  createAiGateway({
    helperBase: process.env.STAGEVOX_HELPER_URL || 'http://127.0.0.1:8765',
    verifyToken: createTokenVerifier({ projectId: firebaseConfig.projectId }),
    secret: loadSigningSecret(),
  })
);

app.use(
  '/api/youtube',
  rateLimit({ limit: 30, windowMs: 60_000, message: 'ค้นหาบ่อยเกินไป กรุณารอสักครู่' })
);

// Simple in-memory LRU cache for YouTube search results (5-minute TTL)
const searchCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

function getCached(key) {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (searchCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey) searchCache.delete(oldestKey);
  }
  searchCache.set(key, { ts: Date.now(), data });
}

function extractYouTubeVideoId(input) {
  if (!input) return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      if (
        (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') &&
        parts[1] &&
        /^[a-zA-Z0-9_-]{11}$/.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchVideoMeta(videoId) {
  try {
    const res = await ytSearch({ videoId });
    if (res && res.videoId) {
      return {
        videoId: res.videoId,
        title: String(res.title || 'YouTube Video').slice(0, 200),
        artist: String(res.author?.name || 'YouTube').slice(0, 120),
        duration: String(res.timestamp || '--:--').slice(0, 20),
        seconds: Number(res.seconds || 0),
        thumbnail:
          res.thumbnail || `https://i.ytimg.com/vi/${res.videoId}/hqdefault.jpg`,
        views: Number(res.views || 0),
      };
    }
  } catch {
    // Fallback to YouTube oEmbed
  }

  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${videoId}`
  )}&format=json`;
  const resp = await fetch(oembedUrl, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) {
    throw new Error('Video not found or unavailable');
  }
  const data = await resp.json();
  return {
    videoId,
    title: String(data.title || 'YouTube Video').slice(0, 200),
    artist: String(data.author_name || 'YouTube').slice(0, 120),
    duration: '--:--',
    seconds: 0,
    thumbnail:
      data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    views: 0,
  };
}

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'stagevox-karaoke',
    publicUrl: process.env.STAGEVOX_PUBLIC_URL || null,
  });
});

app.get('/api/youtube/meta', async (req, res) => {
  const videoId = extractYouTubeVideoId(String(req.query.id || ''));
  if (!videoId) {
    return res.status(400).json({ error: 'Invalid YouTube video ID or URL' });
  }
  try {
    const cacheKey = `meta:${videoId}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);
    const meta = await fetchVideoMeta(videoId);
    setCached(cacheKey, meta);
    return res.json(meta);
  } catch (err) {
    return res.status(404).json({
      error: err instanceof Error ? err.message : 'Unable to fetch video metadata',
    });
  }
});

app.get('/api/youtube/search', async (req, res) => {
  const rawQuery = String(req.query.q || '').trim();
  const mode = req.query.mode === 'karaoke' ? 'karaoke' : 'all';

  if (!rawQuery) {
    return res.status(400).json({ error: 'กรุณาพิมพ์ชื่อเพลง ศิลปิน หรือวางลิงก์ YouTube' });
  }
  if (rawQuery.length > 150) {
    return res.status(400).json({ error: 'คำค้นหายาวเกินไป' });
  }

  // Direct URL or 11-char video ID detection
  const directId = extractYouTubeVideoId(rawQuery);
  if (directId) {
    try {
      const meta = await fetchVideoMeta(directId);
      return res.json({ query: rawQuery, mode, items: [meta] });
    } catch (err) {
      return res.status(404).json({
        error: err instanceof Error ? err.message : 'ไม่พบวิดีโอ YouTube นี้',
      });
    }
  }

  const effectiveQuery =
    mode === 'karaoke' && !/karaoke|คาราโอเกะ|instrumental/i.test(rawQuery)
      ? `${rawQuery} karaoke`
      : rawQuery;

  const cacheKey = `search:${mode}:${effectiveQuery.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return res.json({ query: rawQuery, mode, items: cached });
  }

  try {
    const result = await ytSearch(effectiveQuery);
    const videos = (result?.videos || [])
      .filter((v) => v && v.videoId && (!v.seconds || v.seconds <= 1800))
      .slice(0, 15)
      .map((v) => ({
        videoId: String(v.videoId),
        title: String(v.title || 'Untitled').slice(0, 200),
        artist: String(v.author?.name || 'YouTube').slice(0, 120),
        duration: String(v.timestamp || '--:--').slice(0, 20),
        seconds: Number(v.seconds || 0),
        thumbnail:
          v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        views: Number(v.views || 0),
      }));

    setCached(cacheKey, videos);
    return res.json({ query: rawQuery, mode, items: videos });
  } catch (err) {
    console.error('YouTube search error:', err);
    return res.status(502).json({
      error: 'ไม่สามารถค้นหาเพลงจาก YouTube ได้ชั่วคราว กรุณาลองใหม่หรือวางลิงก์ YouTube โดยตรง',
    });
  }
});

// Serve static production assets from Vite build
app.use(express.static(distDir, { extensions: ['html'] }));

// SPA fallback for main console and remote routes
app.get(['/', '/remote', '/stage'], (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'));
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(port, host, () => {
  console.log(`StageVox Karaoke listening at http://localhost:${port}`);
});
