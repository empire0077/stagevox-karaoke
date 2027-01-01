const params = new URLSearchParams(window.location.search);
const channelName = params.get('ch') || 'stagevox-player-default';
const roomCode = params.get('room') || '';
const initialVideo = params.get('v') || '';
const initialStart = Number(params.get('t') || 0);
const initialTitle = params.get('title') || '';

if (roomCode) {
  document.getElementById('room-badge').textContent = `ROOM ${roomCode}`;
}

const channel = new BroadcastChannel(channelName);
let player = null;
let ytReady = false;
let pendingLoad = initialVideo
  ? { videoId: initialVideo, startSeconds: initialStart, title: initialTitle || 'กำลังโหลดเพลง...' }
  : null;

function post(type, payload = {}) {
  channel.postMessage({ type, ...payload });
}

function applyLoad({ videoId, startSeconds = 0, title, nextTitle, tempo }) {
  if (!videoId) return;
  document.getElementById('idle-overlay').classList.add('hidden');
  if (title) {
    document.getElementById('now-title').textContent = title;
  }
  if (nextTitle !== undefined) {
    document.getElementById('next-info').textContent = nextTitle
      ? `เพลงถัดไป: ${nextTitle}`
      : 'ยังไม่มีเพลงถัดไปในคิว';
  }
  if (!ytReady || !player) {
    pendingLoad = { videoId, startSeconds, title, nextTitle, tempo };
    return;
  }
  player.loadVideoById({
    videoId,
    startSeconds: Math.max(0, Math.floor(Number(startSeconds) || 0)),
  });
  if (tempo) {
    try {
      player.setPlaybackRate(Number(tempo));
    } catch {}
  }
}

channel.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === 'PING') {
    post('PONG', { ready: ytReady });
  } else if (msg.type === 'LOAD_VIDEO') {
    applyLoad(msg);
  } else if (msg.type === 'PLAY' && player) {
    player.playVideo();
  } else if (msg.type === 'PAUSE' && player) {
    player.pauseVideo();
  } else if (msg.type === 'REPLAY' && player) {
    player.seekTo(0, true);
    player.playVideo();
  } else if (msg.type === 'SET_RATE' && player) {
    try {
      player.setPlaybackRate(Number(msg.rate || 1));
    } catch {}
  } else if (msg.type === 'NEXT_META') {
    document.getElementById('next-info').textContent = msg.nextTitle
      ? `เพลงถัดไป: ${msg.nextTitle}`
      : 'ยังไม่มีเพลงถัดไปในคิว';
  }
};

// Announce tab open immediately even before YT iframe finishes loading
post('PLAYER_OPENED');

window.onYouTubeIframeAPIReady = () => {
  player = new YT.Player('yt-stage-player', {
    width: '100%',
    height: '100%',
    playerVars: {
      autoplay: 1,
      rel: 0,
      modestbranding: 1,
      playsinline: 1,
      origin: window.location.origin,
    },
    events: {
      onReady: () => {
        ytReady = true;
        post('PLAYER_READY');
        if (pendingLoad) {
          const load = pendingLoad;
          pendingLoad = null;
          applyLoad(load);
        }
      },
      onStateChange: (e) => {
        post('STATE_CHANGE', { state: e.data });
      },
      onError: (e) => {
        post('PLAYER_ERROR', { code: e.data });
      },
    },
  });
};

const tag = document.createElement('script');
tag.src = 'https://www.youtube.com/iframe_api';
document.head.appendChild(tag);

window.addEventListener('beforeunload', () => {
  post('PLAYER_CLOSED');
});
