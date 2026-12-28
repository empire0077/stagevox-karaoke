import './styles.css';
import QRCode from 'qrcode';
import {
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  addDoc,
  onSnapshot,
  query,
  where,
  limit,
  writeBatch,
  arrayUnion,
} from 'firebase/firestore';
import {
  db,
  auth,
  OperationType,
  handleFirestoreError,
  ensureSignedIn,
  signOutUser,
  onAuthStateChanged,
  getStandaloneUrl,
  isEmbeddedPreview,
} from './firebase.js';
import { StudioAudioEngine } from './audio-engine.js';
import { startMobileMic, watchRoomMics } from './webrtc-mic.js';
import {
  probeAiHelper,
  requestAiSeparate,
  getAiStatus,
  getAiStemUrls,
  initExtensionBridge,
} from './companions.js';

// ==================== UTILITIES ====================
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

// Native <dialog closedby="any"> light-dismiss fallback for browsers without closedBy
function setupDialogFallbacks() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e, dialog)) {
        dialog.close();
      }
    });
  }
}

// Fallback progress highlight for range inputs on browsers without accent-color
function setupRangeFallbacks() {
  if (CSS.supports('accent-color', 'auto')) return;
  document.querySelectorAll('input[type="range"]').forEach((slider) => {
    const update = () => {
      const min = Number(slider.min || 0);
      const max = Number(slider.max || 100);
      const val = Number(slider.value || 0);
      const pct = ((val - min) / (max - min)) * 100;
      slider.style.setProperty('--progress', `${pct}%`);
    };
    update();
    slider.addEventListener('input', update);
  });
}

// IME-safe Enter submit helper (Modern Web Guidance)
function bindImeSafeEnter(inputEl, formEl) {
  inputEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      formEl.requestSubmit();
    }
  });
}

