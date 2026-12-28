/**
 * StageVox Karaoke Studio — Manifest V3 Service Worker
 * Uses chrome.storage.session exclusively (no global mutable state) with
 * state-locked tabCapture + offscreen document lifecycle management.
 */

const DEFAULT_PARAMS = {
  vocalLevel: 0,
  cutMode: 'ultra',
  semitones: 0,
  eqLow: 0,
  eqMid: 0,
  eqHigh: 0,
  normalizer: true,
  musicVolume: 100,
};

async function getSessionState() {
  const data = await chrome.storage.session.get([
    'captureState',
    'capturedTabId',
    'dspParams',
  ]);
  return {
    captureState: data.captureState || 'idle',
    capturedTabId: data.capturedTabId ?? null,
    dspParams: { ...DEFAULT_PARAMS, ...(data.dspParams || {}) },
  };
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen/offscreen.html')],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification:
      'Capture and process active karaoke tab audio with real-time STFT vocal removal, pitch shifting, and 3-band EQ.',
  });
}

async function notifyTabBridge(tabId, status) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'STAGEVOX_EXT_STATUS',
      status,
    });
  } catch {
    // Tab may not run StageVox bridge (e.g. youtube.com standalone)
  }
}

async function startCaptureForTab(tabId) {
  const state = await getSessionState();
  if (state.captureState === 'starting' || state.captureState === 'stopping') {
    return { ok: false, error: 'กำลังเปลี่ยนสถานะ กรุณารอสักครู่' };
  }

  // If already capturing another tab, stop it cleanly first
  if (state.captureState === 'capturing') {
    await stopCapture();
  }

  await chrome.storage.session.set({ captureState: 'starting' });
  try {
    await ensureOffscreenDocument();
    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tabId,
    });

    const latest = await getSessionState();
    const resp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      params: latest.dspParams,
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Offscreen audio capture failed');
    }

    await chrome.storage.session.set({
      captureState: 'capturing',
      capturedTabId: tabId,
    });
    await chrome.action.setBadgeText({ text: 'ON', tabId });
    await chrome.action.setBadgeBackgroundColor({ color: '#2dd4a0', tabId });

    await notifyTabBridge(tabId, {
      installed: true,
      capturing: true,
      params: latest.dspParams,
    });

    return { ok: true, capturing: true, tabId, params: latest.dspParams };
  } catch (err) {
    await chrome.storage.session.set({
      captureState: 'idle',
      capturedTabId: null,
    });
    await chrome.action.setBadgeText({ text: '' });
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function stopCapture() {
  const state = await getSessionState();
  if (state.captureState === 'stopping') {
    return { ok: true, capturing: false };
  }
  const prevTabId = state.capturedTabId;

  await chrome.storage.session.set({ captureState: 'stopping' });
  try {
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_STOP',
    });
  } catch {
    // Offscreen may already be closed
  } finally {
    await chrome.storage.session.set({
      captureState: 'idle',
      capturedTabId: null,
    });
    if (prevTabId) {
      await chrome.action.setBadgeText({ text: '', tabId: prevTabId }).catch(() => {});
      await notifyTabBridge(prevTabId, {
        installed: true,
        capturing: false,
        params: state.dspParams,
      });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  }
  return { ok: true, capturing: false };
}

async function updateDspParams(partialParams) {
  const state = await getSessionState();
  const merged = { ...state.dspParams, ...(partialParams || {}) };
  await chrome.storage.session.set({ dspParams: merged });

  if (state.captureState === 'capturing') {
    try {
      await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'OFFSCREEN_SET_PARAMS',
        params: merged,
      });
    } catch {
      // Ignore if offscreen closed
    }
  }
  return { ok: true, capturing: state.captureState === 'capturing', params: merged };
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getSessionState();
  if (state.capturedTabId === tabId && state.captureState === 'capturing') {
    await stopCapture();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  (async () => {
    try {
      if (msg.type === 'GET_STATUS') {
        const state = await getSessionState();
        const tabId = msg.tabId ?? sender.tab?.id ?? null;
        sendResponse({
          ok: true,
          installed: true,
          capturing:
            state.captureState === 'capturing' &&
            (!tabId || state.capturedTabId === tabId),
          capturedTabId: state.capturedTabId,
          params: state.dspParams,
        });
        return;
      }

      if (msg.type === 'START_CAPTURE') {
        const targetTabId = msg.tabId ?? sender.tab?.id;
        if (!targetTabId) {
          sendResponse({ ok: false, error: 'No active tab found' });
          return;
        }
        sendResponse(await startCaptureForTab(targetTabId));
        return;
      }

      if (msg.type === 'STOP_CAPTURE') {
        sendResponse(await stopCapture());
        return;
      }

      if (msg.type === 'SET_PARAMS') {
        sendResponse(await updateDspParams(msg.params));
        return;
      }

      if (msg.type === 'OFFSCREEN_ENDED') {
        await stopCapture();
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  return true;
});
