/**
 * Fixed-window limit per visitor. The server only listens on loopback behind
 * cloudflared, so cf-connecting-ip is set by Cloudflare and can be trusted.
 */
export function rateLimit({ limit, windowMs, message, now = Date.now }) {
  const hits = new Map();
  return (req, res, next) => {
    const t = now();
    if (hits.size > 5000) {
      for (const [ip, h] of hits) if (t - h.start >= windowMs) hits.delete(ip);
    }
    const ip = req.get('cf-connecting-ip') || req.socket.remoteAddress;
    let hit = hits.get(ip);
    if (!hit || t - hit.start >= windowMs) {
      hit = { start: t, count: 0 };
      hits.set(ip, hit);
    }
    hit.count += 1;
    if (hit.count > limit) return res.status(429).json({ error: message });
    return next();
  };
}
