import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VideoClock, chooseVideoRate } from '../src/video-sync.js';

const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5];

test('clock fills in between YouTube updates and restarts on a new value', () => {
  const c = new VideoClock();
  assert.equal(c.estimate(10, 0, 1), 10);
  assert.equal(c.estimate(10, 200, 1), 10.2);
  assert.equal(c.estimate(10.25, 250, 1), 10.25);
  assert.equal(c.estimate(10.25, 5000, 1), 10.75); // stalled video: never run far ahead
});

test('normal tempo is left alone until drift is noticeable, then corrected fully', () => {
  const pick = (drift, correcting) => chooseVideoRate({ tempo: 1, drift, available: RATES, correcting });
  assert.deepEqual(pick(0.1, false), { rate: 1, correcting: false });
  assert.deepEqual(pick(0.2, false), { rate: 0.75, correcting: true });
  assert.deepEqual(pick(-0.2, false), { rate: 1.25, correcting: true });
  assert.deepEqual(pick(0.08, true), { rate: 0.75, correcting: true });
  assert.deepEqual(pick(0.02, true), { rate: 1, correcting: false });
});

for (const tempo of [0.75, 0.85, 0.95, 1, 1.15, 1.25]) {
  test(`video stays with audio at ${tempo}x`, () => {
    let audio = 0;
    let video = 0.4; // starts out of step
    let correcting = false;
    let worst = 0;
    for (let i = 0; i < 600; i++) {
      const r = chooseVideoRate({ tempo, drift: video - audio, available: RATES, correcting });
      correcting = r.correcting;
      assert.ok(RATES.includes(r.rate));
      audio += tempo * 0.25;
      video += r.rate * 0.25;
      if (i > 60) worst = Math.max(worst, Math.abs(video - audio));
    }
    assert.ok(worst < 0.2, `worst drift ${worst}`);
  });
}