// ==================== APPLICATION STATE ====================
const urlParams = new URLSearchParams(window.location.search);
const initialRoomParam = (urlParams.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const initialModeParam = urlParams.get('mode') === 'remote' ? 'remote' : 'host';

const audioEngine = new StudioAudioEngine();

const appState = {
  user: null,
  mode: initialRoomParam && initialModeParam === 'remote' ? 'remote' : 'host',
  roomCode: initialRoomParam || '',
  roomData: null,
  queue: [],
  favorites: [],
  currentTrack: null, // { videoId, title, artist, thumbnail, duration, addedByName, isLocal }
  tempo: 1.0,
  isPlaying: false,
  lastCommandId: '',

  // YouTube IFrame & Companion Pop-out Player
  ytReady: false,
  ytPlayer: null,
  pendingYtVideoId: null,
  companionWindow: null,
  companionChannel: null,
  companionConnected: false,
  channelName: `stagevox-player-${Date.now().toString(36)}`,

  // Listeners
  unsubRoom: null,
  unsubQueue: null,
  unsubFavorites: null,
  unsubHostMics: null,

  // Mobile wireless mic controller
  mobileMic: null,
  mobileMicMuted: false,

  // Companion Local AI Helper (Demucs) & Chrome Extension bridge
  aiHelperConnected: false,
  aiHelperInfo: null,
  aiPollTimer: null,
  aiSyncTimer: null,
  aiPreRequested: new Set(),
  extInstalled: false,
  extCapturing: false,

  // Drag reorder state
  draggedItemId: null,
};

// ==================== DOM REFERENCES ====================
const dom = {
  hostView: document.getElementById('host-view'),
  remoteView: document.getElementById('remote-view'),
  btnAuth: document.getElementById('btn-auth'),
  btnOpenQr: document.getElementById('btn-open-qr'),
  btnJoinRoomOpen: document.getElementById('btn-join-room-open'),
  btnToggleView: document.getElementById('btn-toggle-view'),
  headerRoomLabel: document.getElementById('header-room-label'),
  headerRoomCode: document.getElementById('header-room-code'),
  roomStatusDot: document.getElementById('room-status-dot'),
  panelRoomCode: document.getElementById('panel-room-code'),

  authFallbackBanner: document.getElementById('auth-fallback-banner'),
  authFallbackText: document.getElementById('auth-fallback-text'),
  authStandaloneLink: document.getElementById('auth-standalone-link'),

  // Stage player
  stageEmpty: document.getElementById('stage-empty'),
  ytMainContainer: document.getElementById('yt-main-player'),
  captureMirrorVideo: document.getElementById('capture-mirror-video'),
  localMediaPlayer: document.getElementById('local-media-player'),
  nowPlayingTitle: document.getElementById('now-playing-title'),
  nowPlayingSub: document.getElementById('now-playing-sub'),
  nowPlayingBadge: document.getElementById('now-playing-badge'),

  // Mixer
  engineBadge: document.getElementById('engine-badge'),
  dspHintBanner: document.getElementById('dsp-hint-banner'),
  dspHintText: document.getElementById('dsp-hint-text'),
  dspControlsGrid: document.getElementById('dsp-controls-grid'),
  btnConnectAi: document.getElementById('btn-connect-ai'),
  btnEnableDsp: document.getElementById('btn-enable-dsp'),
  btnDisableDsp: document.getElementById('btn-disable-dsp'),
  aiProgressBanner: document.getElementById('ai-progress-banner'),
  aiProgressText: document.getElementById('ai-progress-text'),
  aiProgressBar: document.getElementById('ai-progress-bar'),
  localFileInput: document.getElementById('local-file-input'),
  spectrumCanvas: document.getElementById('spectrum-canvas'),
  micCountBadge: document.getElementById('mic-count-badge'),
  connectedMicsList: document.getElementById('connected-mics-list'),
  hostMicVu: document.getElementById('host-mic-vu'),

  sliderVocal: document.getElementById('slider-vocal'),
  valVocal: document.getElementById('val-vocal'),
  sliderPitch: document.getElementById('slider-pitch'),
  valPitch: document.getElementById('val-pitch'),
  sliderTempo: document.getElementById('slider-tempo'),
  valTempo: document.getElementById('val-tempo'),
  sliderEqLow: document.getElementById('slider-eq-low'),
  valEqLow: document.getElementById('val-eq-low'),
  sliderEqMid: document.getElementById('slider-eq-mid'),
  valEqMid: document.getElementById('val-eq-mid'),
  sliderEqHigh: document.getElementById('slider-eq-high'),
  valEqHigh: document.getElementById('val-eq-high'),
  toggleNormalizer: document.getElementById('toggle-normalizer'),
  sliderMusicVol: document.getElementById('slider-music-vol'),
  valMusicVol: document.getElementById('val-music-vol'),
  sliderMicVol: document.getElementById('slider-mic-vol'),
  valMicVol: document.getElementById('val-mic-vol'),
  sliderMicEcho: document.getElementById('slider-mic-echo'),
  valMicEcho: document.getElementById('val-mic-echo'),

  // Search & lists
  searchForm: document.getElementById('search-form'),
  searchInput: document.getElementById('search-input'),
  toggleKaraokeMode: document.getElementById('toggle-karaoke-mode'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  searchResultsDrawer: document.getElementById('search-results-drawer'),
  searchStatusText: document.getElementById('search-status-text'),
  searchResultsList: document.getElementById('search-results-list'),
  queueCount: document.getElementById('queue-count'),
  favCount: document.getElementById('fav-count'),
  queueList: document.getElementById('queue-list'),
  favoritesList: document.getElementById('favorites-list'),

  // Remote view
  remoteSigninCard: document.getElementById('remote-signin-card'),
  remoteRoomCode: document.getElementById('remote-room-code'),
  remoteNowTitle: document.getElementById('remote-now-title'),
  remoteNowSub: document.getElementById('remote-now-sub'),
  remoteQueueCount: document.getElementById('remote-queue-count'),
  remoteQueueList: document.getElementById('remote-queue-list'),
  remoteSearchForm: document.getElementById('remote-search-form'),
  remoteSearchInput: document.getElementById('remote-search-input'),
  remoteToggleKaraoke: document.getElementById('remote-toggle-karaoke'),
  remoteSearchDrawer: document.getElementById('remote-search-drawer'),
  remoteSearchStatus: document.getElementById('remote-search-status'),
  remoteSearchList: document.getElementById('remote-search-list'),

  // Mobile mic
  btnMobileMicToggle: document.getElementById('btn-mobile-mic-toggle'),
  mobileMicBtnLabel: document.getElementById('mobile-mic-btn-label'),
  mobileMicStatus: document.getElementById('mobile-mic-status'),
  mobileMicControls: document.getElementById('mobile-mic-controls'),
  btnMobileMicMute: document.getElementById('btn-mobile-mic-mute'),
  btnMobileMicStop: document.getElementById('btn-mobile-mic-stop'),
  mobileMicVu: document.getElementById('mobile-mic-vu'),

  // Dialogs
  qrDialog: document.getElementById('qr-dialog'),
  qrImage: document.getElementById('qr-image'),
  dialogRoomCode: document.getElementById('dialog-room-code'),
  dialogRemoteUrl: document.getElementById('dialog-remote-url'),
  dspConnectDialog: document.getElementById('dsp-connect-dialog'),
  dspStep1Card: document.getElementById('dsp-step-1-card'),
  dspStep1Badge: document.getElementById('dsp-step-1-badge'),
  dspStep2Card: document.getElementById('dsp-step-2-card'),
  dspStep2Badge: document.getElementById('dsp-step-2-badge'),
  dspConnectError: document.getElementById('dsp-connect-error'),
  companionToolsDialog: document.getElementById('companion-tools-dialog'),
  toolsAiBadge: document.getElementById('tools-ai-badge'),
  toolsExtBadge: document.getElementById('tools-ext-badge'),
  authRequiredDialog: document.getElementById('auth-required-dialog'),
  authReqTitle: document.getElementById('auth-req-title'),
  authReqMessage: document.getElementById('auth-req-message'),
  authReqError: document.getElementById('auth-req-error'),
  btnAuthReqContinue: document.getElementById('btn-auth-req-continue'),
  joinRoomDialog: document.getElementById('join-room-dialog'),
  joinRoomForm: document.getElementById('join-room-form'),
  joinRoomInput: document.getElementById('join-room-input'),
};

// ==================== VIEW SWITCHING ====================
function updateViewMode() {
  if (appState.mode === 'remote') {
    dom.hostView.classList.add('hidden');
    dom.remoteView.classList.remove('hidden');
    dom.btnToggleView.classList.remove('hidden');
    dom.btnToggleView.textContent = 'กลับหน้าจอหลัก (Stage)';
    dom.remoteRoomCode.textContent = appState.roomCode || '------';
    if (!appState.user) {
      dom.remoteSigninCard.classList.remove('hidden');
    }
  } else {
    dom.remoteView.classList.add('hidden');
    dom.hostView.classList.remove('hidden');
    if (appState.roomCode) {
      dom.btnToggleView.classList.remove('hidden');
      dom.btnToggleView.textContent = 'โหมดรีโมตมือถือ';
    } else {
      dom.btnToggleView.classList.add('hidden');
    }
  }
  syncHostMicListener();
}

function updateRoomHeaderUI() {
  if (appState.roomCode) {
    dom.headerRoomLabel.textContent = 'QR ห้อง';
    dom.headerRoomCode.textContent = appState.roomCode;
    dom.headerRoomCode.classList.remove('hidden');
    dom.roomStatusDot.classList.add('live');
    dom.panelRoomCode.textContent = appState.roomCode;
    dom.remoteRoomCode.textContent = appState.roomCode;
  } else {
    dom.headerRoomLabel.textContent = 'เปิดห้อง QR';
    dom.headerRoomCode.classList.add('hidden');
    dom.roomStatusDot.classList.remove('live');
    dom.panelRoomCode.textContent = 'ยังไม่เปิดห้อง';
  }
  updateViewMode();
}

// ==================== AUTH FLOW ====================
const AUTH_REASONS = {
  qr: {
    title: 'สร้างห้อง QR Code ต้องลงชื่อเข้าใช้ก่อน',
    html: 'ฟีเจอร์ <strong>สร้างห้อง QR Code</strong> เพื่อให้เพื่อนสแกนจัดคิวเพลงและใช้มือถือเป็นไมโครโฟนไร้สาย จำเป็นต้องลงชื่อเข้าใช้ด้วย <strong>Google Account</strong> ก่อน เพื่อสร้างห้องส่วนตัวของคุณและซิงก์คิวเพลงข้ามอุปกรณ์แบบเรียลไทม์ครับ',
  },
  queue: {
    title: 'สร้างคิวเพลงคาราโอเกะต้องลงชื่อเข้าใช้ก่อน',
    html: 'การเพิ่มเพลงเข้าคิวคาราโอเกะที่ซิงก์กับห้องและอุปกรณ์อื่น จำเป็นต้องลงชื่อเข้าใช้ด้วย <strong>Google Account</strong> ก่อนครับ',
  },
  join: {
    title: 'เข้าห้องคาราโอเกะต้องลงชื่อเข้าใช้ก่อน',
    html: 'การเข้าร่วมห้องด้วยรหัสหรือสแกน QR Code เพื่อช่วยเพิ่มคิวเพลงและใช้ไมค์มือถือ จำเป็นต้องลงชื่อเข้าใช้ด้วย <strong>Google Account</strong> ก่อนครับ',
  },
  favorite: {
    title: 'บันทึกเพลงโปรดต้องลงชื่อเข้าใช้ก่อน',
    html: 'การบันทึก <strong>เพลงโปรดพร้อมคีย์เสียงและระดับเสียงไกด์ประจำตัว</strong> จำเป็นต้องลงชื่อเข้าใช้ด้วย <strong>Google Account</strong> ก่อนครับ',
  },
  mic: {
    title: 'เปิดไมโครโฟนไร้สายต้องลงชื่อเข้าใช้ก่อน',
    html: 'การเชื่อมต่อ <strong>ไมโครโฟนไร้สายจากมือถือ</strong> เข้าสู่ลำโพงของห้องคาราโอเกะ จำเป็นต้องลงชื่อเข้าใช้ด้วย <strong>Google Account</strong> ก่อนครับ',
  },
  default: {
    title: 'ต้องลงชื่อเข้าใช้ด้วย Google Account ก่อน',
    html: 'ฟีเจอร์นี้จำเป็นต้องลงชื่อเข้าใช้ด้วย <strong>Google Account</strong> ก่อนเพื่อบันทึกและซิงก์ข้อมูลห้องคาราโอเกะแบบเรียลไทม์ครับ',
  },
};

let pendingPostAuthAction = null;

function showAuthFallback(reason) {
  const url = getStandaloneUrl();
  dom.authStandaloneLink.href = url.toString();
  if (reason) dom.authFallbackText.textContent = reason;
  dom.authFallbackBanner.classList.remove('hidden');
}

function promptSignInThen(reasonKey, onSignedIn) {
  if (appState.user) {
    return Promise.resolve(onSignedIn?.(appState.user));
  }
  const info = AUTH_REASONS[reasonKey] || AUTH_REASONS.default;
  dom.authReqTitle.textContent = info.title;
  dom.authReqMessage.innerHTML = info.html;
  dom.authReqError.classList.add('hidden');
  dom.authReqError.textContent = '';
  pendingPostAuthAction = onSignedIn || null;
  dom.authRequiredDialog.showModal();
  return Promise.resolve(null);
}

async function performGoogleSignInDirect() {
  try {
    const user = await ensureSignedIn();
    if (user) {
      dom.authFallbackBanner.classList.add('hidden');
      dom.authReqError.classList.add('hidden');
      showToast(`ลงชื่อเข้าใช้แล้ว: ${user.displayName || 'พร้อมใช้งาน'}`, 'success');
    }
    return user;
  } catch (err) {
    const code = err?.code || '';
    const msg =
      code === 'auth/popup-blocked'
        ? 'เบราว์เซอร์บล็อกหน้าต่างลงชื่อเข้าใช้ กรุณาอนุญาต Pop-up หรือกด "Open in Browser to Sign In" ด้านบน'
        : code === 'auth/popup-closed-by-user'
          ? 'คุณปิดหน้าต่างลงชื่อเข้าใช้ก่อนเสร็จสิ้น กดปุ่มเพื่อลองใหม่ได้ครับ'
          : 'ไม่สามารถลงชื่อเข้าใช้ได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง';

    if (
      isEmbeddedPreview() ||
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      showAuthFallback(msg);
    }
    dom.authReqError.textContent = msg;
    dom.authReqError.classList.remove('hidden');
    showToast(msg, 'error');
    return null;
  }
}

async function requireAuthForAction(reasonKey = 'default') {
  if (appState.user) return appState.user;
  promptSignInThen(reasonKey, null);
  return null;
}

function detachFirestoreListeners() {
  appState.unsubRoom?.();
  appState.unsubRoom = null;
  appState.unsubQueue?.();
  appState.unsubQueue = null;
  appState.unsubFavorites?.();
  appState.unsubFavorites = null;
  appState.unsubHostMics?.();
  appState.unsubHostMics = null;
}

onAuthStateChanged(auth, async (user) => {
  appState.user = user;
  detachFirestoreListeners();

  if (user) {
    dom.btnAuth.textContent = `${(user.displayName || 'บัญชี').split(' ')[0]} • ออก`;
    dom.btnAuth.classList.remove('btn-primary');
    dom.btnAuth.classList.add('btn-secondary');
    dom.authFallbackBanner.classList.add('hidden');
    dom.remoteSigninCard.classList.add('hidden');

    subscribeFavorites(user.uid);

    if (appState.roomCode) {
      await attachToRoom(appState.roomCode);
    }
  } else {
    dom.btnAuth.textContent = 'Sign in with Google';
    dom.btnAuth.classList.remove('btn-secondary');
    dom.btnAuth.classList.add('btn-primary');
    if (appState.mode === 'remote') {
      dom.remoteSigninCard.classList.remove('hidden');
    }
    appState.favorites = [];
    appState.queue = [];
    appState.roomData = null;
    renderQueue();
    renderFavorites();
  }
});

// ==================== FIRESTORE ROOM & QUEUE SYNC ====================
async function ensureHostRoom() {
  const user = await requireAuthForAction();
  if (!user) return null;

  if (appState.roomCode && appState.roomData?.ownerId === user.uid) {
    return appState.roomCode;
  }

  const code = generateRoomCode();
  const nowIso = new Date().toISOString();
  const roomRef = doc(db, 'rooms', code);

  try {
    await setDoc(roomRef, {
      ownerId: user.uid,
      hostName: String(user.displayName || 'Host').slice(0, 80),
      roomCode: code,
      title: `ห้องคาราโอเกะของ ${String(user.displayName || 'Host').slice(0, 40)}`,
      isActive: true,
      memberIds: [user.uid],
      currentVideoId: appState.currentTrack?.videoId || '',
      currentTitle: appState.currentTrack?.title || '',
      currentArtist: appState.currentTrack?.artist || '',
      currentThumbnail: appState.currentTrack?.thumbnail || '',
      currentAddedBy: appState.currentTrack?.addedByName || '',
      isPlaying: appState.isPlaying,
      tempo: appState.tempo,
      lastCommand: 'none',
      lastCommandId: '',
      lastCommandBy: user.uid,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `rooms/${code}`);
  }

  appState.roomCode = code;
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('room', code);
  nextUrl.searchParams.delete('mode');
  window.history.replaceState({}, '', nextUrl.toString());

  await attachToRoom(code);
  showToast(`สร้างห้องคาราโอเกะ ${code} เรียบร้อย`, 'success');
  return code;
}

async function attachToRoom(roomCode) {
  if (!appState.user || !roomCode) return;

  appState.unsubRoom?.();
  appState.unsubQueue?.();
  appState.unsubHostMics?.();

  const roomRef = doc(db, 'rooms', roomCode);
  try {
    const snap = await getDoc(roomRef);
    if (!snap.exists()) {
      showToast(`ไม่พบห้องรหัส ${roomCode}`, 'error');
      return;
    }
    const data = snap.data();
    appState.roomData = data;
    appState.lastCommandId = String(data.lastCommandId || '');

    // Self-join active room memberIds if joining via QR / 6-char room code
    const members = Array.isArray(data.memberIds) ? data.memberIds : [];
    if (
      data.ownerId !== appState.user.uid &&
      !members.includes(appState.user.uid) &&
      data.isActive
    ) {
      await updateDoc(roomRef, {
        memberIds: arrayUnion(appState.user.uid),
        updatedAt: new Date().toISOString(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `rooms/${roomCode}`);
    return;
  }

  appState.roomCode = roomCode;
  updateRoomHeaderUI();

  // Live room metadata listener
  appState.unsubRoom = onSnapshot(
    roomRef,
    (snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      appState.roomData = data;

      // Sync remote now-playing card
      dom.remoteNowTitle.textContent = data.currentTitle || 'ยังไม่มีเพลงกำลังเล่น';
      dom.remoteNowSub.textContent = data.currentArtist
        ? `${data.currentArtist}${data.currentAddedBy ? ` • ขอโดย ${data.currentAddedBy}` : ''}`
        : 'ค้นหาเพลงด้านล่างเพื่อส่งขึ้นจอหลัก';

      // If we are the host stage, honor remote Skip / Replay triggers from room members
      if (
        appState.mode === 'host' &&
        data.ownerId === appState.user?.uid &&
        data.lastCommandId &&
        data.lastCommandId !== appState.lastCommandId
      ) {
        appState.lastCommandId = String(data.lastCommandId);
        if (data.lastCommand === 'skip') {
          playNextFromQueue();
        } else if (data.lastCommand === 'replay') {
          replayCurrentTrack();
        }
      }
    },
    (err) => handleFirestoreError(err, OperationType.GET, `rooms/${roomCode}`)
  );

  // Live queue listener (single-field filter + client-side sort; no composite index needed)
  const qQueue = query(
    collection(db, 'queueItems'),
    where('roomId', '==', roomCode),
    limit(100)
  );

  appState.unsubQueue = onSnapshot(
    qQueue,
    (snap) => {
      appState.queue = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((item) => item.status === 'queued')
        .sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
      renderQueue();
      syncNextMetaToCompanion();
      preQueueNextSongsForAi();

      // Auto-start first song if host stage is idle and a song arrives
      if (
        appState.mode === 'host' &&
        !appState.currentTrack &&
        appState.queue.length > 0 &&
        appState.roomData?.ownerId === appState.user?.uid
      ) {
        playNextFromQueue();
      }
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'queueItems')
  );

  syncHostMicListener();
}

function syncHostMicListener() {
  appState.unsubHostMics?.();
  appState.unsubHostMics = null;

  // CRITICAL: Only the Host Stage device (mode === 'host') answers incoming WebRTC phone mics.
  // A phone in Remote mode signed into the same Google Account MUST NEVER answer its own offer!
  if (
    appState.mode !== 'host' ||
    !appState.roomCode ||
    !appState.user ||
    appState.roomData?.ownerId !== appState.user.uid
  ) {
    return;
  }

  appState.unsubHostMics = watchRoomMics({
    db,
    roomId: appState.roomCode,
    hostUid: appState.user.uid,
    onMicStream: async (signalId, stream, label) => {
      try {
        const isRunning = await audioEngine.addMicStream(signalId, stream, label);
        if (isRunning) {
          showToast(`ไมค์ไร้สายเชื่อมต่อออกลำโพงเครื่องนี้แล้ว: ${label}`, 'success');
        } else {
          showToast(
            `ไมค์ไร้สายเชื่อมต่อแล้ว (${label}) — คลิกที่หน้าจอคอมพิวเตอร์ 1 ครั้งเพื่อเปิดเสียงไมค์ออกลำโพง`,
            'error'
          );
        }
      } catch (err) {
        console.error('Failed attaching mic stream:', err);
      }
    },
    onMicRemoved: (signalId) => {
      audioEngine.removeMicStream(signalId);
    },
  });
}

// Unlock Web Audio context on first interaction in Host Stage mode so incoming mobile mics play immediately
window.addEventListener(
  'pointerdown',
  () => {
    if (appState.mode === 'host') {
      audioEngine.ensureContext().catch(() => {});
    }
  },
  { passive: true }
);

function subscribeFavorites(uid) {
  appState.unsubFavorites?.();
  const qFav = query(
    collection(db, 'savedSongs'),
    where('ownerId', '==', uid),
    limit(100)
  );
  appState.unsubFavorites = onSnapshot(
    qFav,
    (snap) => {
      appState.favorites = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      renderFavorites();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'savedSongs')
  );
}

async function addSongToQueue(track, { playNext = false } = {}) {
  if (!appState.user) {
    promptSignInThen('queue', () => addSongToQueue(track, { playNext }));
    return;
  }
  const user = appState.user;

  let roomCode = appState.roomCode;
  if (!roomCode) {
    roomCode = await ensureHostRoom();
    if (!roomCode) return;
  }

  const roomOwnerId = appState.roomData?.ownerId || user.uid;
  let orderVal = Date.now();
  if (playNext && appState.queue.length > 0) {
    orderVal = Number(appState.queue[0].order) - 1000;
  }

  try {
    await addDoc(collection(db, 'queueItems'), {
      roomId: roomCode,
      roomOwnerId,
      videoId: String(track.videoId).slice(0, 20),
      title: String(track.title || 'Untitled').slice(0, 200),
      artist: String(track.artist || 'YouTube').slice(0, 120),
      duration: String(track.duration || '--:--').slice(0, 20),
      thumbnail: String(
        track.thumbnail || `https://i.ytimg.com/vi/${track.videoId}/hqdefault.jpg`
      ).slice(0, 300),
      addedByUid: user.uid,
      addedByName: String(user.displayName || 'Singer').slice(0, 80),
      order: orderVal,
      status: 'queued',
      createdAt: new Date().toISOString(),
    });
    showToast(
      playNext ? `แทรกคิวบนสุดแล้ว: ${track.title}` : `เพิ่มลงคิวแล้ว: ${track.title}`,
      'success'
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'queueItems');
  }
}

async function removeQueueItem(itemId) {
  try {
    await deleteDoc(doc(db, 'queueItems', itemId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `queueItems/${itemId}`);
  }
}

async function moveQueueItemToTop(item) {
  if (!appState.queue.length || appState.queue[0].id === item.id) return;
  const newOrder = Number(appState.queue[0].order) - 1000;
  try {
    await updateDoc(doc(db, 'queueItems', item.id), { order: newOrder });
    showToast(`ลัดคิวขึ้นลำดับแรก: ${item.title}`, 'success');
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `queueItems/${item.id}`);
  }
}

async function reorderQueueItems(fromIndex, toIndex) {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
  if (fromIndex >= appState.queue.length || toIndex >= appState.queue.length) return;

  const list = [...appState.queue];
  const [moved] = list.splice(fromIndex, 1);
  list.splice(toIndex, 0, moved);

  const base = Date.now();
  const batch = writeBatch(db);
  list.forEach((item, idx) => {
    batch.update(doc(db, 'queueItems', item.id), { order: base + idx * 1000 });
  });
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'queueItems');
  }
}

async function clearQueue() {
  if (!appState.queue.length) return;
  const user = await requireAuthForAction();
  if (!user) return;
  const isOwner = appState.roomData?.ownerId === user.uid;
  const deletable = appState.queue.filter(
    (item) => isOwner || item.addedByUid === user.uid
  );
  if (!deletable.length) {
    showToast('คุณสามารถลบได้เฉพาะเพลงที่เพิ่มเอง หรือให้เจ้าของห้องล้างคิว', 'error');
    return;
  }
  const batch = writeBatch(db);
  deletable.forEach((item) => batch.delete(doc(db, 'queueItems', item.id)));
  try {
    await batch.commit();
    showToast('ล้างคิวเพลงเรียบร้อย', 'success');
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, 'queueItems');
  }
}

async function saveTrackToFavorites(track) {
  if (!track?.videoId) return;
  if (!appState.user) {
    promptSignInThen('favorite', () => saveTrackToFavorites(track));
    return;
  }
  const user = appState.user;

  const existing = appState.favorites.find((f) => f.videoId === track.videoId);
  if (existing) {
    showToast('เพลงนี้อยู่ในรายการโปรดแล้ว');
    return;
  }

  try {
    await addDoc(collection(db, 'savedSongs'), {
      ownerId: user.uid,
      videoId: String(track.videoId).slice(0, 20),
      title: String(track.title || 'Untitled').slice(0, 200),
      artist: String(track.artist || 'YouTube').slice(0, 120),
      duration: String(track.duration || '--:--').slice(0, 20),
      thumbnail: String(
        track.thumbnail || `https://i.ytimg.com/vi/${track.videoId}/hqdefault.jpg`
      ).slice(0, 300),
      preferredPitch: Number(audioEngine.state.semitones || 0),
      preferredVocalLevel: Number(audioEngine.state.vocalLevel ?? 100),
      createdAt: new Date().toISOString(),
    });
    showToast(`บันทึกเพลงโปรดแล้ว: ${track.title}`, 'success');
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, 'savedSongs');
  }
}

async function deleteFavorite(favId) {
  try {
    await deleteDoc(doc(db, 'savedSongs', favId));
    showToast('ลบออกจากเพลงโปรดแล้ว');
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `savedSongs/${favId}`);
  }
}

async function updateRoomNowPlaying(track) {
  if (!appState.roomCode || !appState.user) return;
  if (appState.roomData?.ownerId !== appState.user.uid) return;
  try {
    await updateDoc(doc(db, 'rooms', appState.roomCode), {
      currentVideoId: track?.videoId || '',
      currentTitle: track?.title || '',
      currentArtist: track?.artist || '',
      currentThumbnail: track?.thumbnail || '',
      currentAddedBy: track?.addedByName || '',
      isPlaying: Boolean(track),
      tempo: appState.tempo,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.warn('Could not sync now-playing state:', err);
  }
}

// ==================== PLAYBACK ENGINE (YOUTUBE + COMPANION TAB + LOCAL FILE) ====================
function loadYouTubeApi() {
  if (window.YT?.Player) {
    initMainYouTubePlayer();
    return;
  }
  window.onYouTubeIframeAPIReady = () => {
    initMainYouTubePlayer();
  };
  const script = document.createElement('script');
  script.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(script);
}

function initMainYouTubePlayer() {
  if (appState.ytPlayer) return;
  appState.ytPlayer = new window.YT.Player('yt-main-player', {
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
        appState.ytReady = true;
        if (appState.pendingYtVideoId) {
          const vid = appState.pendingYtVideoId;
          appState.pendingYtVideoId = null;
          appState.ytPlayer.loadVideoById(vid);
        }
      },
      onStateChange: (e) => {
        // 0 = ended, 1 = playing, 2 = paused
        if (e.data === 1) appState.isPlaying = true;
        if (e.data === 2) appState.isPlaying = false;
        if (e.data === 0 && !appState.companionConnected) {
          playNextFromQueue();
        }
      },
      onError: () => {
        showToast('วิดีโอนี้ไม่อนุญาตให้เล่นแบบฝัง ระบบจะข้ามไปเพลงถัดไป', 'error');
        setTimeout(() => playNextFromQueue(), 1600);
      },
    },
  });
}

function updateDspWizardUI() {
  const tabOpen = Boolean(
    appState.companionConnected ||
      (appState.companionWindow && !appState.companionWindow.closed)
  );
  dom.dspStep1Card.classList.toggle('done', tabOpen);
  dom.dspStep1Badge.textContent = tabOpen ? '✓ เปิดแท็บแล้ว' : 'ยังไม่เปิด';
  dom.dspStep1Badge.classList.toggle('active', tabOpen);

  const active = audioEngine.getStatus().active;
  dom.dspStep2Card.classList.toggle('done', active);
  dom.dspStep2Badge.textContent = active ? '✓ เชื่อมต่อเสียงแล้ว' : 'รอเชื่อมต่อ';
  dom.dspStep2Badge.classList.toggle('active', active);
}

function setupCompanionChannel() {
  if (appState.companionChannel) return;
  appState.companionChannel = new BroadcastChannel(appState.channelName);
  appState.companionChannel.onmessage = (event) => {
    const msg = event.data || {};
    if (msg.type === 'PLAYER_OPENED' || msg.type === 'PLAYER_READY' || msg.type === 'PONG') {
      appState.companionConnected = true;
      updateDspWizardUI();
      if (msg.type === 'PLAYER_READY' && appState.currentTrack?.videoId && !appState.currentTrack.isLocal) {
        let startSec = 0;
        if (appState.ytReady && appState.ytPlayer?.getCurrentTime) {
          try {
            startSec = Math.floor(appState.ytPlayer.getCurrentTime() || 0);
          } catch {}
        }
        sendToCompanion('LOAD_VIDEO', {
          videoId: appState.currentTrack.videoId,
          startSeconds: startSec,
          title: appState.currentTrack.title,
          nextTitle: appState.queue[0]?.title || '',
          tempo: appState.tempo,
        });
      }
    } else if (msg.type === 'STATE_CHANGE') {
      if (msg.state === 1) appState.isPlaying = true;
      if (msg.state === 2) appState.isPlaying = false;
      if (msg.state === 0) playNextFromQueue();
    } else if (msg.type === 'PLAYER_CLOSED') {
      appState.companionConnected = false;
      appState.companionWindow = null;
      updateDspWizardUI();
    }
  };
}

function sendToCompanion(type, payload = {}) {
  if (!appState.companionChannel) return;
  appState.companionChannel.postMessage({ type, ...payload });
}

function syncNextMetaToCompanion() {
  if (!appState.companionConnected) return;
  sendToCompanion('NEXT_META', { nextTitle: appState.queue[0]?.title || '' });
}

function openCompanionPlayerWindow() {
  setupCompanionChannel();
  let startSec = 0;
  if (appState.ytReady && appState.ytPlayer?.getCurrentTime) {
    try {
      startSec = Math.floor(appState.ytPlayer.getCurrentTime() || 0);
    } catch {}
  }

  const params = new URLSearchParams({
    ch: appState.channelName,
    room: appState.roomCode || '',
    v: appState.currentTrack?.isLocal ? '' : appState.currentTrack?.videoId || '',
    t: String(startSec),
    title: appState.currentTrack?.title || '',
  });

  // Open as a standard browser tab (no popup features) so Chrome's Tab Audio picker always lists it!
  const win = window.open(`/player.html?${params.toString()}`, 'stagevox_player_tab');
  if (!win) {
    showToast('กรุณาอนุญาต Pop-up เพื่อเปิดแท็บ StageVox Player', 'error');
    return null;
  }
  appState.companionWindow = win;
  appState.companionConnected = true;

  // Pause main embedded iframe so there is no double audio
  if (appState.ytReady && appState.ytPlayer?.pauseVideo) {
    try {
      appState.ytPlayer.pauseVideo();
    } catch {}
  }
  updateDspWizardUI();
  return win;
}

// ==================== LOCAL AI HELPER & CHROME EXTENSION SYNC ====================
let extBridge = null;

function pushParamsToExtension(partial) {
  if (appState.extCapturing && extBridge) {
    extBridge.sendParams(partial);
  }
}

function updateCompanionBadges() {
  if (appState.aiHelperConnected) {
    const dev = (appState.aiHelperInfo?.device || 'cpu').toUpperCase();
    dom.toolsAiBadge.textContent = `✓ เชื่อมต่อแล้ว (${dev})`;
    dom.toolsAiBadge.classList.add('active');
    dom.btnConnectAi.textContent = `AI 99% พร้อม (${dev})`;
    dom.btnConnectAi.classList.remove('btn-primary');
    dom.btnConnectAi.classList.add('btn-emerald');
  } else {
    dom.toolsAiBadge.textContent = 'ยังไม่เชื่อมต่อ';
    dom.toolsAiBadge.classList.remove('active');
    dom.btnConnectAi.textContent = 'เชื่อม AI ตัดเสียง 99%';
    dom.btnConnectAi.classList.remove('btn-emerald');
    dom.btnConnectAi.classList.add('btn-primary');
  }

  if (appState.extCapturing) {
    dom.toolsExtBadge.textContent = '✓ กำลังประมวลผลหน้าเดียว';
    dom.toolsExtBadge.classList.add('active');
  } else if (appState.extInstalled) {
    dom.toolsExtBadge.textContent = '✓ ติดตั้งแล้ว (คลิกไอคอน Chrome)';
    dom.toolsExtBadge.classList.add('active');
  } else {
    dom.toolsExtBadge.textContent = 'ยังไม่ตรวจพบ';
    dom.toolsExtBadge.classList.remove('active');
  }
}

async function connectLocalAiHelper(silent = false) {
  const res = await probeAiHelper(silent ? 1400 : 2500);
  appState.aiHelperConnected = Boolean(res.connected);
  appState.aiHelperInfo = res.connected ? res : null;
  updateCompanionBadges();

  if (res.connected) {
    if (!silent) {
      showToast(
        `เชื่อมต่อ Local AI Helper สำเร็จ (${String(res.device || 'cpu').toUpperCase()} • ${res.model})`,
        'success'
      );
    }
    preQueueNextSongsForAi();
    if (appState.currentTrack?.videoId && !appState.currentTrack.isLocal) {
      prepareAiStemsForTrack(appState.currentTrack);
    }
    return true;
  }

  if (!silent) {
    showToast(
      'ยังไม่พบ Local AI Helper บนเครื่อง (http://127.0.0.1:8765) — ดูวิธีรันในหน้าต่างตัวช่วยได้เลย',
      'error'
    );
    dom.companionToolsDialog.showModal();
  }
  return false;
}

function preQueueNextSongsForAi() {
  if (!appState.aiHelperConnected || appState.mode !== 'host') return;
  const upcoming = appState.queue.slice(0, 2);
  upcoming.forEach((item) => {
    if (!item?.videoId || appState.aiPreRequested.has(item.videoId)) return;
    appState.aiPreRequested.add(item.videoId);
    requestAiSeparate(item.videoId, false).catch(() => {
      appState.aiPreRequested.delete(item.videoId);
    });
  });
}

function clearAiTrackTimers() {
  if (appState.aiPollTimer) {
    clearInterval(appState.aiPollTimer);
    appState.aiPollTimer = null;
  }
  if (appState.aiSyncTimer) {
    clearInterval(appState.aiSyncTimer);
    appState.aiSyncTimer = null;
  }
}

async function prepareAiStemsForTrack(track) {
  clearAiTrackTimers();
  audioEngine.stopAiStems();
  if (appState.ytReady && appState.ytPlayer?.unMute) {
    try {
      appState.ytPlayer.unMute();
    } catch {}
  }

  if (!appState.aiHelperConnected || !track?.videoId || track.isLocal) {
    dom.aiProgressBanner.classList.add('hidden');
    return;
  }

  const targetVideoId = track.videoId;
  dom.aiProgressBanner.classList.remove('hidden');
  dom.aiProgressText.textContent = 'AI Demucs กำลังเตรียมแยกเสียงร้อง 100%...';
  dom.aiProgressBar.value = 10;

  try {
    await requestAiSeparate(targetVideoId, true);
  } catch {
    dom.aiProgressBanner.classList.add('hidden');
    return;
  }

  const pollOnce = async () => {
    if (appState.currentTrack?.videoId !== targetVideoId) {
      clearAiTrackTimers();
      return;
    }
    try {
      const st = await getAiStatus(targetVideoId);
      dom.aiProgressBar.value = Number(st.progress || 0);
      dom.aiProgressText.textContent = st.message || 'AI กำลังแยกเสียงร้อง...';

      if (st.status === 'ready') {
        clearInterval(appState.aiPollTimer);
        appState.aiPollTimer = null;

        let currentSec = 0;
        if (appState.ytReady && appState.ytPlayer?.getCurrentTime) {
          try {
            currentSec = Number(appState.ytPlayer.getCurrentTime() || 0);
          } catch {}
        }

        const { instUrl, vocalUrl } = getAiStemUrls(targetVideoId);
        // Mute YouTube video on THIS SAME PAGE and play true AI 2-stems locked to video!
        if (appState.ytReady && appState.ytPlayer?.mute) {
          try {
            appState.ytPlayer.mute();
          } catch {}
        }

        await audioEngine.loadAiStems(
          targetVideoId,
          instUrl,
          vocalUrl,
          currentSec,
          appState.tempo
        );
        setVocalLevel(
          typeof track.preferredVocalLevel === 'number' ? track.preferredVocalLevel : 0
        );

        dom.aiProgressText.textContent =
          '✓ AI Demucs ทำงานอยู่ (หน้าเดียว): ดนตรีเต็ม 100% แยกแทร็กเสียงร้องอิสระ';
        dom.aiProgressBar.value = 100;

        // Keep AI 2-stems tightly synced with the muted YouTube video
        appState.aiSyncTimer = setInterval(() => {
          if (appState.currentTrack?.videoId !== targetVideoId) {
            clearAiTrackTimers();
            return;
          }
          if (appState.ytReady && appState.ytPlayer?.getCurrentTime) {
            try {
              const t = Number(appState.ytPlayer.getCurrentTime() || 0);
              const ytState = appState.ytPlayer.getPlayerState?.();
              const playing = ytState === 1;
              audioEngine.syncAiPlayback(t, playing, appState.tempo);
            } catch {}
          }
        }, 350);

        showToast('AI แยกเสียงร้องเสร็จแล้ว! ดนตรีเต็ม 100% ร้องได้เลย', 'success');
      } else if (st.status === 'error') {
        clearInterval(appState.aiPollTimer);
        appState.aiPollTimer = null;
        dom.aiProgressText.textContent = `AI แยกเสียงไม่สำเร็จ: ${st.error || 'เกิดข้อผิดพลาด'}`;
      }
    } catch {
      // Transient local poll error
    }
  };

  await pollOnce();
  if (appState.currentTrack?.videoId === targetVideoId && audioEngine.sourceType !== 'ai') {
    appState.aiPollTimer = setInterval(pollOnce, 1200);
  }
}

function startTrackOnStage(track) {
  appState.currentTrack = track;
  clearAiTrackTimers();
  audioEngine.stopAiStems();
  dom.aiProgressBanner.classList.add('hidden');

  dom.stageEmpty.classList.add('hidden');
  dom.nowPlayingTitle.textContent = track.title || 'Untitled';
  dom.nowPlayingSub.textContent = `${track.artist || 'YouTube'}${
    track.addedByName ? ` • ขอโดย ${track.addedByName}` : ''
  }`;
  dom.nowPlayingBadge.textContent = track.isLocal ? 'LOCAL FILE STUDIO' : 'NOW PLAYING';

  if (track.isLocal) {
    dom.localMediaPlayer.classList.remove('hidden');
    dom.captureMirrorVideo.classList.add('hidden');
    if (appState.ytReady && appState.ytPlayer?.pauseVideo) {
      try {
        appState.ytPlayer.pauseVideo();
      } catch {}
    }
    return;
  }

  dom.localMediaPlayer.pause();
  dom.localMediaPlayer.classList.add('hidden');

  // Apply preferred key/vocal guide if coming from favorites
  if (typeof track.preferredPitch === 'number') {
    setPitchSemitones(track.preferredPitch);
  }
  if (typeof track.preferredVocalLevel === 'number') {
    setVocalLevel(track.preferredVocalLevel);
  }

  if (appState.companionConnected && appState.companionWindow && !appState.companionWindow.closed) {
    sendToCompanion('LOAD_VIDEO', {
      videoId: track.videoId,
      title: track.title,
      nextTitle: appState.queue[0]?.title || '',
      tempo: appState.tempo,
    });
  } else if (appState.ytReady && appState.ytPlayer) {
    try {
      appState.ytPlayer.unMute();
    } catch {}
    appState.ytPlayer.loadVideoById(track.videoId);
    try {
      appState.ytPlayer.setPlaybackRate(appState.tempo);
    } catch {}
  } else {
    appState.pendingYtVideoId = track.videoId;
  }

  appState.isPlaying = true;
  updateRoomNowPlaying(track);

  // If Local AI Helper is connected, automatically separate & switch to true 2-stem AI audio!
  if (appState.aiHelperConnected && !appState.companionConnected) {
    prepareAiStemsForTrack(track);
    preQueueNextSongsForAi();
  }
}

async function playNextFromQueue() {
  if (appState.queue.length === 0) {
    showToast('ไม่มีเพลงถัดไปในคิวแล้ว เพิ่มเพลงใหม่ได้เลย');
    return;
  }

  const nextItem = appState.queue[0];
  startTrackOnStage(nextItem);

  // Mark item as played/removed from queue
  try {
    await deleteDoc(doc(db, 'queueItems', nextItem.id));
  } catch (err) {
    console.warn('Could not pop played queue item:', err);
  }
}

function togglePlayPause() {
  if (!appState.currentTrack) return;
  if (appState.currentTrack.isLocal) {
    if (dom.localMediaPlayer.paused) {
      dom.localMediaPlayer.play();
    } else {
      dom.localMediaPlayer.pause();
    }
    return;
  }

  if (appState.companionConnected) {
    sendToCompanion(appState.isPlaying ? 'PAUSE' : 'PLAY');
    appState.isPlaying = !appState.isPlaying;
    return;
  }

  if (appState.ytReady && appState.ytPlayer) {
    if (appState.isPlaying) {
      appState.ytPlayer.pauseVideo();
      audioEngine.syncAiPlayback(null, false, appState.tempo);
    } else {
      appState.ytPlayer.playVideo();
      audioEngine.syncAiPlayback(
        appState.ytPlayer.getCurrentTime?.() || 0,
        true,
        appState.tempo
      );
    }
  }
}

function replayCurrentTrack() {
  if (!appState.currentTrack) return;
  if (appState.currentTrack.isLocal) {
    dom.localMediaPlayer.currentTime = 0;
    dom.localMediaPlayer.play();
    return;
  }
  if (appState.companionConnected) {
    sendToCompanion('REPLAY');
    return;
  }
  if (appState.ytReady && appState.ytPlayer) {
    appState.ytPlayer.seekTo(0, true);
    appState.ytPlayer.playVideo();
    audioEngine.seekAiStems(0);
  }
}

// ==================== AUDIO ENGINE ACTIVATION & CONTROLS ====================
let lastStandbyWarnTs = 0;

function warnIfDspStandby(openWizard = false) {
  if (audioEngine.getStatus().active) return false;
  if (openWizard) {
    if (appState.extInstalled) {
      showToast(
        'ตรวจพบ StageVox Chrome Extension แล้ว! คลิกไอคอน SV มุมขวาบนของ Chrome เพื่อเปิดตัดเสียงร้องบนหน้านี้ทันที',
        'success'
      );
    } else {
      openDspConnectWizard();
    }
    return true;
  }
  const now = Date.now();
  if (now - lastStandbyWarnTs > 3500) {
    lastStandbyWarnTs = now;
    showToast(
      appState.extInstalled
        ? 'คลิกไอคอน StageVox Chrome Extension มุมขวาบนเพื่อเปิดตัดเสียงหน้าเดียว หรือกด "เชื่อม AI ตัดเสียง 99%"'
        : 'กรุณากด "เชื่อม AI ตัดเสียง 99%" หรือ "ตัดเสียงบนเว็บ" ด้านบนก่อนครับ',
      'error'
    );
  }
  return true;
}

function openDspConnectWizard() {
  dom.dspConnectError.classList.add('hidden');
  dom.dspConnectError.textContent = '';
  if (appState.companionChannel) {
    sendToCompanion('PING');
  }
  updateDspWizardUI();
  if (!dom.dspConnectDialog.open) {
    dom.dspConnectDialog.showModal();
  }
}

async function runDspStep2Capture() {
  dom.dspConnectError.classList.add('hidden');
  dom.dspConnectError.textContent = '';

  if (!navigator.mediaDevices?.getDisplayMedia) {
    const msg =
      'เบราว์เซอร์นี้ไม่รองรับการดึงเสียงแท็บ (เช่น Safari หรือมือถือ) กรุณาใช้ Chrome หรือ Edge บนคอมพิวเตอร์ หรือเลือกไฟล์ MP3/MP4 จากเครื่องแทนครับ';
    dom.dspConnectError.textContent = msg;
    dom.dspConnectError.classList.remove('hidden');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
      selfBrowserSurface: 'exclude',
      suppressLocalAudioPlayback: true,
      surfaceSwitching: 'include',
    });

    await audioEngine.activateTabCapture(stream);

    // Mirror captured video silently inside main stage so single-screen users can sing here too
    dom.captureMirrorVideo.srcObject = stream;
    dom.captureMirrorVideo.classList.remove('hidden');
    dom.captureMirrorVideo.play().catch(() => {});
    dom.stageEmpty.classList.add('hidden');

    if (appState.ytReady && appState.ytPlayer?.pauseVideo) {
      try {
        appState.ytPlayer.pauseVideo();
      } catch {}
    }

    // Automatically switch to 0% vocal cut (Ultra STFT) so user immediately hears maximum vocal removal
    setVocalLevel(0);
    updateDspWizardUI();
    if (dom.dspConnectDialog.open) {
      dom.dspConnectDialog.close();
    }
    showToast(
      'เชื่อมต่อระบบตัดเสียงร้อง STFT สำเร็จ! ปรับเสียงไกด์ คีย์เพลง และ EQ ได้เลย',
      'success'
    );
  } catch (err) {
    const msg =
      err?.name === 'NotAllowedError'
        ? 'คุณยกเลิกการเลือกแท็บ หรือไม่ได้อนุญาตแชร์เสียง กรุณากดขั้นตอนที่ 2 อีกครั้ง แล้วเลือกแท็บ "🎵 StageVox Player" พร้อมติ๊ก "Share tab audio"'
        : err?.message || 'ไม่สามารถเชื่อมต่อสัญญาณเสียงจากแท็บได้ กรุณาลองอีกครั้ง';
    dom.dspConnectError.textContent = msg;
    dom.dspConnectError.classList.remove('hidden');
  }
}

