import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { createAiGateway } from '../server/ai-gateway.js';
import { createTokenVerifier } from '../server/auth.js';
import { rateLimit } from '../server/rate-limit.js';

const ID = 'dQw4w9WgXcQ';
const listen = (app) =>
  new Promise((ok) => {
    const s = app.listen(0, '127.0.0.1', () => ok({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });

const song = path.join(mkdtempSync(path.join(tmpdir(), 'sv-')), 'song.mp3');
writeFileSync(song, '0123456789');

let helper, web, privateKey, clock, received;

const token = (claims = {}, { aud = 'proj', key = privateKey, exp = '1h' } = {}) =>
  new SignJWT({ firebase: { sign_in_provider: 'google.com' }, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k' })
    .setIssuer('https://securetoken.google.com/proj')
    .setAudience(aud)
    .setSubject('uid1')
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);

before(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k', alg: 'RS256' };

  const h = express().use(express.json());
  h.get('/health', (_q, r) => r.json({ status: 'ok', device: 'cpu', model: 'm' }));
  h.post('/api/separate', (q, r) => {
    received = q.body;
    if (q.body.videoId === 'quotaquota1') return r.status(429).json({ detail: 'ครบแล้ว' });
    return r.json({ videoId: q.body.videoId, status: 'ready' });
  });
  h.get('/api/status/:id', (q, r) => r.json({ videoId: q.params.id, status: 'queued' }));
  h.get('/api/stems/:id/:stem', (_q, r) => r.sendFile(song));
  helper = await listen(h);

  clock = Date.now();
  const w = express().use(express.json());
  w.use('/api/ai', createAiGateway({
    helperBase: helper.url,
    secret: 's',
    now: () => clock,
    verifyToken: createTokenVerifier({ projectId: 'proj', keys: createLocalJWKSet({ keys: [jwk] }) }),
  }));
  w.get('/limited', rateLimit({ limit: 2, windowMs: 1000, message: 'x', now: () => clock }), (_q, r) => r.send('ok'));
  web = await listen(w);
});
after(() => { helper.s.close(); web.s.close(); });

const separate = async (tok, body) =>
  fetch(`${web.url}/api/ai/separate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tok && { Authorization: `Bearer ${tok}` }) },
    body: JSON.stringify(body),
  });

test('rejects missing, foreign, forged and expired tokens', async () => {
  const other = (await generateKeyPair('RS256')).privateKey;
  for (const t of [
    null,
    'junk',
    await token({}, { aud: 'else' }),
    await token({}, { key: other }),
    await token({}, { exp: '-1h' }),
  ]) {
    assert.equal((await separate(t, { videoId: ID })).status, 401);
  }
});

test('guests cannot start separation', async () => {
  const t = await token({ firebase: { sign_in_provider: 'anonymous' } });
  assert.equal((await separate(t, { videoId: ID })).status, 403);
});

test('requester comes from the token, never from the browser', async () => {
  await separate(await token(), { videoId: ID, priority: true, requester: 'someone-else' });
  assert.deepEqual(received, { videoId: ID, priority: true, requester: 'uid1' });
});

test('passes the quota message through', async () => {
  const r = await separate(await token(), { videoId: 'quotaquota1' });
  assert.equal(r.status, 429);
  assert.equal((await r.json()).error, 'ครบแล้ว');
});

test('rejects malformed video ids', async () => {
  assert.equal((await separate(await token(), { videoId: '../../etc' })).status, 400);
});

test('signed link supports seeking, and fails when altered or expired', async () => {
  const { instUrl } = await (await separate(await token(), { videoId: ID })).json();
  const part = await fetch(web.url + instUrl, { headers: { Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '234');
  assert.match(part.headers.get('cache-control'), /private/);

  assert.equal((await fetch(web.url + instUrl.replace('no_vocals', 'vocals'))).status, 403);
  assert.equal((await fetch(`${web.url}/api/ai/stems/${ID}/vocals.mp3`)).status, 403);
  clock += 6 * 3600_000 + 1;
  assert.equal((await fetch(web.url + instUrl)).status, 403);
});

test('reports unavailable when the helper is down', async () => {
  const w = await listen(express().use('/api/ai', createAiGateway({ helperBase: 'http://127.0.0.1:1', secret: 's', verifyToken: async () => ({ uid: 'u' }) })));
  assert.deepEqual(await (await fetch(`${w.url}/api/ai/health`)).json(), { available: false });
  const r = await fetch(`${w.url}/api/ai/status/${ID}`, { headers: { Authorization: 'Bearer x' } });
  assert.equal(r.status, 503);
  w.s.close();
});

test('search limit is per visitor and resets', async () => {
  const hit = (ip) => fetch(`${web.url}/limited`, { headers: { 'cf-connecting-ip': ip } }).then((r) => r.status);
  assert.deepEqual([await hit('a'), await hit('a'), await hit('a'), await hit('b')], [200, 200, 429, 200]);
  clock += 1001;
  assert.equal(await hit('a'), 200);
});
