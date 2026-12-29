// Host and phone in real browsers against the Firebase emulators.
// See README "Tests". Needs auth on :9099, firestore on :8085, fake_helper.py on :8765.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createAiGateway } from '../../server/ai-gateway.js';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = process.env.SHOTS;

const app = express().use(express.json());
app.use('/api/ai', createAiGateway({
  helperBase: 'http://127.0.0.1:8765',
  secret: 'e2e',
  // Emulator tokens are unsigned; signature checks are covered by gateway.test.js
  verifyToken: async (t) => {
    const p = JSON.parse(Buffer.from(t.split('.')[1], 'base64url'));
    return { uid: p.sub, isGuest: p.firebase.sign_in_provider === 'anonymous' };
  },
}));
app.get('/api/youtube/search', (req, res) =>
  res.json({ items: [{ videoId: req.query.q, title: `เพลง ${req.query.q}`, artist: 'ศิลปิน', duration: '0:40', thumbnail: '' }] }));
app.use(express.static(path.join(root, 'dist-e2e')));
const server = app.listen(8099, '127.0.0.1');
const base = 'http://127.0.0.1:8099/';

// Behaves like the YouTube player: fixed speeds, position reported every 250 ms
const fakeYouTube = `
window.YT = { Player: class {
  constructor(id, o) { this.o = o; this.s = 5; this.t = 0; this.r = 1; this.m = false; window.yt = this;
    this.shown = 0;
    setInterval(() => { if (this.s === 1) { this.t += (performance.now() - this.at) / 1000 * this.r; this.at = performance.now(); } }, 10);
    setInterval(() => { this.shown = this.t; }, 250);
    setTimeout(() => o.events.onReady(), 50); }
  st(s) { this.s = s; this.at = performance.now(); setTimeout(() => this.o.events.onStateChange({ data: s }), 0); }
  cueVideoById(v) { this.v = v; this.t = this.shown = 0; this.st(5); }
  loadVideoById(v) { this.v = v; this.t = this.shown = 0; this.st(1); }
  playVideo() { this.st(1); } pauseVideo() { this.st(2); }
  seekTo(t) { this.t = this.shown = t; } end() { this.st(0); }
  mute() { this.m = true; } unMute() { this.m = false; }
  getCurrentTime() { return this.shown; } getPlayerState() { return this.s; }
  getPlaybackRate() { return this.r; }
  setPlaybackRate(r) { if (![0.25,0.5,0.75,1,1.25,1.5,2].includes(r)) throw new Error('bad rate ' + r); this.r = r; }
  getAvailablePlaybackRates() { return [0.25,0.5,0.75,1,1.25,1.5,2]; }
} };
window.onYouTubeIframeAPIReady();`;

const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});
async function open(url, opts = {}, account) {
  const ctx = await browser.newContext({ permissions: ['microphone'], ...opts });
  await ctx.route('**/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: fakeYouTube }));
  await ctx.route(/fonts\.g/, (r) => r.abort());
  if (account) await ctx.addInitScript((a) => { window.e2eGoogleAccount = JSON.stringify(a); }, account);
  await ctx.addInitScript(() => {
    const create = document.createElement.bind(document);
    window.audios = [];
    document.createElement = (t, ...a) => { const e = create(t, ...a); if (t === 'audio') window.audios.push(e); return e; };
  });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.setDefaultTimeout(12_000);
  await page.goto(url);
  return page;
}
const add = async (page, videoId, remote) => {
  const p = remote ? 'remote-search' : 'search';
  await page.fill(`#${p}-input`, videoId);
  await page.press(`#${p}-input`, 'Enter');
  await page.click(`#${p === 'search' ? 'search-results-list' : 'remote-search-list'} [data-act="add"]`);
};
const step = async (name, fn) => {
  try { await fn(); console.log('ok  ', name); } catch (e) { console.log('FAIL', name, '\n', e.message); process.exitCode = 1; }
};
const playing = (page, id) => page.waitForFunction((v) => window.yt.v === v && window.yt.s === 1 && window.audios[0] && !window.audios[0].paused, id);
const shot = (page, name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });

const suffix = Date.now().toString(36).slice(-6);
const id = (n) => `${n}${suffix}xxxxxxxxxxx`.slice(0, 11);
const host = await open(base, { viewport: { width: 1440, height: 900 } }, { sub: `h${suffix}`, email: `h${suffix}@example.com`, email_verified: true, name: 'สมชาย ใจดี' });
const phone = await open('about:blank', devices['iPhone 13']);
let code;