function setVocalLevel(val) {
  const clamped = Math.max(0, Math.min(100, Number(val)));
  dom.sliderVocal.value = String(clamped);
  dom.valVocal.textContent = `${clamped}%`;
  audioEngine.setParam('vocalLevel', clamped);
  pushParamsToExtension({ vocalLevel: clamped });

  document.querySelectorAll('[data-vocal]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.vocal) === clamped);
  });
}

function setPitchSemitones(val) {
  const clamped = Math.max(-6, Math.min(6, Number(val)));
  dom.sliderPitch.value = String(clamped);
  dom.valPitch.textContent = `${clamped > 0 ? '+' : ''}${clamped} st`;
  audioEngine.setParam('semitones', clamped);
  pushParamsToExtension({ semitones: clamped });
}

function setTempoRate(rate) {
  const clamped = Math.max(0.75, Math.min(1.25, Number(rate)));
  appState.tempo = clamped;
  dom.sliderTempo.value = String(clamped);
  dom.valTempo.textContent = `${clamped.toFixed(2)}x`;

  document.querySelectorAll('[data-tempo]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.tempo) - clamped) < 0.01);
  });

  if (appState.currentTrack?.isLocal) {
    dom.localMediaPlayer.playbackRate = clamped;
  } else if (appState.companionConnected) {
    sendToCompanion('SET_RATE', { rate: clamped });
  } else if (appState.ytReady && appState.ytPlayer?.setPlaybackRate) {
    try {
      appState.ytPlayer.setPlaybackRate(clamped);
    } catch {}
    audioEngine.syncAiPlayback(null, appState.isPlaying, clamped);
  }
}

