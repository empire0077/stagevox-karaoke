/**
 * StageVox Studio Audio Engine
 * Real-time Web Audio API DSP graph supporting:
 *  - 1024-pt STFT Spectral Vocal Remover AudioWorklet (Mid removal + Wiener Stereo-Coherence
 *    bleed/reverb suppression + sharp sub-bass preservation) with Mid/Side fallback
 *  - Vocal Guide Level slider (0% maximum vocal cut .. 100% original vocals)
 *  - 3 Cut Modes: Standard (0.70), Deep (1.35), Ultra (1.90)
 *  - Real-time AudioWorklet Pitch / Key Shifter (-6 to +6 semitones)
 *  - 3-Band Equalizer (Bass 100Hz, Mid 1.2kHz, Treble 6.5kHz)
 *  - Studio DynamicsCompressor Loudness Normalizer
 *  - Calibrated Wireless Phone Microphone Mixer Bus (-10dB pad + compressor + soft ceiling + Echo/Hall Reverb)
 */
export class StudioAudioEngine {
  constructor() {
    this.ctx = null;
    this.sourceNode = null;
    this.sourceType = 'none'; // 'none' | 'tab' | 'file'
    this.captureStream = null;
    this.channelCount = 2;
    this.mediaElementSources = new WeakMap();

    this.vocalWorkletLoaded = false;
    this.pitchWorkletLoaded = false;
    this.vocalWorkletNode = null;
    this.pitchNode = null;

    // External Chrome Extension state
    this.extensionActive = false;

    // Local AI Helper 2-stem audio elements (no_vocals + vocals)
    this.aiInstEl = null;
    this.aiVocalEl = null;
    this.aiInstSrc = null;
    this.aiVocalSrc = null;
    this.aiVideoId = '';

    // DSP State
    this.state = {
      vocalLevel: 100, // 0 = maximum vocal cut, 100 = original vocals
      cutMode: 'ultra', // 'standard' | 'deep' | 'ultra'
      semitones: 0, // -6 .. +6
      eqLow: 0, // -12 .. +12 dB
      eqMid: 0,
      eqHigh: 0,
      normalizer: true,
      musicVolume: 100,
      micVolume: 55, // Balanced karaoke vocal-to-music blend
      micEcho: 25,
    };

    this.nodes = {};
    this.micPeers = new Map();
    this.onStateChange = null;
  }

  async ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
      await this.#buildGraph();
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  async #buildGraph() {
    const ctx = this.ctx;

    if (ctx.audioWorklet) {
      if (!this.vocalWorkletLoaded) {
        try {
          await ctx.audioWorklet.addModule('/vocal-remover-worklet.js');
          this.vocalWorkletLoaded = true;
        } catch (err) {
          console.warn('STFT vocal remover worklet unavailable, using Mid/Side fallback:', err);
        }
      }
      if (!this.pitchWorkletLoaded) {
        try {
          await ctx.audioWorklet.addModule('/pitch-worklet.js');
          this.pitchWorkletLoaded = true;
        } catch (err) {
          console.warn('Pitch shifter worklet unavailable, falling back to bypass:', err);
        }
      }
    }

    // === MUSIC INPUT BUS (Explicit 2-channel stereo) ===
    const inputGain = ctx.createGain();
    inputGain.gain.value = 1.0;
    inputGain.channelCount = 2;
    inputGain.channelCountMode = 'explicit';

    // === AI 2-STEM INPUT BUS (Bypasses STFT vocal remover; true AI-separated stems!) ===
    const aiInstGain = ctx.createGain();
    aiInstGain.gain.value = 1.0;
    const aiVocalGain = ctx.createGain();
    aiVocalGain.gain.value = 0.0;
    const aiMixBus = ctx.createGain();
    aiMixBus.gain.value = 1.0;
    aiInstGain.connect(aiMixBus);
    aiVocalGain.connect(aiMixBus);

    let postVocalNode = inputGain;
    let fallbackNodes = {};

