import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { closePeerSlot } from '../network/mesh.js';
import { safeSendJson } from '../network/qr.js';
import { getOnlinePeerCount, pollPairMailboxesNow, probeAllPeersNow, triggerIceRestart, updateHeroHealthIndicator, updatePeerHealthDom } from '../network/signaling.js';
import { showToast } from '../ui/notifications.js';
import { syncSettingsUi } from '../ui/settings.js';
import { formatTimeFull, savePreferences } from '../utils/format.js';

export async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    if (state.wakeLock) return;
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => {
      state.wakeLock = null;
      syncSettingsUi();
    });
    syncSettingsUi();
  } catch (_err) {}
}

export async function releaseWakeLock() {
  if (state.wakeLock) {
    try { await state.wakeLock.release(); } catch (_err) {}
    state.wakeLock = null;
  }
  syncSettingsUi();
}

export function syncAlwaysOnScreenUi() {
  const on = Boolean(state.prefs.alwaysOnScreen);
  if (el['toggle-aos']) el['toggle-aos'].checked = on;
  if (el['btn-dock-aos']) {
    el['btn-dock-aos'].classList.toggle('is-active', on);
    el['btn-dock-aos'].setAttribute('aria-pressed', String(on));
    el['btn-dock-aos'].title = on ? 'Always On Screen: ON (tap to turn off)' : 'Always On Screen (Keep Awake)';
  }
}

export async function setAlwaysOnScreen(enabled, { notify = true } = {}) {
  state.prefs.alwaysOnScreen = Boolean(enabled);
  savePreferences();
  syncAlwaysOnScreenUi();

  if (state.prefs.alwaysOnScreen) {
    await requestWakeLock();
    ensurePipStreamReady();
    if (state.pipStream) attachSilentAudioTrackIfPossible(state.pipStream);
    startKeepAliveAudio();
    startKeepAliveHeartbeat();
    startPipDrawLoop();
    if (notify) {
      showToast(state.wakeLock ? 'Always On Screen enabled' : 'Keep-Alive enabled (Screen Wake Lock unsupported here)');
    }
  } else {
    await releaseWakeLock();
    if (!state.miniplayerOpen && !isInSystemPip()) {
      stopKeepAliveAudio();
      stopPipDrawLoop();
    }
    if (notify) showToast('Always On Screen off');
  }
  syncSettingsUi();
}

export function triggerForegroundRecovery() {
  probeAllPeersNow();
  pollPairMailboxesNow();
  if (state.prefs.alwaysOnScreen || getOnlinePeerCount() > 0) {
    requestWakeLock();
    if (state.prefs.keepAliveAudio) startKeepAliveAudio();
    if (state.prefs.alwaysOnScreen) ensurePipStreamReady();
    return;
  }
  if (!state.roomId) return;
  requestWakeLock();
}

export function setupWakeLockVisibilityReacquire() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      triggerForegroundRecovery();
    } else if (document.visibilityState === 'hidden') {
      attemptAutoEnterPip();
    }
  });
  window.addEventListener('pagehide', () => {
    attemptAutoEnterPip();
  });
  window.addEventListener('blur', () => {
    // Only trigger when switching away from window/app with autoPip enabled
    if (state.prefs.autoPip && state.roomId && !state.pipDismissedByUser && !isInSystemPip()) {
      setTimeout(() => {
        if (!document.hasFocus()) attemptAutoEnterPip();
      }, 120);
    }
  });
  window.addEventListener('focus', triggerForegroundRecovery);
  window.addEventListener('pageshow', (evt) => {
    if (evt.persisted) triggerForegroundRecovery();
  });

  // Arm wake lock + silent keep-alive audio on interaction while connected or AOS is enabled
  const armOnce = () => {
    if (state.prefs.alwaysOnScreen) {
      requestWakeLock();
      ensurePipStreamReady();
      startKeepAliveAudio();
    } else if (getOnlinePeerCount() > 0) {
      requestWakeLock();
      if (state.prefs.keepAliveAudio) startKeepAliveAudio();
    }
    armAutoPipMedia();
  };
  document.addEventListener('pointerdown', armOnce, { passive: true });
  document.addEventListener('keydown', armOnce, { passive: true });
}

