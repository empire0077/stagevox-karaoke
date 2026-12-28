/**
 * StageVox Karaoke Studio — Popup Controller (MV3, async/await)
 */

const STAGEVOX_URL = 'https://stagevox-karaoke-638035331950.asia-east1.run.app';

const EQ_PRESETS = {
  flat: [0, 0, 0],
  karaoke: [3, -2, 4],
  bass: [7, 0, 1],
  clarity: [-1, 4, 5],
};

const el = {
  badge: document.getElementById('status-badge'),
  btnToggle: document.getElementById('btn-toggle-capture'),
  errorBox: document.getElementById('error-box'),
  sliderVocal: document.getElementById('slider-vocal'),
  valVocal: document.getElementById('val-vocal'),
  sliderPitch: document.getElementById('slider-pitch'),
  valPitch: document.getElementById('val-pitch'),
  toggleNorm: document.getElementById('toggle-norm'),
};

let isCapturing = false;
let activeTabId = null;

function showError(msg) {
  if (!msg) {
    el.errorBox.classList.add('hidden');
    el.errorBox.textContent = '';
    return;
  }
  el.errorBox.textContent = msg;
  el.errorBox.classList.remove('hidden');
}

function renderStatus(capturing, params) {
  isCapturing = Boolean(capturing);
  el.badge.textContent = isCapturing ? 'ทำงานอยู่ (หน้าเดียว)' : 'ปิดอยู่';
  el.badge.classList.toggle('live', isCapturing);
  el.btnToggle.textContent = isCapturing
    ? 'หยุดประมวลผลเสียงแท็บนี้'
    : 'เปิดประมวลผลเสียงบนแท็บนี้ (หน้าเดียว)';
  el.btnToggle.classList.toggle('btn-danger', isCapturing);
  el.btnToggle.classList.toggle('btn-primary', !isCapturing);

  if (params) {
    el.sliderVocal.value = String(params.vocalLevel ?? 0);
    el.valVocal.textContent = `${params.vocalLevel ?? 0}%`;

    const st = Number(params.semitones ?? 0);
    el.sliderPitch.value = String(st);
    el.valPitch.textContent = `${st > 0 ? '+' : ''}${st} st`;

    el.toggleNorm.checked = Boolean(params.normalizer ?? true);

    document.querySelectorAll('[data-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === (params.cutMode || 'ultra'));
    });
  }
}

async function sendParams(partial) {
  const resp = await chrome.runtime.sendMessage({
    type: 'SET_PARAMS',
    params: partial,
  });
  if (resp?.ok) {
    renderStatus(resp.capturing, resp.params);
  }
}

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;

    const status = await chrome.runtime.sendMessage({
      type: 'GET_STATUS',
      tabId: activeTabId,
    });
    if (status?.ok) {
      renderStatus(status.capturing, status.params);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : 'ไม่สามารถอ่านสถานะปลั๊กอินได้');
  }
}

el.btnToggle.addEventListener('click', async () => {
  showError('');
  if (!activeTabId) {
    showError('ไม่พบแท็บที่กำลังเปิดอยู่');
    return;
  }

  el.btnToggle.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: isCapturing ? 'STOP_CAPTURE' : 'START_CAPTURE',
      tabId: activeTabId,
    });
    if (!resp?.ok) {
      showError(resp?.error || 'ไม่สามารถเริ่มจับเสียงแท็บนี้ได้');
    } else {
      renderStatus(resp.capturing, resp.params);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : 'เกิดข้อผิดพลาดในการจับเสียง');
  } finally {
    el.btnToggle.disabled = false;
  }
});

el.sliderVocal.addEventListener('input', async (e) => {
  const val = Number(e.target.value);
  el.valVocal.textContent = `${val}%`;
  await sendParams({ vocalLevel: val });
});

document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await sendParams({ cutMode: btn.dataset.mode });
  });
});

el.sliderPitch.addEventListener('input', async (e) => {
  const st = Number(e.target.value);
  el.valPitch.textContent = `${st > 0 ? '+' : ''}${st} st`;
  await sendParams({ semitones: st });
});

document.getElementById('btn-pitch-down').addEventListener('click', async () => {
  const next = Math.max(-6, Number(el.sliderPitch.value) - 1);
  await sendParams({ semitones: next });
});

document.getElementById('btn-pitch-up').addEventListener('click', async () => {
  const next = Math.min(6, Number(el.sliderPitch.value) + 1);
  await sendParams({ semitones: next });
});

document.getElementById('btn-pitch-reset').addEventListener('click', async () => {
  await sendParams({ semitones: 0 });
});

el.toggleNorm.addEventListener('change', async (e) => {
  await sendParams({ normalizer: e.target.checked });
});

document.querySelectorAll('[data-eq]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('[data-eq]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const [eqLow, eqMid, eqHigh] = EQ_PRESETS[btn.dataset.eq] || [0, 0, 0];
    await sendParams({ eqLow, eqMid, eqHigh });
  });
});

document.getElementById('btn-open-stagevox').addEventListener('click', async () => {
  await chrome.tabs.create({ url: STAGEVOX_URL });
});

init();