function setEqValues(low, mid, high, presetName = null) {
  dom.sliderEqLow.value = String(low);
  dom.sliderEqMid.value = String(mid);
  dom.sliderEqHigh.value = String(high);
  dom.valEqLow.textContent = `${low > 0 ? '+' : ''}${low} dB`;
  dom.valEqMid.textContent = `${mid > 0 ? '+' : ''}${mid} dB`;
  dom.valEqHigh.textContent = `${high > 0 ? '+' : ''}${high} dB`;
  audioEngine.setParam('eqLow', low);
  audioEngine.setParam('eqMid', mid);
  audioEngine.setParam('eqHigh', high);
  pushParamsToExtension({ eqLow: low, eqMid: mid, eqHigh: high });

  document.querySelectorAll('[data-eq]').forEach((btn) => {
    btn.classList.toggle('active', presetName !== null && btn.dataset.eq === presetName);
  });
}

audioEngine.onStateChange = (status) => {
  if (status.active) {
    if (status.sourceType === 'ai') {
      dom.engineBadge.textContent = 'AI Demucs 99%: แยกเสียงแท้ (หน้าเดียว)';
    } else if (status.sourceType === 'extension') {
      dom.engineBadge.textContent = 'Chrome Extension: ทำงานหน้าเดียว';
    } else if (status.sourceType === 'tab') {
      dom.engineBadge.textContent = `Audio Engine: ทำงานสด (${status.channelCount >= 2 ? 'Stereo' : 'Mono'})`;
    } else {
      dom.engineBadge.textContent = 'Audio Engine: ไฟล์เครื่อง (Stereo)';
    }
    dom.engineBadge.classList.add('active');
    dom.dspControlsGrid.classList.add('active-dsp');
    dom.btnEnableDsp.classList.add('hidden');
    dom.btnDisableDsp.classList.remove('hidden');
    dom.dspHintBanner.classList.add('hidden');
  } else {
    dom.engineBadge.textContent = appState.aiHelperConnected
      ? 'AI พร้อมแยกเสียง (เลือกเพลงเลย)'
      : appState.extInstalled
        ? 'Extension พร้อม (คลิกไอคอน SV)'
        : 'โหมด YouTube ปกติ';
    dom.engineBadge.classList.remove('active');
    dom.dspControlsGrid.classList.remove('active-dsp');
    dom.btnEnableDsp.classList.remove('hidden');
    dom.btnDisableDsp.classList.add('hidden');
    dom.dspHintBanner.classList.remove('hidden');
    dom.captureMirrorVideo.classList.add('hidden');
    dom.captureMirrorVideo.srcObject = null;
  }
  updateDspWizardUI();
  updateCompanionBadges();

  const micCount = status.connectedMics.length;
  dom.micCountBadge.textContent = `เชื่อมต่อ ${micCount} ไมค์`;
  dom.micCountBadge.classList.toggle('active', micCount > 0);
  if (micCount === 0) {
    dom.connectedMicsList.textContent = 'ยังไม่มีมือถือเชื่อมต่อไมโครโฟน';
  } else {
    dom.connectedMicsList.innerHTML = status.connectedMics
      .map(
        (m) =>
          `<div style="display:flex;align-items:center;gap:0.5rem;padding:0.35rem 0;">
            <span class="status-dot mic"></span>
            <span>${escapeHtml(m.label)}</span>
          </div>`
      )
      .join('');
  }
};