await step('signed-out page offers both ways in', async () => {
  await host.waitForSelector('#btn-welcome-host');
  await shot(host, '1-welcome');
});
await step('signing in announces membership and shows room code + QR', async () => {
  await host.click('#btn-welcome-host');
  await host.getByText('สมัครสมาชิกให้เรียบร้อยแล้ว').waitFor();
  await host.waitForSelector('#room-card-qr[src^="data:image"]');
  code = await host.textContent('#room-card-code');
  assert.match(code, /^[A-Z0-9]{6}$/);
  assert.equal(new URL(host.url()).searchParams.get('room'), code);
  await shot(host, '2-room');
});
await step('reload keeps the same room', async () => {
  await host.reload();
  await host.waitForSelector('#room-card-qr[src^="data:image"]');
  assert.equal(await host.textContent('#room-card-code'), code);
  await host.click('#val-vocal');
});
await step('QR link asks only for a nickname', async () => {
  await phone.goto(`${base}?room=${code}&mode=remote`);
  assert.equal(await phone.inputValue('#guest-join-code'), code);
  await shot(phone, '3-join');
  await phone.fill('#guest-join-name', 'น้องแนน');
  await phone.click('#guest-join-form button');
  await phone.waitForSelector('#remote-search-input');
});
await step('guest song shows on the host, waits for AI, then plays separated', async () => {
  await add(phone, id('a'), true);
  await host.locator('#now-playing-sub', { hasText: 'น้องแนน' }).waitFor();
  await host.waitForSelector('#btn-play-original');
  assert.equal(await host.evaluate(() => window.yt.s), 5, 'video must wait');
  await shot(host, '4-separating');
  await playing(host, id('a'));
  assert.equal(await host.evaluate(() => window.yt.m), true);
  assert.equal(await host.inputValue('#slider-vocal'), '0');
  await shot(host, '5-singing');
  await shot(phone, '6-remote');
});
for (const tempo of ['0.85', '1']) {
  await step(`video stays in step without audio seeks at ${tempo}x`, async () => {
    await host.click(`[data-tempo="${tempo}"]`);
    await host.waitForTimeout(2500);
    const r = await host.evaluate(async () => {
      let seeks = 0, worst = 0;
      const a = window.audios[0];
      a.addEventListener('seeking', () => seeks++);
      for (let i = 0; i < 40; i++) {
        await new Promise((ok) => setTimeout(ok, 100));
        worst = Math.max(worst, Math.abs(window.yt.t - a.currentTime));
      }
      return { seeks, worst, rate: a.playbackRate };
    });
    console.log('     ', r);
    assert.equal(r.seeks, 0);
    assert.equal(r.rate, Number(tempo));
    assert.ok(r.worst < 0.35);
  });
}
await step('pause and dragging the seek bar are followed', async () => {
  await host.click('#btn-play-pause');
  await host.waitForFunction(() => window.audios[0].paused);
  await host.click('#btn-play-pause');
  await host.waitForFunction(() => !window.audios[0].paused);
  await host.evaluate(() => window.yt.seekTo(25));
  await host.waitForFunction(() => window.audios[0].currentTime > 25);
});
await step('guest microphone reaches the host and is named', async () => {
  await phone.click('[data-remote-tab="mic"]');
  await phone.click('#btn-mobile-mic-toggle');
  await phone.waitForTimeout(1500);
  await shot(phone, '7-mic');
  await phone.locator('#mobile-mic-status', { hasText: 'เชื่อมต่อลำโพง' }).waitFor();
  await host.waitForFunction(() => document.getElementById('connected-mics-list').textContent.includes('น้องแนน'));
  await host.waitForFunction(() => parseFloat(document.getElementById('host-mic-vu').style.width) > 2);
});
await step('idle stage starts the next guest song by itself', async () => {
  await host.evaluate(() => window.yt.end());
  await phone.getByText('ยังไม่มีเพลงกำลังเล่น').waitFor();
  await phone.click('[data-remote-tab="queue"]');
  await add(phone, id('b'), true);
  await playing(host, id('b'));
});
await step('skipping while AI works: only the newer song plays', async () => {
  await add(phone, id('c'), true);
  await phone.waitForFunction(() => document.getElementById('remote-queue-count').textContent === '1');
  await host.click('#btn-skip');
  await host.waitForSelector('#btn-play-original');
  await add(phone, id('d'), true);
  await host.waitForFunction(() => document.getElementById('queue-count').textContent === '1');
  await phone.click('#remote-btn-skip');
  await playing(host, id('d'));
  assert.ok((await host.evaluate(() => window.audios[0].src)).includes(id('d')));
});
await step('singing with the original does not wait', async () => {
  await add(host, id('e'));
  await host.waitForFunction(() => document.getElementById('queue-count').textContent === '1');
  await host.click('#btn-skip');
  await host.click('#btn-play-original');
  await host.waitForFunction(() => window.yt.s === 1 && !window.yt.m);
  await playing(host, id('e'));
});
await step('AI failure falls back to the original', async () => {
  await add(host, id('bad'));
  await host.waitForFunction(() => document.getElementById('queue-count').textContent === '1');
  await host.click('#btn-skip');
  await host.getByText('เล่นต้นฉบับแทน').waitFor();
  await host.waitForFunction((v) => window.yt.v === v && window.yt.s === 1 && !window.yt.m, id('bad'));
});
await step('unknown room code returns to the form', async () => {
  const p = await open(`${base}?room=ZZZZZ9&mode=remote`, devices['iPhone 13']);
  await p.fill('#guest-join-name', 'x');
  await p.click('#guest-join-form button');
  await p.getByText('ไม่พบห้องรหัส').waitFor();
  await p.waitForSelector('#guest-join-form');
  assert.deepEqual(p.errors, []);
});
await step('joining by typed code from the front page', async () => {
  const p = await open(base, devices['iPhone 13']);
  await p.click('#btn-welcome-join');
  await p.fill('#join-room-input', code.toLowerCase());
  await p.fill('#join-room-name', 'บี');
  await p.click('#join-room-form [type="submit"]');
  await p.waitForSelector('#remote-search-input');
  assert.equal(await p.isVisible('#btn-toggle-view'), false);
});
await step("another member opening someone's room link joins as a singer", async () => {
  const p = await open(`${base}?room=${code}`, {}, { sub: `m${suffix}`, email: `m${suffix}@example.com`, email_verified: true, name: 'มานี' });
  await p.click('#btn-auth');
  await p.waitForSelector('#remote-search-input');
});
await step('signing out closes the room on this screen', async () => {
  await host.click('#btn-auth');
  await host.waitForSelector('#btn-welcome-host');
  assert.equal(new URL(host.url()).searchParams.get('room'), null);
});
await step('no uncaught errors', async () => assert.deepEqual([host.errors, phone.errors], [[], []]));

await browser.close();
server.close();
