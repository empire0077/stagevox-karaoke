import { createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';

const VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;
const STEMS = ['no_vocals.mp3', 'vocals.mp3'];
const LINK_TTL_MS = 6 * 60 * 60 * 1000;
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

/**
 * Lets signed-in hosts use the vocal-separation helper that runs on this
 * machine. <audio> cannot send an Authorization header, so finished songs are
 * handed out as signed links that expire.
 */
export function createAiGateway({ helperBase, verifyToken, secret, now = Date.now }) {
  const router = express.Router();

  const sign = (videoId, stem, exp) =>
    createHmac('sha256', secret).update(`${videoId}/${stem}/${exp}`).digest('base64url');

  const link = (videoId, stem) => {
    const exp = now() + LINK_TTL_MS;
    return `/api/ai/stems/${videoId}/${stem}?exp=${exp}&sig=${sign(videoId, stem, exp)}`;
  };

  const requireHost = async (req, res, next) => {
    const token = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1];
    if (!token) return res.status(401).json({ error: 'กรุณาลงชื่อเข้าใช้ก่อน' });
    try {
      const user = await verifyToken(token);
      if (user.isGuest) {
        return res.status(403).json({ error: 'เฉพาะเจ้าของห้องที่ลงชื่อเข้าใช้ด้วย Google' });
      }
      req.uid = user.uid;
      return next();
    } catch {
      return res.status(401).json({ error: 'การลงชื่อเข้าใช้หมดอายุ กรุณาเข้าใหม่' });
    }
  };

  const relay = async (res, path, init) => {
    let upstream;
    let body;
    try {
      upstream = await fetch(helperBase + path, { ...init, signal: AbortSignal.timeout(10_000) });
      body = await upstream.json();
    } catch {
      return res.status(503).json({ error: 'ระบบตัดเสียงร้องไม่พร้อมใช้งานชั่วคราว' });
    }
    if (!upstream.ok) {
      return res.status(upstream.status).json({ error: String(body.detail || 'ตัดเสียงไม่สำเร็จ') });
    }
    if (body.status === 'ready') {
      body.instUrl = link(body.videoId, STEMS[0]);
      body.vocalUrl = link(body.videoId, STEMS[1]);
    }
    return res.set('Cache-Control', 'no-store').json(body);
  };

  router.get('/health', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const upstream = await fetch(`${helperBase}/health`, { signal: AbortSignal.timeout(1500) });
      const data = await upstream.json();
      res.json({ available: data.status === 'ok', model: data.model, device: data.device });
    } catch {
      res.json({ available: false });
    }
  });

  router.post('/separate', requireHost, (req, res) => {
    const videoId = String(req.body?.videoId || '');
    if (!VIDEO_ID.test(videoId)) return res.status(400).json({ error: 'รหัสวิดีโอไม่ถูกต้อง' });
    return relay(res, '/api/separate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId,
        priority: req.body.priority === true,
        requester: req.uid,
      }),
    });
  });

  router.get('/status/:videoId', requireHost, (req, res) => {
    if (!VIDEO_ID.test(req.params.videoId)) {
      return res.status(400).json({ error: 'รหัสวิดีโอไม่ถูกต้อง' });
    }
    return relay(res, `/api/status/${req.params.videoId}`);
  });

  router.get('/stems/:videoId/:stem', async (req, res) => {
    const { videoId, stem } = req.params;
    const exp = Number(req.query.exp);
    const given = Buffer.from(String(req.query.sig || ''));
    const expected = Buffer.from(sign(videoId, stem, exp));
    if (
      !VIDEO_ID.test(videoId) ||
      !STEMS.includes(stem) ||
      !(exp > now()) ||
      given.length !== expected.length ||
      !timingSafeEqual(given, expected)
    ) {
      return res.status(403).json({ error: 'ลิงก์หมดอายุ' });
    }

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const upstream = await fetch(`${helperBase}/api/stems/${videoId}/${stem}`, {
        headers: req.get('range') ? { Range: req.get('range') } : {},
        signal: abort.signal,
      });
      res.status(upstream.status);
      for (const h of PASS_HEADERS) {
        const v = upstream.headers.get(h);
        if (v) res.set(h, v);
      }
      // Keep songs out of shared caches: only the signed link may read them.
      res.set('Cache-Control', 'private, max-age=21600');
      await pipeline(Readable.fromWeb(upstream.body), res);
    } catch {
      if (!res.headersSent) res.status(503).end();
      else res.destroy();
    }
  });

  return router;
}