// Live 60fps Audio Spectrum & Mic VU Meter
function startVisualizerLoop() {
  const canvas = dom.spectrumCanvas;
  const ctx2d = canvas.getContext('2d');
  const freqData = new Uint8Array(128);

  const render = () => {
    const w = canvas.width;
    const h = canvas.height;
    ctx2d.clearRect(0, 0, w, h);

    const hasAudio = audioEngine.getFrequencyData(freqData);
    const bars = 56;
    const gap = 3;
    const barW = (w - gap * (bars - 1)) / bars;

    for (let i = 0; i < bars; i++) {
      const value = hasAudio ? freqData[i] / 255 : 0.04;
      const barH = Math.max(3, value * (h - 4));
      const x = i * (barW + gap);
      const y = h - barH;
      ctx2d.fillStyle =
        value > 0.72
          ? '#f05a4f'
          : value > 0.35
            ? '#eab04d'
            : 'rgba(234, 176, 77, 0.32)';
      ctx2d.fillRect(x, y, barW, barH);
    }

    const micLvl = audioEngine.getMicLevel();
    dom.hostMicVu.style.width = `${Math.round(micLvl * 100)}%`;

    requestAnimationFrame(render);
  };
  render();
}

// ==================== YOUTUBE SEARCH ====================
async function performSearch(queryText, karaokeOnly, target = 'host') {
  const q = queryText.trim();
  if (!q) return;

  const isRemote = target === 'remote';
  const drawer = isRemote ? dom.remoteSearchDrawer : dom.searchResultsDrawer;
  const statusEl = isRemote ? dom.remoteSearchStatus : dom.searchStatusText;
  const listEl = isRemote ? dom.remoteSearchList : dom.searchResultsList;

  drawer.classList.remove('hidden');
  if (!isRemote) dom.btnClearSearch.classList.remove('hidden');
  statusEl.textContent = `กำลังค้นหา "${q}"...`;
  listEl.innerHTML = '<div class="empty-state" style="padding:1rem;">กำลังดึงรายการจาก YouTube...</div>';

  try {
    const params = new URLSearchParams({
      q,
      mode: karaokeOnly ? 'karaoke' : 'all',
    });
    const resp = await fetch(`/api/youtube/search?${params.toString()}`);
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || 'ค้นหาไม่สำเร็จ');
    }

    const items = data.items || [];
    statusEl.textContent = `พบ ${items.length} เพลงสำหรับ "${q}"`;

    if (!items.length) {
      listEl.innerHTML = '<div class="empty-state" style="padding:1rem;">ไม่พบเพลงที่ตรงกัน ลองเปลี่ยนคำค้นหาดูนะครับ</div>';
      return;
    }

    listEl.innerHTML = '';
    items.forEach((track) => {
      const card = document.createElement('div');
      card.className = 'track-card';
      card.innerHTML = `
        <img class="track-thumb" src="${escapeHtml(track.thumbnail)}" alt="" loading="lazy" />
        <div class="track-info">
          <div class="track-title" title="${escapeHtml(track.title)}">${escapeHtml(track.title)}</div>
          <div class="track-meta">
            <span>${escapeHtml(track.artist)}</span>
            <span>•</span>
            <span>${escapeHtml(track.duration)}</span>
          </div>
        </div>
        <div class="track-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-act="next" title="แทรกคิวบนสุด (ลัดคิว)">ลัดคิว</button>
          <button type="button" class="btn btn-primary btn-sm" data-act="add" title="เพิ่มต่อท้ายคิว">+ คิว</button>
          ${
            !isRemote
              ? '<button type="button" class="btn btn-ghost btn-icon" data-act="fav" title="บันทึกเพลงโปรด">♥</button>'
              : ''
          }
        </div>
      `;

      card.querySelector('[data-act="add"]').addEventListener('click', () => {
        if (!isRemote && !appState.currentTrack && !appState.roomCode && !appState.user) {
          // Allow instant preview playback on stage even before sign-in; signing in persists queue
          startTrackOnStage(track);
          showToast(`กำลังเล่น: ${track.title} (ลงชื่อเข้าใช้เพื่อสร้างคิวซิงก์ข้ามเครื่อง)`, 'success');
          return;
        }
        addSongToQueue(track, { playNext: false });
      });

      card.querySelector('[data-act="next"]').addEventListener('click', () => {
        addSongToQueue(track, { playNext: true });
      });

      const favBtn = card.querySelector('[data-act="fav"]');
      if (favBtn) {
        favBtn.addEventListener('click', () => saveTrackToFavorites(track));
      }

      listEl.appendChild(card);
    });
  } catch (err) {
    statusEl.textContent = 'เกิดข้อผิดพลาดในการค้นหา';
    listEl.innerHTML = `<div class="empty-state" style="padding:1rem;">${escapeHtml(err.message)}</div>`;
  }
}

