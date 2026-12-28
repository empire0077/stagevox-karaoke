/**
 * StageVox Companion Connectors:
 *  1. Local AI Helper (http://127.0.0.1:8765 — Demucs + yt-dlp)
 *  2. StageVox Chrome Extension Bridge (window.postMessage <-> content/bridge.js)
 */

export const AI_HELPER_BASE = 'http://127.0.0.1:8765';

export async function probeAiHelper(timeoutMs = 1800) {
  try {
    const resp = await fetch(`${AI_HELPER_BASE}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return { connected: false };
    const data = await resp.json();
    if (data?.status === 'ok') {
      return {
        connected: true,
        model: data.model || 'htdemucs',
        device: data.device || 'cpu',
        ffmpeg: Boolean(data.ffmpeg),
        cachedCount: Number(data.cachedCount || 0),
      };
    }
    return { connected: false };
  } catch {
    return { connected: false };
  }
}

export async function requestAiSeparate(videoId, priority = false) {
  const resp = await fetch(`${AI_HELPER_BASE}/api/separate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId, priority }),
  });
  if (!resp.ok) {
    throw new Error('ไม่สามารถส่งคำขอแยกเสียงไปยัง AI Helper ได้');
  }
  return resp.json();
}

export async function getAiStatus(videoId) {
  const resp = await fetch(
    `${AI_HELPER_BASE}/api/status/${encodeURIComponent(videoId)}`
  );
  if (!resp.ok) {
    throw new Error('ไม่สามารถอ่านสถานะ AI Helper ได้');
  }
  return resp.json();
}

export function getAiStemUrls(videoId) {
  const id = encodeURIComponent(videoId);
  return {
    instUrl: `${AI_HELPER_BASE}/api/stems/${id}/no_vocals.mp3`,
    vocalUrl: `${AI_HELPER_BASE}/api/stems/${id}/vocals.mp3`,
  };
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
