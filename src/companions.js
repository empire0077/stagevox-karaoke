/**
 * StageVox Companion Connectors:
 *  1. AI vocal separation: on the StageVox server (nothing to install), or a
 *     helper on this computer (http://127.0.0.1:8765) when the server has none
 *  2. StageVox Chrome Extension Bridge (window.postMessage <-> content/bridge.js)
 */

const SERVER = { kind: 'server', base: '/api/ai' };
const LOCAL = { kind: 'local', base: 'http://127.0.0.1:8765' };

let backend = SERVER;
let getToken = async () => null;

export function setAiTokenProvider(fn) {
  getToken = fn;
}

async function probe(candidate, timeoutMs) {
  try {
    const resp = await fetch(`${candidate.base}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data.available && data.status !== 'ok') return null;
    return {
      connected: true,
      kind: candidate.kind,
      model: data.model || 'htdemucs',
      device: data.device || 'cpu',
    };
  } catch {
    return null;
  }
}

/** Looks on this computer only when asked: browsers show a permission prompt for that. */
export async function probeAiHelper({ timeoutMs = 2500, includeLocal = false } = {}) {
  for (const candidate of includeLocal ? [SERVER, LOCAL] : [SERVER]) {
    const found = await probe(candidate, timeoutMs);
    if (found) {
      backend = candidate;
      return found;
    }
  }
  return { connected: false };
}

async function callAi(path, init = {}) {
  const { kind, base } = backend;
  const headers = { ...init.headers };
  if (kind === 'server') {
    const token = await getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const resp = await fetch(base + (kind === 'local' ? `/api${path}` : path), { ...init, headers });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || data.detail || 'ระบบตัดเสียงร้องไม่พร้อมใช้งาน');
    err.status = resp.status;
    throw err;
  }
  if (kind === 'local' && data.status === 'ready') {
    data.instUrl = `${base}/api/stems/${data.videoId}/no_vocals.mp3`;
    data.vocalUrl = `${base}/api/stems/${data.videoId}/vocals.mp3`;
  }
  return data;
}

export function requestAiSeparate(videoId, priority = false) {
  return callAi('/separate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId, priority }),
  });
}

/** Once ready, the result carries instUrl and vocalUrl. */
export function getAiStatus(videoId) {
  return callAi(`/status/${encodeURIComponent(videoId)}`);
}

// ==================== CHROME EXTENSION BRIDGE ====================
const SOURCE_PAGE = 'stagevox-page';
const SOURCE_EXT = 'stagevox-ext';

export function initExtensionBridge(onStatusChange) {
  const handler = (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== SOURCE_EXT) return;
    if (msg.type === 'STATUS') {
      onStatusChange?.({
        installed: Boolean(msg.installed),
        capturing: Boolean(msg.capturing),
        params: msg.params || null,
      });
    }
  };
  window.addEventListener('message', handler);

  // Probe extension presence right away and shortly after document idle
  const ping = () => {
    window.postMessage({ source: SOURCE_PAGE, type: 'PING' }, window.location.origin);
  };
  ping();
  setTimeout(ping, 600);

  return {
    ping,
    sendParams(params) {
      window.postMessage(
        { source: SOURCE_PAGE, type: 'SET_PARAMS', params },
        window.location.origin
      );
    },
    stopCapture() {
      window.postMessage(
        { source: SOURCE_PAGE, type: 'STOP_CAPTURE' },
        window.location.origin
      );
    },
  };
}