export function createSilentWavUrl() {
  const sampleRate = 8000;
  const dataSize = sampleRate * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); writeStr(36, 'data'); view.setUint32(40, dataSize, true);
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

export function startKeepAliveAudio() {
  if (!state.prefs.keepAliveAudio) return;
  try {
    if (!state.keepAliveAudioEl) {
      state.keepAliveAudioUrl = createSilentWavUrl();
      const audio = new Audio(state.keepAliveAudioUrl);
      audio.loop = true; audio.volume = 1.0; audio.muted = false; audio.preload = 'auto';
      audio.setAttribute('playsinline', ''); audio.setAttribute('webkit-playsinline', '');
      state.keepAliveAudioEl = audio;
    }
    if (state.keepAliveAudioEl.paused) state.keepAliveAudioEl.play().catch(() => {});
  } catch (_err) {}
}

export function stopKeepAliveAudio() {
  if (state.keepAliveAudioEl) { try { state.keepAliveAudioEl.pause(); state.keepAliveAudioEl.currentTime = 0; } catch (_err) {} }
}

export function startKeepAliveHeartbeat() {
  if (state.keepAliveTimer) return;
  state.keepAliveTimer = setInterval(() => {
    const now = Date.now();
    let open = 0;
    const toClose = [];
    state.peers.forEach((s) => {
      if (!s.dc || s.dc.readyState === 'closing' || s.dc.readyState === 'closed') {
        if (s.connected) toClose.push(s.id);
        return;
      }
      if (s.pc && (s.pc.connectionState === 'failed' || s.pc.connectionState === 'closed' || s.pc.iceConnectionState === 'failed' || s.pc.iceConnectionState === 'closed')) {
        toClose.push(s.id);
        return;
      }
      if (s.connected && s.dc.readyState === 'open') {
        const idleMs = now - (s.lastActivityAt || now);
        if ((s.missedPings || 0) >= 5 && idleMs > 22000) {
          toClose.push(s.id);
          return;
        }
        if ((s.missedPings || 0) === 2) {
          triggerIceRestart(s);
        }
        open++;
        s.lastPingSentAt = now;
        const ok = safeSendJson(s.dc, { kind: 'ping', ts: now });
        s.missedPings = (s.missedPings || 0) + 1;
        updatePeerHealthDom(s, true);
        if (!ok && s.missedPings >= 3) {
          toClose.push(s.id);
        }
      }
    });
    if (open > 0) updateHeroHealthIndicator(true);
    toClose.forEach((id) => closePeerSlot(id, false));
    if (open === 0 && !state.miniplayerOpen && !state.prefs.alwaysOnScreen && state.peers.size === 0) {
      stopKeepAliveHeartbeat(true);
    }
  }, 4000);
}

export function stopKeepAliveHeartbeat(force = false) {
  if (!force && state.peers.size > 0) return;
  if (state.keepAliveTimer) { clearInterval(state.keepAliveTimer); state.keepAliveTimer = null; }
}

