/**
 * The separated audio is the clock and the muted YouTube video follows it.
 * YouTube only plays at a few fixed speeds and reports its position about four
 * times a second, so the video is steered by switching between those speeds.
 */

const MAX_EXTRAPOLATION_S = 0.5;
const START_CORRECTING_S = 0.15;
const STOP_CORRECTING_S = 0.04;

export class VideoClock {
  #reported = null;
  #since = 0;

  estimate(reported, nowMs, rate) {
    if (reported !== this.#reported) {
      this.#reported = reported;
      this.#since = nowMs;
      return reported;
    }
    return reported + Math.min(MAX_EXTRAPOLATION_S, ((nowMs - this.#since) / 1000) * rate);
  }
}

/** drift = video position - audio position, in seconds. */
export function chooseVideoRate({ tempo, drift, available, correcting }) {
  const rates = [...available].sort((a, b) => a - b);
  const slower = rates.filter((r) => r < tempo - 0.001).at(-1);
  const faster = rates.find((r) => r > tempo + 0.001);
  const exact = rates.find((r) => Math.abs(r - tempo) <= 0.001);

  if (exact !== undefined) {
    const still = Math.abs(drift) > (correcting ? STOP_CORRECTING_S : START_CORRECTING_S);
    if (!still) return { rate: exact, correcting: false };
  }
  const rate = (drift > 0 ? slower : faster) ?? exact ?? slower ?? faster ?? 1;
  return { rate, correcting: true };
}
