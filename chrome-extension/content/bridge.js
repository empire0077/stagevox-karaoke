/**
 * Content script bridge injected on StageVox Karaoke pages.
 * Announces extension presence to the page and relays real-time DSP parameter
 * changes between the StageVox console sliders and the MV3 offscreen audio engine.
 */

const SOURCE_PAGE = 'stagevox-page';
const SOURCE_EXT = 'stagevox-ext';

function postToPage(type, payload = {}) {
  window.postMessage({ source: SOURCE_EXT, type, ...payload }, window.location.origin);
}

async function syncStatusToPage() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
    if (resp?.ok) {
      postToPage('STATUS', {
        installed: true,
        capturing: Boolean(resp.capturing),
        params: resp.params,
      });
    }
  } catch {
    // Extension reloaded
  }
}

window.addEventListener('message', async (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const msg = event.data;
  if (!msg || msg.source !== SOURCE_PAGE) return;

  try {
    if (msg.type === 'PING') {
      await syncStatusToPage();
    } else if (msg.type === 'SET_PARAMS') {
      await chrome.runtime.sendMessage({
        type: 'SET_PARAMS',
        params: msg.params,
      });
    } else if (msg.type === 'STOP_CAPTURE') {
      const resp = await chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' });
      postToPage('STATUS', {
        installed: true,
        capturing: false,
        params: resp?.params,
      });
    }
  } catch {
    // Ignore disconnected extension context
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STAGEVOX_EXT_STATUS' && msg.status) {
    postToPage('STATUS', msg.status);
  }
});

// Announce extension availability on load
syncStatusToPage();