export function isSystemPipSupported() {
  const v = el['pip-video'];
  if (!v) return false;
  return (typeof v.webkitSupportsPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture')) ||
    (Boolean(document.pictureInPictureEnabled) && typeof v.requestPictureInPicture === 'function');
}

export function isInSystemPip() {
  const v = el['pip-video'];
  if (!v) return false;
  return document.pictureInPictureElement === v || v.webkitPresentationMode === 'picture-in-picture';
}

export function drawPipCanvasFrame() {
  const canvas = el['pip-canvas'];
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const online = getOnlinePeerCount();
  const accent = state.prefs.accent || '#9ee822';
  ctx.fillStyle = '#07070a';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#12121a';
  ctx.fillRect(10, 10, w - 20, h - 20);
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(10, 10, w - 20, h - 20);
  ctx.fillStyle = accent;
  ctx.beginPath(); ctx.arc(28, 34, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#f4f4f6';
  ctx.font = '700 13px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText('LANBRIDGE', 40, 34);
  ctx.fillStyle = online > 0 ? '#22c55e' : '#f59e0b';
  ctx.textAlign = 'right';
  ctx.fillText(online > 0 ? 'LIVE' : 'SYNCING', w - 24, 34);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f4f4f6';
  ctx.font = '700 20px system-ui, -apple-system, sans-serif';
  ctx.fillText('LanBridge', 24, 78);
  ctx.fillStyle = '#a1a1aa';
  ctx.font = '500 13px system-ui, -apple-system, sans-serif';
  ctx.fillText(online > 0 ? `${online} connected · Direct P2P` : 'Direct WebRTC P2P', 24, 104);
  ctx.fillStyle = '#71717a';
  ctx.font = '600 11px ui-monospace, monospace';
  ctx.fillText(formatTimeFull(Date.now()), 24, h - 26);
  ctx.textAlign = 'right';
  ctx.fillStyle = state.prefs.keepAliveAudio ? accent : '#a1a1aa';
  ctx.fillText(state.prefs.keepAliveAudio ? 'KEEP-ALIVE ON' : 'HUD ACTIVE', w - 24, h - 26);
}

export function startPipDrawLoop() {
  drawPipCanvasFrame();
  if (!state.pipDrawTimer) state.pipDrawTimer = setInterval(drawPipCanvasFrame, 1000);
}

export function stopPipDrawLoop() {
  if (state.pipDrawTimer) { clearInterval(state.pipDrawTimer); state.pipDrawTimer = null; }
}

export function attachSilentAudioTrackIfPossible(stream) {
  if (!stream || !state.prefs.keepAliveAudio) return;
  if (stream.getAudioTracks && stream.getAudioTracks().length > 0) return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = state.pipAudioCtx || new AudioCtx();
    state.pipAudioCtx = ctx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const dest = ctx.createMediaStreamDestination();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 100;
    gain.gain.value = 0.00001; // Effectively silent; keeps WebKit media session active
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    const track = dest.stream.getAudioTracks()[0];
    if (track) stream.addTrack(track);
  } catch (_err) {}
}

export function registerAutoPipMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    if (typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'LanBridge Direct P2P',
        artist: `${getOnlinePeerCount()} connected`,
        album: 'Direct WebRTC',
      });
    }
    navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
      attemptAutoEnterPip();
    });
    navigator.mediaSession.setActionHandler('play', () => {
      startKeepAliveAudio();
      const v = el['pip-video'];
      if (v && v.paused && v.srcObject) v.play().catch(() => {});
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      // Keep session alive unless user explicitly dismisses miniplayer
      if (state.prefs.autoPip && state.roomId && !state.pipDismissedByUser) {
        startKeepAliveAudio();
      }
    });
  } catch (_err) {}
}

export function armAutoPipMedia() {
  if (!state.prefs.autoPip || state.pipDismissedByUser) return;
  if (!state.roomId && !state.miniplayerOpen) return;
  ensurePipStreamReady();
  if (state.pipStream) attachSilentAudioTrackIfPossible(state.pipStream);
  if (state.pipAudioCtx && state.pipAudioCtx.state === 'suspended') {
    state.pipAudioCtx.resume().catch(() => {});
  }
  startKeepAliveAudio();
  startKeepAliveHeartbeat();
  registerAutoPipMediaSession();
  state.pipAutoArmed = true;
  syncMiniplayerUi();
}

export function attemptAutoEnterPip() {
  if (!state.prefs.autoPip || state.pipDismissedByUser) return;
  if (!state.roomId && !state.miniplayerOpen) return;
  const v = el['pip-video'];
  if (!v || isInSystemPip()) return;
  ensurePipStreamReady();
  syncMiniplayerUi();
  if (!isSystemPipSupported()) return;
  try {
    if (v.paused && v.srcObject) v.play().catch(() => {});
    if (typeof v.webkitSetPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture')) {
      v.webkitSetPresentationMode('picture-in-picture');
      state.pipActive = true;
      syncMiniplayerUi();
      return;
    }
    if (typeof v.requestPictureInPicture === 'function' && v.readyState >= 2) {
      v.requestPictureInPicture()
        .then(() => { state.pipActive = true; syncMiniplayerUi(); })
        .catch(() => {});
    }
  } catch (_err) {}
}