// ==================== RENDER QUEUE & FAVORITES ====================
function renderQueue() {
  const count = String(appState.queue.length);
  dom.queueCount.textContent = count;
  dom.remoteQueueCount.textContent = count;

  const buildList = (container, isRemote) => {
    if (!appState.queue.length) {
      container.innerHTML =
        '<div class="empty-state">ยังไม่มีเพลงในคิว ค้นหาเพลงด้านบนแล้วกด <strong>+ คิว</strong> ได้เลย</div>';
      return;
    }

    container.innerHTML = '';
    const isOwner = appState.roomData?.ownerId === appState.user?.uid;

    appState.queue.forEach((item, index) => {
      const canModify = isOwner || item.addedByUid === appState.user?.uid;
      const card = document.createElement('div');
      card.className = 'track-card';
      card.draggable = !isRemote && isOwner;
      card.dataset.id = item.id;
      card.dataset.index = String(index);

      card.innerHTML = `
        ${!isRemote && isOwner ? '<span class="drag-handle" title="ลากเพื่อจัดลำดับ">⋮⋮</span>' : ''}
        <img class="track-thumb" src="${escapeHtml(item.thumbnail)}" alt="" loading="lazy" />
        <div class="track-info">
          <div class="track-title">${index + 1}. ${escapeHtml(item.title)}</div>
          <div class="track-meta">
            <span>${escapeHtml(item.artist)}</span>
            <span>•</span>
            <span>โดย ${escapeHtml(item.addedByName || 'Singer')}</span>
          </div>
        </div>
        <div class="track-actions">
          ${
            canModify && index > 0
              ? '<button type="button" class="btn btn-ghost btn-sm" data-act="top" title="ลัดคิวไปลำดับแรก">↑1</button>'
              : ''
          }
          ${
            !isRemote && isOwner && index > 0
              ? '<button type="button" class="btn btn-ghost btn-icon" data-act="up" aria-label="เลื่อนขึ้น">▲</button>'
              : ''
          }
          ${
            !isRemote && isOwner && index < appState.queue.length - 1
              ? '<button type="button" class="btn btn-ghost btn-icon" data-act="down" aria-label="เลื่อนลง">▼</button>'
              : ''
          }
          ${
            canModify
              ? '<button type="button" class="btn btn-ghost btn-icon" data-act="del" aria-label="ลบออกจากคิว">✕</button>'
              : ''
          }
        </div>
      `;

      card.querySelector('[data-act="top"]')?.addEventListener('click', () =>
        moveQueueItemToTop(item)
      );
      card.querySelector('[data-act="up"]')?.addEventListener('click', () =>
        reorderQueueItems(index, index - 1)
      );
      card.querySelector('[data-act="down"]')?.addEventListener('click', () =>
        reorderQueueItems(index, index + 1)
      );
      card.querySelector('[data-act="del"]')?.addEventListener('click', () =>
        removeQueueItem(item.id)
      );

      if (!isRemote && isOwner) {
        card.addEventListener('dragstart', () => {
          appState.draggedItemId = item.id;
          card.classList.add('dragging');
        });
        card.addEventListener('dragend', () => {
          card.classList.remove('dragging');
          container.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
        });
        card.addEventListener('dragover', (e) => {
          e.preventDefault();
          card.classList.add('drag-over');
        });
        card.addEventListener('dragleave', () => {
          card.classList.remove('drag-over');
        });
        card.addEventListener('drop', (e) => {
          e.preventDefault();
          card.classList.remove('drag-over');
          const fromIdx = appState.queue.findIndex((q) => q.id === appState.draggedItemId);
          if (fromIdx !== -1 && fromIdx !== index) {
            reorderQueueItems(fromIdx, index);
          }
        });
      }

      container.appendChild(card);
    });
  };

  buildList(dom.queueList, false);
  buildList(dom.remoteQueueList, true);
}

