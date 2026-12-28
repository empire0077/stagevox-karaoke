/**
 * Real-time stereo pitch shifter AudioWorkletProcessor.
 * Uses dual 180-degree offset delay taps with raised-cosine (Hann) crossfading
 * for smooth, low-latency karaoke key shifting (-6 to +6 semitones).
 */
class PitchShifterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: 'semitones',
        defaultValue: 0,
        minValue: -12,
        maxValue: 12,
        automationRate: 'k-rate',
      },
    ];
  }

  constructor() {
    super();
    this.bufferSize = 8192;
    this.bufferMask = this.bufferSize - 1;
    this.windowSize = 2048; // ~42ms at 48kHz — sweet spot for vocals & music
    this.buffers = [
      new Float32Array(this.bufferSize),
      new Float32Array(this.bufferSize),
    ];
    this.writeIndex = 0;
    this.phase = 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) {
      return true;
    }

    const semitones = parameters.semitones[0];
    const blockLength = output[0].length;
    const channelCount = Math.min(2, input.length, output.length);

    // Clean bypass when key is unchanged
    if (Math.abs(semitones) < 0.01) {
      for (let ch = 0; ch < channelCount; ch++) {
        output[ch].set(input[ch]);
      }
      if (output.length > 1 && input.length === 1) {
        output[1].set(input[0]);
      }
      return true;
    }

    const pitchRatio = Math.pow(2, semitones / 12);
    // Delay modulation rate: (1 - pitchRatio) samples per sample
    const phaseInc = (1 - pitchRatio) / this.windowSize;

    for (let i = 0; i < blockLength; i++) {
      const wIdx = this.writeIndex;
      for (let ch = 0; ch < channelCount; ch++) {
        this.buffers[ch][wIdx] = input[ch][i];
      }

      // Two phases 0.5 apart (180 degrees)
      let p1 = this.phase;
      let p2 = p1 + 0.5;
      if (p2 >= 1) p2 -= 1;

      const delay1 = p1 * this.windowSize;
      const delay2 = p2 * this.windowSize;

      // Hann window weights: sin^2(pi*p1) + sin^2(pi*p2) === 1.0
      const g1 = Math.sin(Math.PI * p1);
      const w1 = g1 * g1;
      const w2 = 1.0 - w1;

      const r1 = (wIdx - delay1 + this.bufferSize) % this.bufferSize;
      const r2 = (wIdx - delay2 + this.bufferSize) % this.bufferSize;

      const i1a = Math.floor(r1) & this.bufferMask;
      const i1b = (i1a + 1) & this.bufferMask;
      const f1 = r1 - Math.floor(r1);

      const i2a = Math.floor(r2) & this.bufferMask;
      const i2b = (i2a + 1) & this.bufferMask;
      const f2 = r2 - Math.floor(r2);

      for (let ch = 0; ch < channelCount; ch++) {
        const buf = this.buffers[ch];
        const s1 = buf[i1a] + f1 * (buf[i1b] - buf[i1a]);
        const s2 = buf[i2a] + f2 * (buf[i2b] - buf[i2a]);
        output[ch][i] = s1 * w1 + s2 * w2;
      }

      if (output.length > 1 && channelCount === 1) {
        output[1][i] = output[0][i];
      }

      this.writeIndex = (wIdx + 1) & this.bufferMask;
      this.phase += phaseInc;
      if (this.phase >= 1) this.phase -= 1;
      if (this.phase < 0) this.phase += 1;
    }

    return true;
  }
}

registerProcessor('pitch-shifter-processor', PitchShifterProcessor);