export function ensurePipStreamReady() {
  const c = el['pip-canvas'];
  const v = el['pip-video'];
  if (!c || !v) return false;
  startPipDrawLoop();
  if (!state.pipStream && typeof c.captureStream === 'function') {
    try {
      state.pipStream = c.captureStream(4);
      attachSilentAudioTrackIfPossible(state.pipStream);
      v.srcObject = state.pipStream;
      v.disablePictureInPicture = false;
      v.setAttribute('autopictureinpicture', '');
    } catch (_err) { return false; }
  }
  if (v.paused && v.srcObject) v.play().catch(() => {});
  return Boolean(v.srcObject);
}

export function syncMiniplayerUi() {
  const active = isInSystemPip();
  state.pipActive = active;
  if (el['keepalive-miniplayer']) el['keepalive-miniplayer'].hidden = !state.miniplayerOpen;
  if (el['miniplayer-room-label']) el['miniplayer-room-label'].textContent = 'Direct P2P';
  if (el['miniplayer-status-label']) {
    const online = getOnlinePeerCount();
    if (active) el['miniplayer-status-label'].textContent = `${online} connected · PiP on`;
    else el['miniplayer-status-label'].textContent = `${online} connected`;
  }
  if (el['btn-pip-toggle']) el['btn-pip-toggle'].textContent = active ? 'Exit PiP' : 'Float';
  if (el['btn-dock-pip']) el['btn-dock-pip'].classList.toggle('is-active', active || state.miniplayerOpen);
  if (el['btn-settings-pip']) el['btn-settings-pip'].textContent = state.miniplayerOpen ? 'Hide Floating Miniplayer' : 'Open Floating Miniplayer';
}

export function showMiniplayer() {
  state.pipDismissedByUser = false;
  state.miniplayerOpen = true;
  ensurePipStreamReady();
  if (state.pipStream) attachSilentAudioTrackIfPossible(state.pipStream);
  startKeepAliveHeartbeat();
  startKeepAliveAudio();
  registerAutoPipMediaSession();
  syncMiniplayerUi();
}

export async function exitSystemPipIfActive() {
  const v = el['pip-video'];
  try {
    if (document.pictureInPictureElement && document.exitPictureInPicture) await document.exitPictureInPicture();
    else if (v && v.webkitPresentationMode === 'picture-in-picture' && v.webkitSetPresentationMode) v.webkitSetPresentationMode('inline');
  } catch (_err) {}
  state.pipActive = false;
}

export async function hideMiniplayer({ forceExitPip = true, userDismissed = false } = {}) {
  if (userDismissed) state.pipDismissedByUser = true;
  if (forceExitPip && isInSystemPip()) await exitSystemPipIfActive();
  state.miniplayerOpen = false;
  if (!isInSystemPip()) {
    stopKeepAliveAudio();
    stopKeepAliveHeartbeat();
    if (!state.roomId) stopPipDrawLoop();
  }
  syncMiniplayerUi();
}

export async function toggleSystemPip() {
  const v = el['pip-video'];
  if (!v) return;
  if (isInSystemPip()) { await exitSystemPipIfActive(); syncMiniplayerUi(); showToast('PiP closed'); return; }
  showMiniplayer();
  if (!isSystemPipSupported()) { showToast('Miniplayer docked (system PiP unavailable in this browser)'); return; }
  try {
    if (v.paused && v.srcObject) v.play().catch(() => {});
    if (typeof v.webkitSetPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture')) {
      v.webkitSetPresentationMode('picture-in-picture');
      state.pipActive = true;
      syncMiniplayerUi();
      showToast('Miniplayer floating over apps');
      return;
    }
    if (typeof v.requestPictureInPicture === 'function') {
      if (v.readyState < 2 && v.srcObject) await v.play().catch(() => {});
      await v.requestPictureInPicture();
      state.pipActive = true;
      syncMiniplayerUi();
      showToast('Miniplayer floating over apps');
    }
  } catch (_err) {
    showToast('Tap Float again once preview starts');
    syncMiniplayerUi();
  }
}
