/**
 * StageVox MV3 Offscreen Document — Single-Page Real-Time Audio DSP
 * Uses ONLY Web Audio API + chrome.runtime messaging (per MV3 offscreen rules).
 * Captures the active tab's audio stream via chromeMediaSource='tab',
 * processes it through STFT Vocal Remover + Pitch Shifter + 3-Band EQ + Compressor,
 * and outputs directly to speakers with ZERO 2nd tab and ZERO echo.
 */

let ctx = null;
let activeStream = null;
let sourceNode = null;
let vocalWorkletNode = null;
let pitchNode = null;
let nodes = {};
let workletsReady = false;

let currentParams = {
  vocalLevel: 0,
  cutMode: 'ultra',
  semitones: 0,
  eqLow: 0,
  eqMid: 0,
  eqHigh: 0,
  normalizer: true,
  musicVolume: 100,
};

async function ensureAudioGraph() {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' });
  }
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }
  if (nodes.inputGain) return;

  if (ctx.audioWorklet && !workletsReady) {
    await ctx.audioWorklet.addModule(
      chrome.runtime.getURL('offscreen/vocal-remover-worklet.js')
    );
    await ctx.audioWorklet.addModule(
      chrome.runtime.getURL('offscreen/pitch-worklet.js')
    );
    workletsReady = true;
  }

  const inputGain = ctx.createGain();
  inputGain.gain.value = 1.0;
  inputGain.channelCount = 2;
  inputGain.channelCountMode = 'explicit';

  vocalWorkletNode = new AudioWorkletNode(ctx, 'vocal-remover-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: 'explicit',
    outputChannelCount: [2],
  });

  pitchNode = new AudioWorkletNode(ctx, 'pitch-shifter-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: 'explicit',
    outputChannelCount: [2],
  });

  const eqLow = ctx.createBiquadFilter();
  eqLow.type = 'lowshelf';
  eqLow.frequency.value = 100;

  const eqMid = ctx.createBiquadFilter();
  eqMid.type = 'peaking';
  eqMid.frequency.value = 1200;
  eqMid.Q.value = 1.0;

  const eqHigh = ctx.createBiquadFilter();
  eqHigh.type = 'highshelf';
  eqHigh.frequency.value = 6500;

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

  const musicMaster = ctx.createGain();
  musicMaster.gain.value = 1.0;

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -2;
  limiter.knee.value = 3;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.08;

  inputGain.connect(vocalWorkletNode);
  vocalWorkletNode.connect(pitchNode);
  pitchNode.connect(eqLow);
  eqLow.connect(eqMid);
  eqMid.connect(eqHigh);

  eqHigh.connect(normalizerBypass);
  eqHigh.connect(compressor);
  compressor.connect(makeupGain);
  makeupGain.connect(normalizerWet);

  normalizerBypass.connect(musicMaster);
  normalizerWet.connect(musicMaster);
  musicMaster.connect(limiter);
  limiter.connect(ctx.destination);

  nodes = {
    inputGain,
    eqLow,
    eqMid,
    eqHigh,
    normalizerBypass,
    normalizerWet,
    musicMaster,
  };
}

function applyParams(p) {
  currentParams = { ...currentParams, ...(p || {}) };
  if (!ctx || !nodes.musicMaster) return;

  const now = ctx.currentTime;
  const vNorm = Math.max(0, Math.min(1, Number(currentParams.vocalLevel) / 100));
  const cutAmount = 1 - vNorm;
  const aggr =
    currentParams.cutMode === 'ultra'
      ? 1.9
      : currentParams.cutMode === 'deep'
        ? 1.35
        : 0.7;

  vocalWorkletNode?.parameters
    .get('vocalLevel')
    ?.setTargetAtTime(vNorm, now, 0.025);
  vocalWorkletNode?.parameters
    .get('aggressiveness')
    ?.setTargetAtTime(aggr, now, 0.03);

  pitchNode?.parameters
    .get('semitones')
    ?.setTargetAtTime(Number(currentParams.semitones || 0), now, 0.02);

  nodes.eqLow.gain.setTargetAtTime(Number(currentParams.eqLow || 0), now, 0.03);
  nodes.eqMid.gain.setTargetAtTime(Number(currentParams.eqMid || 0), now, 0.03);
  nodes.eqHigh.gain.setTargetAtTime(Number(currentParams.eqHigh || 0), now, 0.03);

  const normOn = Boolean(currentParams.normalizer);
  nodes.normalizerWet.gain.setTargetAtTime(normOn ? 1 : 0, now, 0.04);
  nodes.normalizerBypass.gain.setTargetAtTime(normOn ? 0 : 1, now, 0.04);

  const volNorm = Math.max(0, Math.min(1.8, (Number(currentParams.musicVolume ?? 100) / 100) * (1 + cutAmount * 0.22)));
  nodes.musicMaster.gain.setTargetAtTime(volNorm, now, 0.025);
}

function stopStream() {
  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {
      // ignore
    }
    sourceNode = null;
  }
  if (activeStream) {
    activeStream.getTracks().forEach((t) => t.stop());
    activeStream = null;
  }
}

async function startStream(streamId, params) {
  await ensureAudioGraph();
  stopStream();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });

  activeStream = stream;
  sourceNode = ctx.createMediaStreamSource(stream);
  sourceNode.connect(nodes.inputGain);
  applyParams(params);

  const [audioTrack] = stream.getAudioTracks();
  if (audioTrack) {
    audioTrack.addEventListener('ended', () => {
      stopStream();
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_ENDED' }).catch(() => {});
    });
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'OFFSCREEN_START') {
        await startStream(msg.streamId, msg.params);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'OFFSCREEN_SET_PARAMS') {
        applyParams(msg.params);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'OFFSCREEN_STOP') {
        stopStream();
        sendResponse({ ok: true });
        return;
      }
      sendResponse({ ok: false, error: 'Unknown offscreen message' });
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return true;
});