function renderFavorites() {
  dom.favCount.textContent = String(appState.favorites.length);
  if (!appState.favorites.length) {
    dom.favoritesList.innerHTML =
      '<div class="empty-state">ยังไม่มีเพลงโปรด กดปุ่ม <strong>♥</strong> เพื่อบันทึกเพลงและคีย์โปรดของคุณ</div>';
    return;
  }

  dom.favoritesList.innerHTML = '';
  appState.favorites.forEach((fav) => {
    const card = document.createElement('div');
    card.className = 'track-card';
    card.innerHTML = `
      <img class="track-thumb" src="${escapeHtml(fav.thumbnail)}" alt="" loading="lazy" />
      <div class="track-info">
        <div class="track-title">${escapeHtml(fav.title)}</div>
        <div class="track-meta">
          <span>${escapeHtml(fav.artist)}</span>
          <span>•</span>
          <span>คีย์ ${fav.preferredPitch > 0 ? '+' : ''}${fav.preferredPitch} st • ไกด์ ${fav.preferredVocalLevel}%</span>
        </div>
      </div>
      <div class="track-actions">
        <button type="button" class="btn btn-primary btn-sm" data-act="queue">+ คิว</button>
        <button type="button" class="btn btn-ghost btn-icon" data-act="del" aria-label="ลบเพลงโปรด">✕</button>
      </div>
    `;

    card.querySelector('[data-act="queue"]').addEventListener('click', () => {
      addSongToQueue(fav, { playNext: false });
    });
    card.querySelector('[data-act="del"]').addEventListener('click', () => {
      deleteFavorite(fav.id);
    });
    dom.favoritesList.appendChild(card);
  });
}

// ==================== QR CODE DIALOG ====================
async function openQrModal() {
  if (!appState.user) {
    promptSignInThen('qr', () => openQrModal());
    return;
  }

  const code = appState.roomCode || (await ensureHostRoom());
  if (!code) return;

  const remoteUrl = new URL(window.location.origin);
  remoteUrl.searchParams.set('room', code);
  remoteUrl.searchParams.set('mode', 'remote');

  dom.dialogRoomCode.textContent = code;
  dom.dialogRemoteUrl.value = remoteUrl.toString();

  try {
    dom.qrImage.src = await QRCode.toDataURL(remoteUrl.toString(), {
      width: 220,
      margin: 1,
      color: { dark: '#0b0c0f', light: '#ffffff' },
    });
  } catch (err) {
    console.error('QR generation failed:', err);
  }

  dom.qrDialog.showModal();
}

// ==================== MOBILE REMOTE ACTIONS & WIRELESS MIC ====================
async function triggerRemoteSkip() {
  if (!appState.user) {
    promptSignInThen('join', () => triggerRemoteSkip());
    return;
  }
  const user = appState.user;
  if (!appState.roomCode || !appState.roomData) return;
  try {
    await updateDoc(doc(db, 'rooms', appState.roomCode), {
      lastCommand: 'skip',
      lastCommandId: `skip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      lastCommandBy: user.uid,
      updatedAt: new Date().toISOString(),
    });
    showToast('ส่งคำสั่งข้ามเพลงขึ้นจอหลักแล้ว', 'success');
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `rooms/${appState.roomCode}`);
  }
}

async function triggerRemoteReplay() {
  if (!appState.user) {
    promptSignInThen('join', () => triggerRemoteReplay());
    return;
  }
  const user = appState.user;
  if (!appState.roomCode || !appState.roomData) return;
  try {
    await updateDoc(doc(db, 'rooms', appState.roomCode), {
      lastCommand: 'replay',
      lastCommandId: `replay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      lastCommandBy: user.uid,
      updatedAt: new Date().toISOString(),
    });
    showToast('ส่งคำสั่งร้องซ้ำขึ้นจอหลักแล้ว', 'success');
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `rooms/${appState.roomCode}`);
  }
}

async function toggleMobileWirelessMic() {
  if (appState.mobileMic) {
    appState.mobileMicMuted = !appState.mobileMicMuted;
    appState.mobileMic.setMuted(appState.mobileMicMuted);
    dom.btnMobileMicToggle.classList.toggle('live', !appState.mobileMicMuted);
    dom.btnMobileMicToggle.classList.toggle('muted', appState.mobileMicMuted);
    dom.mobileMicBtnLabel.textContent = appState.mobileMicMuted
      ? 'ปิดไมค์ชั่วคราว'
      : 'กำลังเปิดไมค์สด';
    dom.btnMobileMicMute.textContent = appState.mobileMicMuted
      ? 'เปิดไมค์ต่อ'
      : 'ปิดเสียงชั่วคราว (Mute)';
    return;
  }

  if (!appState.user) {
    promptSignInThen('mic', () => toggleMobileWirelessMic());
    return;
  }
  const user = appState.user;
  if (!appState.roomCode || !appState.roomData?.ownerId) {
    showToast('กรุณาเข้าห้องคาราโอเกะก่อนเปิดไมโครโฟน', 'error');
    return;
  }

  try {
    appState.mobileMicMuted = false;
    appState.mobileMic = await startMobileMic({
      db,
      roomId: appState.roomCode,
      roomOwnerId: appState.roomData.ownerId,
      user,
      onStateChange: (state) => {
        if (state === 'requesting') {
          dom.mobileMicStatus.textContent = 'กำลังขอสิทธิ์เข้าถึงไมโครโฟน...';
        } else if (state === 'connecting') {
          dom.mobileMicStatus.textContent = 'กำลังเชื่อมสัญญาณเสียงไปยังหน้าจอหลัก...';
        } else if (state === 'connected') {
          dom.btnMobileMicToggle.classList.add('live');
          dom.mobileMicBtnLabel.textContent = 'กำลังเปิดไมค์สด';
          dom.mobileMicStatus.textContent = 'เชื่อมต่อลำโพงหน้าจอหลักแล้ว • ร้องได้เลย!';
          dom.mobileMicControls.classList.remove('hidden');
          showToast('ไมค์ไร้สายเชื่อมต่อสำเร็จ!', 'success');
        } else if (state === 'disconnected') {
          dom.mobileMicStatus.textContent = 'สัญญาณไมค์ขาดหาย ลองวางไมค์แล้วเปิดใหม่';
        } else if (state === 'idle') {
          dom.btnMobileMicToggle.classList.remove('live', 'muted');
          dom.mobileMicBtnLabel.textContent = 'เปิดไมค์มือถือ';
          dom.mobileMicStatus.textContent = 'ปิดไมโครโฟนแล้ว';
          dom.mobileMicControls.classList.add('hidden');
          dom.mobileMicVu.style.width = '0%';
          appState.mobileMic = null;
        }
      },
      onLevel: (lvl) => {
        dom.mobileMicVu.style.width = `${Math.round(lvl * 100)}%`;
      },
    });
  } catch (err) {
    showToast(err?.message || 'ไม่สามารถเปิดไมโครโฟนได้', 'error');
    appState.mobileMic = null;
  }
}