    if (this.vocalWorkletLoaded) {
      this.vocalWorkletNode = new AudioWorkletNode(ctx, 'vocal-remover-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
      });
      inputGain.connect(this.vocalWorkletNode);
      postVocalNode = this.vocalWorkletNode;
    } else {
      // Fallback Mid/Side graph with 24dB/oct bass preservation
      const splitter = ctx.createChannelSplitter(2);
      const midSum = ctx.createGain();
      midSum.gain.value = 0.5;
      splitter.connect(midSum, 0);
      splitter.connect(midSum, 1);

      const midLowPass1 = ctx.createBiquadFilter();
      midLowPass1.type = 'lowpass';
      midLowPass1.frequency.value = 120;
      const midLowPass2 = ctx.createBiquadFilter();
      midLowPass2.type = 'lowpass';
      midLowPass2.frequency.value = 120;
      midSum.connect(midLowPass1);
      midLowPass1.connect(midLowPass2);

      const midVocalSum = ctx.createGain();
      const midLowInv = ctx.createGain();
      midLowInv.gain.value = -1.0;
      midSum.connect(midVocalSum);
      midLowPass2.connect(midLowInv);
      midLowInv.connect(midVocalSum);

      const vocalGain = ctx.createGain();
      vocalGain.gain.value = 1.0;
      midVocalSum.connect(vocalGain);

      const sideL = ctx.createGain();
      sideL.gain.value = 0.5;
      const invR = ctx.createGain();
      invR.gain.value = -1.0;
      splitter.connect(sideL, 0);
      splitter.connect(invR, 1);
      invR.connect(sideL);

      const sideR = ctx.createGain();
      sideR.gain.value = 0.5;
      const invL = ctx.createGain();
      invL.gain.value = -1.0;
      splitter.connect(sideR, 1);
      splitter.connect(invL, 0);
      invL.connect(sideR);

      const reconL = ctx.createGain();
      const reconR = ctx.createGain();
      sideL.connect(reconL);
      midLowPass2.connect(reconL);
      vocalGain.connect(reconL);

      sideR.connect(reconR);
      midLowPass2.connect(reconR);
      vocalGain.connect(reconR);

      const merger = ctx.createChannelMerger(2);
      reconL.connect(merger, 0, 0);
      reconR.connect(merger, 0, 1);
      inputGain.connect(splitter);
      postVocalNode = merger;
      fallbackNodes = { vocalGain };
    }

    // Merge STFT/DSP path and AI 2-stem path into shared Pitch -> EQ -> Normalizer chain
    const prePitchSum = ctx.createGain();
    prePitchSum.gain.value = 1.0;
    postVocalNode.connect(prePitchSum);
    aiMixBus.connect(prePitchSum);

    // === PITCH SHIFTER ===
    let postPitchNode = prePitchSum;
    if (this.pitchWorkletLoaded) {
      this.pitchNode = new AudioWorkletNode(ctx, 'pitch-shifter-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
      });
      prePitchSum.connect(this.pitchNode);
      postPitchNode = this.pitchNode;
    }

    // === 3-BAND EQUALIZER ===
    const eqLow = ctx.createBiquadFilter();
    eqLow.type = 'lowshelf';
    eqLow.frequency.value = 100;
    eqLow.gain.value = 0;

    const eqMid = ctx.createBiquadFilter();
    eqMid.type = 'peaking';
    eqMid.frequency.value = 1200;
    eqMid.Q.value = 1.0;
    eqMid.gain.value = 0;

    const eqHigh = ctx.createBiquadFilter();
    eqHigh.type = 'highshelf';
    eqHigh.frequency.value = 6500;
    eqHigh.gain.value = 0;

    postPitchNode.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);

    // === LOUDNESS NORMALIZER (Compressor + Makeup Gain) ===
    const normalizerBypass = ctx.createGain();
    const normalizerWet = ctx.createGain();
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -22;
    compressor.knee.value = 18;
    compressor.ratio.value = 4.5;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.22;

    const makeupGain = ctx.createGain();
    makeupGain.gain.value = 1.4;

    eqHigh.connect(normalizerBypass);
    eqHigh.connect(compressor);
    compressor.connect(makeupGain);
    makeupGain.connect(normalizerWet);

    // Music Master Volume
    const musicMaster = ctx.createGain();
    musicMaster.gain.value = 1.0;
    normalizerBypass.connect(musicMaster);
    normalizerWet.connect(musicMaster);

    // === WIRELESS MICROPHONE BUS (Studio-calibrated so phone AGC never overpowers music) ===
    const micSum = ctx.createGain();
    micSum.gain.value = 0.34; // ~ -9.4 dB input pad to tame hot phone AGC output

    const micHighPass = ctx.createBiquadFilter();
    micHighPass.type = 'highpass';
    micHighPass.frequency.value = 95;

    // Gentle warmth + smooth de-harshing instead of piercing treble boost
    const micSmooth = ctx.createBiquadFilter();
    micSmooth.type = 'peaking';
    micSmooth.frequency.value = 2800;
    micSmooth.Q.value = 1.0;
    micSmooth.gain.value = -1.5;

    // Tight vocal leveling compressor so singing stays blended with music
    const micComp = ctx.createDynamicsCompressor();
    micComp.threshold.value = -24;
    micComp.knee.value = 14;
    micComp.ratio.value = 6.0;
    micComp.attack.value = 0.003;
    micComp.release.value = 0.16;

    micSum.connect(micHighPass);
    micHighPass.connect(micSmooth);
    micSmooth.connect(micComp);

    const micDry = ctx.createGain();
    micDry.gain.value = 0.9;

    const echoDelay = ctx.createDelay(1.0);
    echoDelay.delayTime.value = 0.18;
    const echoFeedback = ctx.createGain();
    echoFeedback.gain.value = 0.25;
    const echoFilter = ctx.createBiquadFilter();
    echoFilter.type = 'lowpass';
    echoFilter.frequency.value = 3000;

    echoDelay.connect(echoFilter);
    echoFilter.connect(echoFeedback);
    echoFeedback.connect(echoDelay);

    const reverb = ctx.createConvolver();
    reverb.buffer = this.#createHallImpulse(ctx, 1.35, 2.5);

    const micFxSend = ctx.createGain();
    micFxSend.gain.value = 0.18;

    micComp.connect(micDry);
    micComp.connect(micFxSend);
    micFxSend.connect(echoDelay);
    micFxSend.connect(reverb);

    // Soft ceiling limiter dedicated to mic bus
    const micCeiling = ctx.createDynamicsCompressor();
    micCeiling.threshold.value = -10;
    micCeiling.knee.value = 6;
    micCeiling.ratio.value = 14;
    micCeiling.attack.value = 0.001;
    micCeiling.release.value = 0.09;

    const micMaster = ctx.createGain();
    micMaster.gain.value = 0.55;

    micDry.connect(micCeiling);
    echoFilter.connect(micCeiling);
    reverb.connect(micCeiling);
    micCeiling.connect(micMaster);

    const micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = 256;
    micComp.connect(micAnalyser);

    // === FINAL MASTER OUTPUT & ANALYSER ===
    const masterLimiter = ctx.createDynamicsCompressor();
    masterLimiter.threshold.value = -2;
    masterLimiter.knee.value = 3;
    masterLimiter.ratio.value = 12;
    masterLimiter.attack.value = 0.001;
    masterLimiter.release.value = 0.08;

    const masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 256;
    masterAnalyser.smoothingTimeConstant = 0.78;

    musicMaster.connect(masterLimiter);
    micMaster.connect(masterLimiter);
    masterLimiter.connect(masterAnalyser);
    masterAnalyser.connect(ctx.destination);

    this.nodes = {
      inputGain,
      aiInstGain,
      aiVocalGain,
      ...fallbackNodes,
      eqLow,
      eqMid,
      eqHigh,
      normalizerBypass,
      normalizerWet,
      musicMaster,
      micSum,
      micDry,
      micFxSend,
      echoFeedback,
      micMaster,
      micAnalyser,
      masterAnalyser,
    };

    this.#applyAllParams();
  }

  #createHallImpulse(ctx, duration, decay) {
    const sampleRate = ctx.sampleRate;
    const length = Math.floor(sampleRate * duration);
    const impulse = ctx.createBuffer(2, length, sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const t = i / length;
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * 0.36;
      }
    }
    return impulse;
  }

  #disconnectMusicSource() {
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore already disconnected
      }
      this.sourceNode = null;
    }
    if (this.captureStream) {
      this.captureStream.getTracks().forEach((t) => t.stop());
      this.captureStream = null;
    }
    this.stopAiStems();
    this.sourceType = 'none';
  }

  #ensureAiAudioElements() {
    if (this.aiInstEl && this.aiVocalEl) return;
    this.aiInstEl = document.createElement('audio');
    this.aiInstEl.crossOrigin = 'anonymous';
    this.aiInstEl.preload = 'auto';
    this.aiInstEl.style.display = 'none';
    document.body.appendChild(this.aiInstEl);

    this.aiVocalEl = document.createElement('audio');
    this.aiVocalEl.crossOrigin = 'anonymous';
    this.aiVocalEl.preload = 'auto';
    this.aiVocalEl.style.display = 'none';
    document.body.appendChild(this.aiVocalEl);

    this.aiInstSrc = this.ctx.createMediaElementSource(this.aiInstEl);
    this.aiVocalSrc = this.ctx.createMediaElementSource(this.aiVocalEl);
    this.aiInstSrc.connect(this.nodes.aiInstGain);
    this.aiVocalSrc.connect(this.nodes.aiVocalGain);
  }

  /** Loads both tracks, paused. followVideo() starts them. */
  async loadAiStems(videoId, instUrl, vocalUrl, startSeconds = 0, rate = 1.0) {
    await this.ensureContext();
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {}
      this.sourceNode = null;
    }
    if (this.captureStream) {
      this.captureStream.getTracks().forEach((t) => t.stop());
      this.captureStream = null;
    }

    this.#ensureAiAudioElements();
    this.aiVideoId = videoId;
    this.sourceType = 'ai';
    this.channelCount = 2;

    this.aiInstEl.pause();
    this.aiVocalEl.pause();
    this.aiInstEl.src = instUrl;
    this.aiVocalEl.src = vocalUrl;
    this.aiInstEl.playbackRate = rate;
    this.aiVocalEl.playbackRate = rate;

    const waitReady = (el) =>
      new Promise((resolve, reject) => {
        const onCanPlay = () => {
          cleanup();
          resolve();
        };
        const onErr = () => {
          cleanup();
          reject(new Error('ไม่สามารถโหลดไฟล์เสียง AI จาก Local Helper ได้'));
        };
        const cleanup = () => {
          el.removeEventListener('canplay', onCanPlay);
          el.removeEventListener('error', onErr);
        };
        el.addEventListener('canplay', onCanPlay);
        el.addEventListener('error', onErr);
        el.load();
      });

    await Promise.all([waitReady(this.aiInstEl), waitReady(this.aiVocalEl)]);
    if (this.aiVideoId !== videoId) return; // another song was chosen meanwhile

    const safeStart = Math.max(0, Number(startSeconds) || 0);
    this.aiInstEl.currentTime = safeStart;
    this.aiVocalEl.currentTime = safeStart;

    this.#applyAllParams();
    this.onStateChange?.(this.getStatus());
  }

  /**
   * Keeps the separated tracks in step with the video. Small differences are
   * left for the caller to fix by steering the video, because seeking audio is
   * audible; only a jump (someone dragged the seek bar) moves the audio.
   * Returns video position minus audio position in seconds.
   */
  followVideo(videoSeconds, playing, rate = 1.0) {
    if (this.sourceType !== 'ai' || !this.aiInstEl || !this.aiVocalEl) return 0;
    const inst = this.aiInstEl;
    const vox = this.aiVocalEl;

    if (Math.abs(inst.playbackRate - rate) > 0.001) {
      inst.playbackRate = rate;
      vox.playbackRate = rate;
    }
    if (!playing) {
      inst.pause();
      vox.pause();
      return 0;
    }
    if (inst.ended) return 0;
    if (inst.paused || Math.abs(videoSeconds - inst.currentTime) > 1.5) {
      this.seekAiStems(videoSeconds);
      inst.play().catch(() => {});
      vox.play().catch(() => {});
      return 0;
    }
    if (!vox.ended && Math.abs(vox.currentTime - inst.currentTime) > 0.1) {
      vox.currentTime = inst.currentTime;
    }
    return videoSeconds - inst.currentTime;
  }

  seekAiStems(seconds) {
    if (this.sourceType !== 'ai' || !this.aiInstEl || !this.aiVocalEl) return;
    const t = Math.max(0, Number(seconds) || 0);
    this.aiInstEl.currentTime = t;
    this.aiVocalEl.currentTime = t;
  }

  stopAiStems() {
    if (this.aiInstEl) {
      this.aiInstEl.pause();
      this.aiInstEl.removeAttribute('src');
    }
    if (this.aiVocalEl) {
      this.aiVocalEl.pause();
      this.aiVocalEl.removeAttribute('src');
    }
    this.aiVideoId = '';
    if (this.sourceType === 'ai') {
      this.sourceType = 'none';
      this.onStateChange?.(this.getStatus());
    }
  }

  setExternalExtensionActive(active) {
    this.extensionActive = Boolean(active);
    this.onStateChange?.(this.getStatus());
  }

  async activateTabCapture(stream) {
    await this.ensureContext();
    this.#disconnectMusicSource();

    const audioTracks = stream.getAudioTracks();
    if (!audioTracks || audioTracks.length === 0) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error(
        'ไม่พบสัญญาณเสียงในแท็บที่เลือก กรุณาเลือกแท็บ "🎵 StageVox Player" และตรวจสอบว่าเปิดสวิตช์ "Share tab audio" แล้วกด Share'
      );
    }

    const settings = audioTracks[0].getSettings?.() || {};
    this.channelCount = Number(settings.channelCount || 2);

    this.captureStream = stream;
    this.sourceNode = this.ctx.createMediaStreamSource(stream);
    this.sourceNode.connect(this.nodes.inputGain);
    this.sourceType = 'tab';

    audioTracks[0].addEventListener('ended', () => {
      this.deactivate();
    });

    this.#applyAllParams();
    this.onStateChange?.(this.getStatus());
    return stream;
  }

  async activateMediaElement(mediaEl) {
    await this.ensureContext();
    this.#disconnectMusicSource();

    let src = this.mediaElementSources.get(mediaEl);
    if (!src) {
      src = this.ctx.createMediaElementSource(mediaEl);
      this.mediaElementSources.set(mediaEl, src);
    }
    this.channelCount = 2;
    this.sourceNode = src;
    this.sourceNode.connect(this.nodes.inputGain);
    this.sourceType = 'file';

    this.#applyAllParams();
    this.onStateChange?.(this.getStatus());
  }

  deactivate() {
    this.#disconnectMusicSource();
    this.onStateChange?.(this.getStatus());
  }

  async addMicStream(id, stream, label = 'Singer') {
    await this.ensureContext();
    this.removeMicStream(id);

    // Chrome WebRTC audio playback workaround: mount hidden muted audio element in DOM so MediaStreamSource pulls audio packets
    const sinkEl = document.createElement('audio');
    sinkEl.srcObject = stream;
    sinkEl.muted = true;
    sinkEl.autoplay = true;
    sinkEl.playsInline = true;
    sinkEl.style.display = 'none';
    document.body.appendChild(sinkEl);
    sinkEl.play().catch(() => {});

    const source = this.ctx.createMediaStreamSource(stream);
    const gain = ctxGainOrDefault(this.ctx, 1.0);
    source.connect(gain);
    gain.connect(this.nodes.micSum);

    this.micPeers.set(id, { id, label, stream, source, gain, sinkEl });
    this.onStateChange?.(this.getStatus());
    return this.ctx.state === 'running';
  }

  removeMicStream(id) {
    const peer = this.micPeers.get(id);
    if (!peer) return;
    try {
      peer.source.disconnect();
      peer.gain.disconnect();
      peer.sinkEl.srcObject = null;
      peer.sinkEl.remove();
    } catch {
      // ignore
    }
    this.micPeers.delete(id);
    this.onStateChange?.(this.getStatus());
  }

  setParam(key, value) {
    this.state[key] = value;
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    this.#applyAllParams();
  }

  #applyAllParams() {
    if (!this.ctx || !this.nodes.musicMaster) return;
    const now = this.ctx.currentTime;
    const {
      vocalLevel,
      cutMode,
      semitones,
      eqLow,
      eqMid,
      eqHigh,
      normalizer,
      musicVolume,
      micVolume,
      micEcho,
    } = this.state;

    // 1. Vocal Level (AI 2-stem true volume OR STFT Spectral Vocal Remover)
    const vNorm = Math.max(0, Math.min(1, Number(vocalLevel) / 100));
    const cutAmount = 1 - vNorm;
    const aggr =
      cutMode === 'ultra' ? 1.9 : cutMode === 'deep' ? 1.35 : 0.7;

    if (this.nodes.aiVocalGain) {
      this.nodes.aiVocalGain.gain.setTargetAtTime(vNorm, now, 0.025);
    }

    if (this.vocalWorkletNode) {
      this.vocalWorkletNode.parameters
        .get('vocalLevel')
        ?.setTargetAtTime(vNorm, now, 0.025);
      this.vocalWorkletNode.parameters
        .get('aggressiveness')
        ?.setTargetAtTime(aggr, now, 0.03);
    } else if (this.nodes.vocalGain) {
      this.nodes.vocalGain.gain.setTargetAtTime(vNorm, now, 0.025);
    }

    // 2. Pitch shifter
    if (this.pitchNode) {
      const semiParam = this.pitchNode.parameters.get('semitones');
      if (semiParam) {
        semiParam.setTargetAtTime(Number(semitones), now, 0.02);
      }
    }

    // 3. 3-Band EQ
    this.nodes.eqLow.gain.setTargetAtTime(Number(eqLow), now, 0.03);
    this.nodes.eqMid.gain.setTargetAtTime(Number(eqMid), now, 0.03);
    this.nodes.eqHigh.gain.setTargetAtTime(Number(eqHigh), now, 0.03);

    // 4. Loudness normalizer crossfade
    this.nodes.normalizerWet.gain.setTargetAtTime(normalizer ? 1 : 0, now, 0.04);
    this.nodes.normalizerBypass.gain.setTargetAtTime(normalizer ? 0 : 1, now, 0.04);

    // 5. Music volume (no extra makeup needed for true AI instrumental; +22% makeup for STFT cut)
    const vocalCutMakeup = this.sourceType === 'ai' ? 1.0 : 1.0 + cutAmount * 0.22;
    this.nodes.musicMaster.gain.setTargetAtTime(
      Math.max(0, Math.min(1.8, (Number(musicVolume) / 100) * vocalCutMakeup)),
      now,
      0.025
    );

    // 6. Calibrated Wireless Mic bus (smooth wet/dry energy balance)
    const micSliderNorm = Math.max(0, Math.min(1.5, Number(micVolume) / 100));
    this.nodes.micMaster.gain.setTargetAtTime(micSliderNorm, now, 0.025);

    const fxNorm = Math.max(0, Math.min(1, Number(micEcho) / 100));
    this.nodes.micDry.gain.setTargetAtTime(1.0 - fxNorm * 0.25, now, 0.03);
    this.nodes.micFxSend.gain.setTargetAtTime(fxNorm * 0.45, now, 0.03);
    this.nodes.echoFeedback.gain.setTargetAtTime(0.1 + fxNorm * 0.3, now, 0.03);
  }

  getFrequencyData(targetArray) {
    if (!this.nodes.masterAnalyser) return false;
    this.nodes.masterAnalyser.getByteFrequencyData(targetArray);
    return true;
  }

  getMicLevel() {
    if (!this.nodes.micAnalyser) return 0;
    const buf = new Uint8Array(this.nodes.micAnalyser.frequencyBinCount);
    this.nodes.micAnalyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / buf.length) * 4.2);
  }

  getStatus() {
    return {
      active: this.sourceType !== 'none' || this.extensionActive,
      sourceType: this.extensionActive ? 'extension' : this.sourceType,
      channelCount: this.channelCount,
      spectralVocalRemover: this.vocalWorkletLoaded,
      pitchSupported: this.pitchWorkletLoaded,
      connectedMics: Array.from(this.micPeers.values()).map((p) => ({
        id: p.id,
        label: p.label,
      })),
    };
  }
}

function ctxGainOrDefault(ctx, val) {
  const g = ctx.createGain();
  g.gain.value = val;
  return g;
}
