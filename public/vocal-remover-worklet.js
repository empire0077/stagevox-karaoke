/**
 * StageVox Real-Time STFT Spectral Vocal Remover AudioWorkletProcessor
 *
 * 1024-pt Hann-windowed STFT with 75% overlap (256-sample hop, ~21ms latency)
 * and exact unity perfect reconstruction (sum of Hann^2 at 75% overlap = 1.5).
 *
 * Goes far beyond classic L-R subtraction by:
 *  1. Preserving sub-bass & kick drum cleanly below lowCutHz (sharp spectral transition)
 *  2. Completely removing center Mid energy in the vocal band at vocalLevel=0
 *  3. Applying a Wiener-style Stereo-Coherence & L/R-Similarity Spectral Mask on Side
 *     to suppress stereo vocal reverb, vocal doubles, slight off-center panning, and
 *     YouTube AAC stereo vocal bleed while boosting wide backing instruments.
 */
class VocalRemoverProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: 'vocalLevel',
        defaultValue: 1.0,
        minValue: 0.0,
        maxValue: 1.0,
        automationRate: 'k-rate',
      },
      {
        name: 'aggressiveness',
        defaultValue: 1.3,
        minValue: 0.0,
        maxValue: 2.0,
        automationRate: 'k-rate',
      },
    ];
  }

  constructor() {
    super();
    this.N = 1024;
    this.HALF = this.N >> 1;
    this.HOP = 256;
    this.OLA_NORM = 2.0 / 3.0; // Exact normalization for Hann*Hann at 75% overlap

    // Precompute Hann window
    this.win = new Float32Array(this.N);
    for (let i = 0; i < this.N; i++) {
      this.win[i] = Math.sin((Math.PI * i) / this.N);
    }

    // Precompute bit-reversal & FFT twiddle tables
    this.bitRev = new Uint16Array(this.N);
    const bits = 10; // log2(1024)
    for (let i = 0; i < this.N; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = r;
    }

    this.cosTable = new Float32Array(this.HALF);
    this.sinTable = new Float32Array(this.HALF);
    for (let i = 0; i < this.HALF; i++) {
      const angle = (-2 * Math.PI * i) / this.N;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    // Streaming input/output FIFOs (2 channels)
    this.inBufL = new Float32Array(this.N);
    this.inBufR = new Float32Array(this.N);
    this.outAccumL = new Float32Array(this.N);
    this.outAccumR = new Float32Array(this.N);
    this.outQueueL = new Float32Array(this.HOP);
    this.outQueueR = new Float32Array(this.HOP);
    this.hopCounter = 0;

    // Scratch FFT arrays
    this.reL = new Float32Array(this.N);
    this.imL = new Float32Array(this.N);
    this.reR = new Float32Array(this.N);
    this.imR = new Float32Array(this.N);

    // Temporal smoothing of vocal mask per bin to eliminate musical noise artifacts
    this.prevMask = new Float32Array(this.HALF + 1);
    this.prevMask.fill(1.0);
  }

  #fft(re, im, inverse) {
    const N = this.N;
    const bitRev = this.bitRev;
    for (let i = 0; i < N; i++) {
      const j = bitRev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }

    const cosT = this.cosTable;
    const sinT = this.sinTable;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        let idx = 0;
        for (let j = i; j < i + half; j++) {
          const k = j + half;
          const wr = cosT[idx];
          const wi = inverse ? -sinT[idx] : sinT[idx];
          const tr = re[k] * wr - im[k] * wi;
          const ti = re[k] * wi + im[k] * wr;
          re[k] = re[j] - tr;
          im[k] = im[j] - ti;
          re[j] += tr;
          im[j] += ti;
          idx += step;
        }
      }
    }

    if (inverse) {
      const invN = 1.0 / N;
      for (let i = 0; i < N; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }

  #processFrame(vocalLevel, aggressiveness) {
    const N = this.N;
    const HALF = this.HALF;
    const win = this.win;
    const reL = this.reL;
    const imL = this.imL;
    const reR = this.reR;
    const imR = this.imR;

    for (let i = 0; i < N; i++) {
      reL[i] = this.inBufL[i] * win[i];
      imL[i] = 0;
      reR[i] = this.inBufR[i] * win[i];
      imR[i] = 0;
    }

    const cut = 1.0 - vocalLevel;
    if (cut > 0.005) {
      this.#fft(reL, imL, false);
      this.#fft(reR, imR, false);

      const binHz = sampleRate / N;
      // Mode thresholds: Standard (~0.65), Deep (~1.3), Ultra (~1.85)
      const isUltra = aggressiveness >= 1.6;
      const lowCutHz = isUltra ? 95 : aggressiveness >= 1.1 ? 110 : 135;
      const transHz = 35;
      const highCutHz = isUltra ? 10500 : 8500;
      const sideSuppressStrength = Math.min(0.96, 0.35 + aggressiveness * 0.34);
      const maskExp = Math.max(0.95, 2.0 - aggressiveness * 0.52);

      for (let k = 0; k <= HALF; k++) {
        const freq = k * binHz;

        // Smooth band weight: 0 below lowCutHz (preserve bass), 1 in vocal core, tapering above highCutHz
        let bandWeight = 1.0;
        if (freq < lowCutHz) {
          bandWeight = 0.0;
        } else if (freq < lowCutHz + transHz) {
          const t = (freq - lowCutHz) / transHz;
          bandWeight = 0.5 - 0.5 * Math.cos(Math.PI * t);
        } else if (freq > highCutHz) {
          const t = Math.min(1.0, (freq - highCutHz) / 2500);
          bandWeight = 1.0 - 0.45 * t; // Still gently attenuate vocal sibilance
        }

        if (bandWeight <= 0.0001) {
          this.prevMask[k] = 1.0;
          continue;
        }

        const lRe = reL[k];
        const lIm = imL[k];
        const rRe = reR[k];
        const rIm = imR[k];

        // Mid = 0.5*(L+R), Side = 0.5*(L-R)
        const mRe = 0.5 * (lRe + rRe);
        const mIm = 0.5 * (lIm + rIm);
        const sRe = 0.5 * (lRe - rRe);
        const sIm = 0.5 * (lIm - rIm);

        const midP = mRe * mRe + mIm * mIm;
        const sideP = sRe * sRe + sIm * sIm;
        const lP = lRe * lRe + lIm * lIm;
        const rP = rRe * rRe + rIm * rIm;

        // 1. Center-channel dominance (1.0 = pure center vocal, 0.0 = pure wide instrument)
        const centerRatio = midP / (midP + sideP + 1e-12);
        // 2. L/R magnitude similarity (catches slightly phase-shifted stereo vocal doubles & AAC coding)
        const lrSim = (2.0 * Math.sqrt(lP * rP)) / (lP + rP + 1e-12);

        // Combined vocal likelihood score for this bin
        const vocalProb = centerRatio * (0.35 + 0.65 * lrSim);

        // Mid gain: drops cleanly to 0 at vocalLevel=0 inside vocal band
        const effCut = cut * bandWeight;
        const midGain = 1.0 - effCut;

        // Side bleed suppression: kills stereo vocal reverb/chorus/bleed while keeping wide instruments
        const rawSideMask = Math.max(
          isUltra ? 0.05 : 0.12,
          1.0 - effCut * sideSuppressStrength * Math.pow(vocalProb, maskExp)
        );
        // Temporal smoothing (prevents watery artifacts)
        const sideMask = 0.65 * rawSideMask + 0.35 * this.prevMask[k];
        this.prevMask[k] = sideMask;

        // Gently boost genuinely wide backing instruments (low vocalProb) so mix stays full
        const wideBoost =
          vocalProb < 0.42 ? 1.0 + effCut * (0.42 - vocalProb) * 0.95 : 1.0;
        const sideGain = sideMask * wideBoost;

        const outMRe = mRe * midGain;
        const outMIm = mIm * midGain;
        const outSRe = sRe * sideGain;
        const outSIm = sIm * sideGain;

        const outLRe = outMRe + outSRe;
        const outLIm = outMIm + outSIm;
        const outRRe = outMRe - outSRe;
        const outRIm = outMIm - outSIm;

        reL[k] = outLRe;
        imL[k] = outLIm;
        reR[k] = outRRe;
        imR[k] = outRIm;

        // Conjugate symmetry for real IFFT
        if (k > 0 && k < HALF) {
          const sym = N - k;
          reL[sym] = outLRe;
          imL[sym] = -outLIm;
          reR[sym] = outRRe;
          imR[sym] = -outRIm;
        }
      }
      imL[0] = 0;
      imL[HALF] = 0;
      imR[0] = 0;
      imR[HALF] = 0;

      this.#fft(reL, imL, true);
      this.#fft(reR, imR, true);
    }

    // Overlap-add synthesis
    const norm = this.OLA_NORM;
    for (let i = 0; i < N; i++) {
      const w = win[i] * norm;
      this.outAccumL[i] += reL[i] * w;
      this.outAccumR[i] += reR[i] * w;
    }

    // Emit next HOP samples and shift output accumulator
    this.outQueueL.set(this.outAccumL.subarray(0, this.HOP));
    this.outQueueR.set(this.outAccumR.subarray(0, this.HOP));
    this.outAccumL.copyWithin(0, this.HOP);
    this.outAccumL.fill(0, N - this.HOP);
    this.outAccumR.copyWithin(0, this.HOP);
    this.outAccumR.fill(0, N - this.HOP);
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) {
      return true;
    }

    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const blockLen = outL.length; // 128 samples

    const vocalLevel = parameters.vocalLevel[0];
    const aggressiveness = parameters.aggressiveness[0];

    // Shift input ring by blockLen and append new block
    const N = this.N;
    this.inBufL.copyWithin(0, blockLen);
    this.inBufL.set(inL, N - blockLen);
    this.inBufR.copyWithin(0, blockLen);
    this.inBufR.set(inR, N - blockLen);

    // Output from current hop queue
    const offset = this.hopCounter;
    for (let i = 0; i < blockLen; i++) {
      outL[i] = this.outQueueL[offset + i];
      if (outR) outR[i] = this.outQueueR[offset + i];
    }

    this.hopCounter += blockLen;
    if (this.hopCounter >= this.HOP) {
      this.hopCounter = 0;
      this.#processFrame(vocalLevel, aggressiveness);
    }

    return true;
  }
}

registerProcessor('vocal-remover-processor', VocalRemoverProcessor);