// ==================== EVENT WIRING ====================
function bindEvents() {
  // Auth button
  dom.btnAuth.addEventListener('click', async () => {
    if (appState.user) {
      await signOutUser();
      showToast('ออกจากระบบแล้ว');
    } else {
      await performGoogleSignInDirect();
    }
  });

  // Pre-sign-in modal continue button (runs signInWithPopup inside fresh user click)
  dom.btnAuthReqContinue.addEventListener('click', async () => {
    const user = await performGoogleSignInDirect();
    if (!user) return;
    if (dom.authRequiredDialog.open) {
      dom.authRequiredDialog.close();
    }
    const next = pendingPostAuthAction;
    pendingPostAuthAction = null;
    if (typeof next === 'function') {
      await next(user);
    }
  });

  // Mobile remote sign-in button
  document.getElementById('btn-remote-signin').addEventListener('click', async () => {
    await performGoogleSignInDirect();
  });

  // QR & Room buttons
  dom.btnOpenQr.addEventListener('click', openQrModal);
  document.getElementById('btn-room-qr-inline').addEventListener('click', openQrModal);
  document.getElementById('btn-new-room').addEventListener('click', async () => {
    if (!appState.user) {
      promptSignInThen('qr', async () => {
        appState.roomCode = '';
        appState.roomData = null;
        await ensureHostRoom();
      });
      return;
    }
    appState.roomCode = '';
    appState.roomData = null;
    await ensureHostRoom();
  });

  document.getElementById('btn-copy-remote-url').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(dom.dialogRemoteUrl.value);
      showToast('คัดลอกลิงก์ห้องเรียบร้อย', 'success');
    } catch {
      dom.dialogRemoteUrl.select();
    }
  });

  // Join room modal
  dom.btnJoinRoomOpen.addEventListener('click', () => {
    dom.joinRoomInput.value = '';
    dom.joinRoomDialog.showModal();
  });
  document.getElementById('btn-cancel-join').addEventListener('click', () => {
    dom.joinRoomDialog.close();
  });
  dom.joinRoomForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = dom.joinRoomInput.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) {
      showToast('กรุณากรอกรหัสห้อง 6 หลัก', 'error');
      return;
    }
    dom.joinRoomDialog.close();
    if (!appState.user) {
      promptSignInThen('join', async () => {
        appState.mode = 'remote';
        await attachToRoom(code);
        updateViewMode();
      });
      return;
    }
    appState.mode = 'remote';
    await attachToRoom(code);
    updateViewMode();
  });

  // Toggle Host / Remote view
  dom.btnToggleView.addEventListener('click', () => {
    appState.mode = appState.mode === 'host' ? 'remote' : 'host';
    updateViewMode();
  });

  // Transport controls
  document.getElementById('btn-play-pause').addEventListener('click', togglePlayPause);
  document.getElementById('btn-replay').addEventListener('click', replayCurrentTrack);
  document.getElementById('btn-skip').addEventListener('click', playNextFromQueue);
  document.getElementById('btn-save-current').addEventListener('click', () => {
    if (!appState.currentTrack || appState.currentTrack.isLocal) {
      showToast('เลือกเพลงจาก YouTube ก่อนบันทึกเพลงโปรด');
      return;
    }
    if (!appState.user) {
      promptSignInThen('favorite', () => saveTrackToFavorites(appState.currentTrack));
      return;
    }
    saveTrackToFavorites(appState.currentTrack);
  });
  document.getElementById('btn-open-tv-stage').addEventListener('click', () => {
    openCompanionPlayerWindow();
  });

  // Local AI Helper & Companion Tools Guide
  dom.btnConnectAi.addEventListener('click', () => connectLocalAiHelper(false));
  document.getElementById('btn-open-tools-guide').addEventListener('click', () => {
    updateCompanionBadges();
    dom.companionToolsDialog.showModal();
  });
  document.getElementById('btn-tools-probe-ai').addEventListener('click', async () => {
    const ok = await connectLocalAiHelper(false);
    if (ok && dom.companionToolsDialog.open) {
      dom.companionToolsDialog.close();
    }
  });

  // Audio Engine 2-step wizard activation
  dom.btnEnableDsp.addEventListener('click', openDspConnectWizard);
  document.getElementById('btn-how-dsp').addEventListener('click', openDspConnectWizard);
  document.getElementById('btn-dsp-step-1').addEventListener('click', () => {
    openCompanionPlayerWindow();
  });
  document.getElementById('btn-dsp-step-2').addEventListener('click', () => {
    runDspStep2Capture();
  });
  dom.btnDisableDsp.addEventListener('click', () => {
    clearAiTrackTimers();
    if (appState.extCapturing && extBridge) {
      extBridge.stopCapture();
    }
    audioEngine.deactivate();
    dom.aiProgressBanner.classList.add('hidden');
    if (appState.ytReady && appState.ytPlayer?.unMute) {
      try {
        appState.ytPlayer.unMute();
      } catch {}
    }
    showToast('ปิดระบบประมวลผลเสียงแล้ว');
  });

  // Local MP3/MP4 karaoke file drop / picker
  dom.localFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const objectUrl = URL.createObjectURL(file);
    dom.localMediaPlayer.src = objectUrl;
    startTrackOnStage({
      videoId: '',
      title: file.name.replace(/\.[^.]+$/, ''),
      artist: 'ไฟล์จากเครื่อง (Local Studio)',
      isLocal: true,
    });
    await audioEngine.activateMediaElement(dom.localMediaPlayer);
    await dom.localMediaPlayer.play();
    setVocalLevel(0);
    showToast('โหลดไฟล์เข้าสู่ระบบตัดเสียงร้องเรียบร้อย!', 'success');
    e.target.value = '';
  });

  // Vocal level slider & presets
  dom.sliderVocal.addEventListener('input', (e) => {
    setVocalLevel(e.target.value);
    warnIfDspStandby(false);
  });
  document.querySelectorAll('[data-vocal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setVocalLevel(btn.dataset.vocal);
      warnIfDspStandby(true);
    });
  });
  document.querySelectorAll('[data-cutmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-cutmode]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      audioEngine.setParam('cutMode', btn.dataset.cutmode);
      pushParamsToExtension({ cutMode: btn.dataset.cutmode });
      warnIfDspStandby(false);
    });
  });

  // Pitch shift controls
  dom.sliderPitch.addEventListener('input', (e) => {
    setPitchSemitones(e.target.value);
    warnIfDspStandby(false);
  });
  document.getElementById('btn-pitch-down').addEventListener('click', () => {
    setPitchSemitones(Number(dom.sliderPitch.value) - 1);
    warnIfDspStandby(false);
  });
  document.getElementById('btn-pitch-up').addEventListener('click', () => {
    setPitchSemitones(Number(dom.sliderPitch.value) + 1);
    warnIfDspStandby(false);
  });
  document.getElementById('btn-pitch-reset').addEventListener('click', () =>
    setPitchSemitones(0)
  );

  // Tempo controls
  dom.sliderTempo.addEventListener('input', (e) => setTempoRate(e.target.value));
  document.querySelectorAll('[data-tempo]').forEach((btn) => {
    btn.addEventListener('click', () => setTempoRate(btn.dataset.tempo));
  });

  // 3-Band EQ & Presets
  const onEqInput = () => {
    setEqValues(
      Number(dom.sliderEqLow.value),
      Number(dom.sliderEqMid.value),
      Number(dom.sliderEqHigh.value),
      null
    );
    warnIfDspStandby(false);
  };
  dom.sliderEqLow.addEventListener('input', onEqInput);
  dom.sliderEqMid.addEventListener('input', onEqInput);
  dom.sliderEqHigh.addEventListener('input', onEqInput);

  const EQ_PRESETS = {
    flat: [0, 0, 0],
    karaoke: [3, -2, 4],
    bass: [7, 0, 1],
    clarity: [-1, 4, 5],
  };
  document.querySelectorAll('[data-eq]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [l, m, h] = EQ_PRESETS[btn.dataset.eq] || [0, 0, 0];
      setEqValues(l, m, h, btn.dataset.eq);
      warnIfDspStandby(false);
    });
  });

  // Loudness normalizer
  dom.toggleNormalizer.addEventListener('change', (e) => {
    audioEngine.setParam('normalizer', e.target.checked);
    pushParamsToExtension({ normalizer: e.target.checked });
    warnIfDspStandby(false);
  });

  // Music & Mic volumes
  dom.sliderMusicVol.addEventListener('input', (e) => {
    dom.valMusicVol.textContent = `${e.target.value}%`;
    audioEngine.setParam('musicVolume', Number(e.target.value));
    pushParamsToExtension({ musicVolume: Number(e.target.value) });
    warnIfDspStandby(false);
  });
  dom.sliderMicVol.addEventListener('input', (e) => {
    dom.valMicVol.textContent = `${e.target.value}%`;
    audioEngine.setParam('micVolume', Number(e.target.value));
  });
  dom.sliderMicEcho.addEventListener('input', (e) => {
    dom.valMicEcho.textContent = `${e.target.value}%`;
    audioEngine.setParam('micEcho', Number(e.target.value));
  });

  // Host search (IME-safe)
  bindImeSafeEnter(dom.searchInput, dom.searchForm);
  dom.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    performSearch(dom.searchInput.value, dom.toggleKaraokeMode.checked, 'host');
  });
  const hideHostDrawer = () => {
    dom.searchResultsDrawer.classList.add('hidden');
    dom.btnClearSearch.classList.add('hidden');
  };
  dom.btnClearSearch.addEventListener('click', hideHostDrawer);
  document.getElementById('btn-close-drawer').addEventListener('click', hideHostDrawer);

  // Starter search chips
  document.querySelectorAll('#starter-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const q = chip.dataset.query || '';
      dom.searchInput.value = q;
      performSearch(q, false, 'host');
    });
  });

  // Right-side tabs
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('[data-tab]').forEach((b) => {
        const active = b.dataset.tab === tab;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.getElementById('tab-panel-queue').classList.toggle('hidden', tab !== 'queue');
      document.getElementById('tab-panel-favorites').classList.toggle('hidden', tab !== 'favorites');
      document.getElementById('tab-panel-room').classList.toggle('hidden', tab !== 'room');
    });
  });

  document.getElementById('btn-clear-queue').addEventListener('click', clearQueue);

  // Remote view tabs, search & controls
  document.querySelectorAll('[data-remote-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.remoteTab;
      document.querySelectorAll('[data-remote-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.remoteTab === tab);
      });
      document.getElementById('remote-panel-queue').classList.toggle('hidden', tab !== 'queue');
      document.getElementById('remote-panel-mic').classList.toggle('hidden', tab !== 'mic');
    });
  });

  bindImeSafeEnter(dom.remoteSearchInput, dom.remoteSearchForm);
  dom.remoteSearchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    performSearch(dom.remoteSearchInput.value, dom.remoteToggleKaraoke.checked, 'remote');
  });
  document.getElementById('remote-close-drawer').addEventListener('click', () => {
    dom.remoteSearchDrawer.classList.add('hidden');
  });
  document.getElementById('remote-btn-skip').addEventListener('click', triggerRemoteSkip);
  document.getElementById('remote-btn-replay').addEventListener('click', triggerRemoteReplay);

  // Mobile wireless mic buttons
  dom.btnMobileMicToggle.addEventListener('click', toggleMobileWirelessMic);
  dom.btnMobileMicMute.addEventListener('click', toggleMobileWirelessMic);
  dom.btnMobileMicStop.addEventListener('click', async () => {
    if (appState.mobileMic) {
      await appState.mobileMic.stop();
    }
  });
}

// ==================== BOOTSTRAP ====================
setupDialogFallbacks();
setupRangeFallbacks();
bindEvents();
updateRoomHeaderUI();
loadYouTubeApi();
startVisualizerLoop();

// Detect Chrome Extension and Local AI Helper automatically in Host mode
if (appState.mode === 'host') {
  extBridge = initExtensionBridge((status) => {
    const prevCapturing = appState.extCapturing;
    appState.extInstalled = Boolean(status.installed);
    appState.extCapturing = Boolean(status.capturing);
    audioEngine.setExternalExtensionActive(appState.extCapturing);
    updateCompanionBadges();

    if (appState.extCapturing && !prevCapturing) {
      if (status.params && typeof status.params.vocalLevel === 'number') {
        setVocalLevel(status.params.vocalLevel);
      }
      showToast('StageVox Chrome Extension ทำงานหน้าเดียวแล้ว!', 'success');
    }
  });

  // Silent background probe for Local AI Helper (127.0.0.1:8765)
  connectLocalAiHelper(true);
}

// If opened directly via QR link on mobile without signing in yet, gently prompt
if (appState.mode === 'remote' && appState.roomCode) {
  dom.remoteNowSub.textContent = 'แตะ Sign in with Google เพื่อซิงก์คิวเพลงและไมโครโฟนไร้สาย';
}
