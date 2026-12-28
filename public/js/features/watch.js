import { STORAGE_KEYS } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { safeSendJson } from '../network/qr.js';
import { getOnlinePeerCount, isPeerSlotAlive, sendSignalToPeer } from '../network/signaling.js';
import { showToast } from '../ui/notifications.js';

const MAX_SAVED_MOVIES = 20;
const SYNC_INTERVAL_MS = 2000;
const DRIFT_TOLERANCE_SEC = 0.45;
const SAVE_THROTTLE_MS = 3000;

function formatWatchTime(sec) {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function makeFileKey(file) {
  if (!file) return '';
  return `${(file.name || 'video').toLowerCase()}::${file.size || 0}`;
}

function loadSavedProgressList() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.WATCH_PROGRESS);
    const parsed = raw ? JSON.parse(raw) : [];
    state.watch.savedList = Array.isArray(parsed)
      ? parsed.filter((x) => x && typeof x.fileKey === 'string' && Number.isFinite(x.time))
      : [];
  } catch (_err) {
    state.watch.savedList = [];
  }
}

function saveProgressEntry(force = false) {
  const w = state.watch;
  if (!w.fileKey || !w.title) return;
  const v = el['watch-video'];
  const cur = v && Number.isFinite(v.currentTime) ? v.currentTime : w.currentTime;
  const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : w.duration;
  if (!force && cur < 2 && dur <= 0) return;
  if (state.watch.savedList.length === 0) loadSavedProgressList();

  const entry = {
    fileKey: w.fileKey,
    title: w.title,
    time: Math.max(0, Math.round(cur * 10) / 10),
    duration: Math.max(0, Math.round((dur || 0) * 10) / 10),
    updatedAt: Date.now(),
  };
  const rest = w.savedList.filter((x) => x.fileKey !== entry.fileKey);
  w.savedList = [entry, ...rest].slice(0, MAX_SAVED_MOVIES);
  try {
    localStorage.setItem(STORAGE_KEYS.WATCH_PROGRESS, JSON.stringify(w.savedList));
  } catch (_err) {}
  if (state.route.view === 'watch') renderWatchProgressList();
}

function findSavedProgress(fileKey) {
  if (!fileKey) return null;
  if (state.watch.savedList.length === 0) loadSavedProgressList();
  return state.watch.savedList.find((x) => x.fileKey === fileKey) || null;
}

function removeSavedProgress(fileKey) {
  if (!fileKey) return;
  if (state.watch.savedList.length === 0) loadSavedProgressList();
  state.watch.savedList = state.watch.savedList.filter((x) => x.fileKey !== fileKey);
  try {
    localStorage.setItem(STORAGE_KEYS.WATCH_PROGRESS, JSON.stringify(state.watch.savedList));
  } catch (_err) {}
  renderWatchProgressList();
}

function broadcastWatchPacket(packet) {
  state.peers.forEach((slot) => {
    if (isPeerSlotAlive(slot)) {
      safeSendJson(slot.dc, packet);
    }
  });
}

function isControllerMode() {
  const m = state.watch.mode;
  return m === 'live-file' || m === 'live-screen' || m === 'local-sync';
}

function buildWatchSyncPacket(reason = 'heartbeat') {
  const w = state.watch;
  const v = el['watch-video'];
  const currentTime = v && Number.isFinite(v.currentTime) ? v.currentTime : w.currentTime;
  const duration = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : w.duration;
  const paused = v ? Boolean(v.paused) : w.paused;
  const playbackRate = v && Number.isFinite(v.playbackRate) ? v.playbackRate : w.playbackRate;
  w.currentTime = currentTime;
  w.duration = duration;
  w.paused = paused;
  w.playbackRate = playbackRate;
  return {
    kind: 'watch-sync',
    reason,
    mode: w.mode,
    title: w.title,
    fileKey: w.fileKey,
    currentTime,
    duration,
    paused,
    playbackRate,
    fromId: state.selfId,
    fromName: state.selfName,
    sentAt: Date.now(),
  };
}

export function broadcastWatchSyncNow(reason = 'manual') {
  if (state.watch.mode === 'idle') return;
  broadcastWatchPacket(buildWatchSyncPacket(reason));
  saveProgressEntry(true);
}

function startWatchTimers() {
  stopWatchTimers();
  state.watch.syncTimer = setInterval(() => {
    const w = state.watch;
    if (w.mode === 'idle' || w.mode === 'receiving') return;
    if (getOnlinePeerCount() > 0) {
      broadcastWatchPacket(buildWatchSyncPacket('heartbeat'));
    }
  }, SYNC_INTERVAL_MS);
  state.watch.saveTimer = setInterval(() => {
    if (state.watch.mode !== 'idle') saveProgressEntry(false);
  }, SAVE_THROTTLE_MS);
}

function stopWatchTimers() {
  if (state.watch.syncTimer) { clearInterval(state.watch.syncTimer); state.watch.syncTimer = null; }
  if (state.watch.saveTimer) { clearInterval(state.watch.saveTimer); state.watch.saveTimer = null; }
}

function suppressEmit(ms = 450) {
  state.watch.suppressEmitUntil = Date.now() + ms;
}

function isEmitSuppressed() {
  return Date.now() < (state.watch.suppressEmitUntil || 0);
}

function clearLocalMediaUrl() {
  if (state.watch.localUrl) {
    try { URL.revokeObjectURL(state.watch.localUrl); } catch (_err) {}
    state.watch.localUrl = null;
  }
}

function clearStreamTracksOnPeer(slot) {
  if (!slot || !slot.pc) return;
  if (Array.isArray(slot.watchSenders) && slot.watchSenders.length > 0) {
    slot.watchSenders.forEach((sender) => {
      try { slot.pc.removeTrack(sender); } catch (_err) {}
    });
    slot.watchSenders = [];
    renegotiateMediaWithPeer(slot);
  }
}

function renegotiateMediaWithPeer(slot) {
  if (!slot || !slot.pc || !isPeerSlotAlive(slot) || slot.makingOffer) return;
  slot.makingOffer = true;
  slot.pc
    .createOffer()
    .then((offer) => slot.pc.setLocalDescription(offer))
    .then(() => {
      const pkt = { type: 'offer', mediaRenegotiate: true, sdp: slot.pc.localDescription };
      if (slot.dc && slot.dc.readyState === 'open') {
        safeSendJson(slot.dc, {
          kind: 'mesh-signal',
          roomId: state.roomId,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
          toId: slot.id,
          payload: pkt,
        });
      }
      sendSignalToPeer(slot.id, pkt);
    })
    .catch(() => {})
    .finally(() => { slot.makingOffer = false; });
}

function attachLiveStreamToPeer(slot) {
  const stream = state.watch.liveStream;
  if (!stream || !slot || !slot.pc || !isPeerSlotAlive(slot)) return;
  const tracks = stream.getTracks().filter((t) => t.readyState === 'live');
  if (tracks.length === 0) return;

  if (!Array.isArray(slot.watchSenders)) slot.watchSenders = [];
  const existingTrackIds = new Set(slot.watchSenders.map((s) => s.track && s.track.id).filter(Boolean));
  let added = false;
  tracks.forEach((track) => {
    if (existingTrackIds.has(track.id)) return;
    try {
      const sender = slot.pc.addTrack(track, stream);
      slot.watchSenders.push(sender);
      added = true;
    } catch (_err) {}
  });
  if (added) {
    renegotiateMediaWithPeer(slot);
  }
}

function captureStreamFromVideo(videoEl) {
  if (!videoEl) return null;
  if (typeof videoEl.captureStream === 'function') {
    return videoEl.captureStream();
  }
  if (typeof videoEl.mozCaptureStream === 'function') {
    return videoEl.mozCaptureStream();
  }
  return null;
}

function hideResumeBanner() {
  state.watch.pendingResumeTime = 0;
  if (el['watch-resume-banner']) el['watch-resume-banner'].hidden = true;
}

function showResumeBanner(savedTime) {
  state.watch.pendingResumeTime = savedTime;
  if (el['watch-resume-text']) {
    el['watch-resume-text'].textContent = `Resume from ${formatWatchTime(savedTime)}?`;
  }
  if (el['watch-resume-banner']) el['watch-resume-banner'].hidden = false;
}

export function applyWatchResume() {
  const t = state.watch.pendingResumeTime;
  const v = el['watch-video'];
  if (!v || !t) { hideResumeBanner(); return; }
  try {
    v.currentTime = t;
    state.watch.currentTime = t;
  } catch (_err) {}
  hideResumeBanner();
  broadcastWatchSyncNow('seek');
  syncWatchControlsUi();
}

export function dismissWatchResume() {
  hideResumeBanner();
}

export function stopWatchSession({ notify = true, broadcast = true } = {}) {
  const w = state.watch;
  const hadSession = w.mode !== 'idle';
  if (hadSession) saveProgressEntry(true);
  stopWatchTimers();

  if (w.liveStream && w.mode === 'live-screen') {
    w.liveStream.getTracks().forEach((t) => { try { t.stop(); } catch (_err) {} });
  }
  w.liveStream = null;
  w.remoteStream = null;
  w.remotePeerId = '';
  w.remotePeerName = '';

  state.peers.forEach((slot) => clearStreamTracksOnPeer(slot));

  const v = el['watch-video'];
  if (v) {
    try { v.pause(); } catch (_err) {}
    v.srcObject = null;
    v.removeAttribute('src');
    try { v.load(); } catch (_err) {}
  }
  clearLocalMediaUrl();
  hideResumeBanner();

  w.mode = 'idle';
  w.title = '';
  w.fileKey = '';
  w.duration = 0;
  w.currentTime = 0;
  w.paused = true;
  w.playbackRate = 1;

  if (broadcast && hadSession) {
    broadcastWatchPacket({ kind: 'watch-stop', fromId: state.selfId, fromName: state.selfName });
  }
  renderWatchView();
  if (notify && hadSession) showToast('Video share stopped');
}

export async function startLiveVideoFileShare(file) {
  if (!file) return;
  const v = el['watch-video'];
  if (!v) return;
  stopWatchSession({ notify: false, broadcast: false });

  const url = URL.createObjectURL(file);
  const fileKey = makeFileKey(file);
  state.watch.localUrl = url;
  state.watch.mode = 'live-file';
  state.watch.title = file.name || 'Shared Video';
  state.watch.fileKey = fileKey;
  state.watch.paused = true;
  state.watch.playbackRate = 1;
  v.srcObject = null;
  v.src = url;
  v.muted = false;
  v.playbackRate = 1;

  const saved = findSavedProgress(fileKey);
  if (saved && saved.time >= 5 && (!saved.duration || saved.time < saved.duration - 5)) {
    showResumeBanner(saved.time);
  }

  try {
    await v.play();
    state.watch.paused = false;
  } catch (_err) {
    state.watch.paused = true;
  }

  const stream = captureStreamFromVideo(v);
  if (!stream) {
    // Graceful fallback on browsers without video.captureStream() (e.g. older iOS Safari)
    state.watch.mode = 'local-sync';
    showToast('Live video capture not supported in this browser — switched to Synced Local mode');
    startWatchTimers();
    broadcastWatchSyncNow('start');
    renderWatchView();
    return;
  }

  state.watch.liveStream = stream;
  state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
  startWatchTimers();
  broadcastWatchSyncNow('start');
  renderWatchView();
  showToast(getOnlinePeerCount() > 0 ? `Sharing "${state.watch.title}" live` : 'Ready — connect a device to watch live');
}

export async function startLiveScreenShare() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    showToast('Screen sharing is not supported on this device/browser — use Local Video Sync');
    return;
  }
  const v = el['watch-video'];
  if (!v) return;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: true,
    });
    stopWatchSession({ notify: false, broadcast: false });
    state.watch.mode = 'live-screen';
    state.watch.liveStream = stream;
    state.watch.title = 'Live Screen Share';
    state.watch.fileKey = '';
    state.watch.paused = false;
    state.watch.duration = 0;

    v.removeAttribute('src');
    v.srcObject = stream;
    v.muted = true; // avoid feedback echo on sender
    await v.play().catch(() => {});

    stream.getTracks().forEach((t) => {
      t.addEventListener('ended', () => {
        if (state.watch.liveStream === stream) {
          stopWatchSession({ notify: true, broadcast: true });
        }
      });
    });

    state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
    startWatchTimers();
    broadcastWatchSyncNow('start');
    renderWatchView();
    showToast(getOnlinePeerCount() > 0 ? 'Sharing screen live' : 'Screen ready — connect a device to watch');
  } catch (_err) {
    showToast('Screen share cancelled');
  }
}

export async function startLocalSyncedMovie(file) {
  if (!file) return;
  const v = el['watch-video'];
  if (!v) return;
  const prevRemoteTime = state.watch.mode === 'receiving' ? state.watch.currentTime : 0;
  stopWatchSession({ notify: false, broadcast: false });

  const url = URL.createObjectURL(file);
  const fileKey = makeFileKey(file);
  state.watch.localUrl = url;
  state.watch.mode = 'local-sync';
  state.watch.title = file.name || 'Local Movie';
  state.watch.fileKey = fileKey;
  state.watch.paused = true;
  state.watch.playbackRate = 1;
  v.srcObject = null;
  v.src = url;
  v.muted = false;
  v.playbackRate = 1;

  const saved = findSavedProgress(fileKey);
  const resumeAt = saved && saved.time >= 5 && (!saved.duration || saved.time < saved.duration - 5)
    ? saved.time
    : (prevRemoteTime >= 5 ? prevRemoteTime : 0);
  if (resumeAt >= 5) {
    showResumeBanner(resumeAt);
  }

  startWatchTimers();
  broadcastWatchSyncNow('start');
  renderWatchView();
  showToast(`Loaded "${state.watch.title}" for synced playback`);
}

export function handleWatchRemoteTrack(slot, evt) {
  if (!evt || !slot) return;
  const stream = (evt.streams && evt.streams[0]) || new MediaStream([evt.track]);
  const v = el['watch-video'];
  state.watch.remoteStream = stream;
  state.watch.remotePeerId = slot.id;
  state.watch.remotePeerName = slot.name || 'Peer';
  if (state.watch.mode !== 'live-file' && state.watch.mode !== 'live-screen') {
    state.watch.mode = 'receiving';
  }
  if (v) {
    v.removeAttribute('src');
    v.srcObject = stream;
    v.play()
      .then(() => {
        if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = !v.muted;
      })
      .catch(() => {
        // Fallback for autoplay policy: start muted and show one-tap Unmute
        v.muted = true;
        v.play().catch(() => {});
        if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = false;
      });
  }
  renderWatchView();
}

export function handleWatchSyncPacket(slot, packet) {
  if (!packet) return;
  const w = state.watch;
  const v = el['watch-video'];
  if (packet.kind === 'watch-state-request') {
    if (w.mode === 'live-file' || w.mode === 'live-screen') {
      attachLiveStreamToPeer(slot);
    }
    if (w.mode !== 'idle' && w.mode !== 'receiving') {
      safeSendJson(slot.dc, buildWatchSyncPacket('reply'));
    }
    return;
  }

  if (packet.kind === 'watch-stop') {
    if (w.mode === 'receiving' || w.remotePeerId === slot.id) {
      stopWatchSession({ notify: false, broadcast: false });
      showToast(`${slot.name || 'Peer'} stopped sharing video`);
    }
    return;
  }

  if (packet.kind !== 'watch-sync') return;
  w.lastRemoteSyncAt = Date.now();
  if (packet.title) w.title = packet.title;
  if (packet.fileKey && !w.fileKey) w.fileKey = packet.fileKey;
  if (Number.isFinite(packet.duration) && packet.duration > 0) w.duration = packet.duration;

  const oneWayMs = slot && Number.isFinite(slot.rttMs) ? slot.rttMs / 2 : 0;
  const rate = Number.isFinite(packet.playbackRate) && packet.playbackRate > 0 ? packet.playbackRate : 1;
  const targetTime = Math.max(
    0,
    (Number(packet.currentTime) || 0) + (packet.paused ? 0 : (oneWayMs / 1000) * rate)
  );
  w.currentTime = targetTime;
  w.paused = Boolean(packet.paused);
  w.playbackRate = rate;

  if (w.mode === 'idle') {
    w.mode = 'receiving';
    w.remotePeerId = slot.id;
    w.remotePeerName = slot.name || packet.fromName || 'Peer';
  }

  // Only drive local <video> playback when we have a local movie loaded (local-sync) or controlling playback
  if (v && (w.mode === 'local-sync' || (w.mode === 'live-file' && packet.reason !== 'heartbeat'))) {
    suppressEmit(550);
    if (Math.abs((v.playbackRate || 1) - rate) > 0.01) {
      v.playbackRate = rate;
    }
    const drift = Math.abs((v.currentTime || 0) - targetTime);
    const forceSeek = packet.reason === 'seek' || packet.reason === 'start' || packet.reason === 'manual' || packet.reason === 'reply';
    if (forceSeek || drift > DRIFT_TOLERANCE_SEC) {
      try { v.currentTime = targetTime; } catch (_err) {}
    }
    if (packet.paused && !v.paused) {
      try { v.pause(); } catch (_err) {}
    } else if (!packet.paused && v.paused && v.src) {
      v.play().catch(() => {});
    }
  }

  if (w.fileKey && w.title) {
    saveProgressEntry(false);
  }
  syncWatchControlsUi();
  if (state.route.view === 'watch') updateWatchHeaderUi();
  updateWatchNavBadge();
}

export function onWatchPeerConnected(slot) {
  if (!slot || !isPeerSlotAlive(slot)) return;
  if (state.watch.mode === 'live-file' || state.watch.mode === 'live-screen') {
    attachLiveStreamToPeer(slot);
    safeSendJson(slot.dc, buildWatchSyncPacket('reply'));
  } else if (state.watch.mode === 'local-sync') {
    safeSendJson(slot.dc, buildWatchSyncPacket('reply'));
  } else {
    safeSendJson(slot.dc, { kind: 'watch-state-request', fromId: state.selfId });
  }
  if (state.route.view === 'watch') updateWatchHeaderUi();
}

export function onWatchPeerClosed(peerId) {
  if (state.watch.remotePeerId === peerId && state.watch.mode === 'receiving') {
    state.watch.remoteStream = null;
    state.watch.remotePeerId = '';
    const v = el['watch-video'];
    if (v) v.srcObject = null;
  }
  if (state.route.view === 'watch') updateWatchHeaderUi();
}

export function bindWatchVideoEvents() {
  const v = el['watch-video'];
  if (!v) return;
  v.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(v.duration) && v.duration > 0) {
      state.watch.duration = v.duration;
    }
    syncWatchControlsUi();
  });
  v.addEventListener('timeupdate', () => {
    if (!state.watch.isSeeking && Number.isFinite(v.currentTime)) {
      state.watch.currentTime = v.currentTime;
    }
    syncWatchControlsUi();
  });
  v.addEventListener('play', () => {
    state.watch.paused = false;
    if (!isEmitSuppressed() && isControllerMode()) {
      broadcastWatchSyncNow('play');
    }
    syncWatchControlsUi();
    updateWatchNavBadge();
  });
  v.addEventListener('pause', () => {
    state.watch.paused = true;
    saveProgressEntry(true);
    if (!isEmitSuppressed() && isControllerMode()) {
      broadcastWatchSyncNow('pause');
    }
    syncWatchControlsUi();
    updateWatchNavBadge();
  });
  v.addEventListener('seeked', () => {
    state.watch.currentTime = v.currentTime || 0;
    if (!isEmitSuppressed() && isControllerMode()) {
      broadcastWatchSyncNow('seek');
    }
    syncWatchControlsUi();
  });
  v.addEventListener('ratechange', () => {
    state.watch.playbackRate = v.playbackRate || 1;
    if (!isEmitSuppressed() && isControllerMode()) {
      broadcastWatchSyncNow('rate');
    }
    syncWatchControlsUi();
  });
}

export function toggleWatchPlayPause() {
  const v = el['watch-video'];
  if (!v || state.watch.mode === 'idle') return;
  if (state.watch.mode === 'live-screen') {
    showToast('Pause the video inside the shared tab/app');
    return;
  }
  if (v.paused) v.play().catch(() => showToast('Tap video to start playback'));
  else v.pause();
}

export function seekWatchBy(deltaSec) {
  const v = el['watch-video'];
  if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
  const next = Math.max(0, Math.min(v.duration, (v.currentTime || 0) + deltaSec));
  v.currentTime = next;
  state.watch.currentTime = next;
  broadcastWatchSyncNow('seek');
  syncWatchControlsUi();
}

export function seekWatchToPercent(pct) {
  const v = el['watch-video'];
  if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
  const next = Math.max(0, Math.min(v.duration, (pct / 1000) * v.duration));
  v.currentTime = next;
  state.watch.currentTime = next;
  broadcastWatchSyncNow('seek');
  syncWatchControlsUi();
}

export function setWatchPlaybackRate(rate) {
  const v = el['watch-video'];
  const r = Number(rate);
  if (!v || !Number.isFinite(r) || r <= 0) return;
  v.playbackRate = r;
  state.watch.playbackRate = r;
  broadcastWatchSyncNow('rate');
  syncWatchControlsUi();
}

export function toggleWatchMute() {
  const v = el['watch-video'];
  if (!v) return;
  v.muted = !v.muted;
  if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = !v.muted;
  syncWatchControlsUi();
}

export function unmuteWatchVideo() {
  const v = el['watch-video'];
  if (!v) return;
  v.muted = false;
  v.play().catch(() => {});
  if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = true;
  syncWatchControlsUi();
}

export function toggleWatchFullscreen() {
  const stage = el['watch-video-stage'];
  const v = el['watch-video'];
  if (!stage) return;
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
    return;
  }
  if (typeof stage.requestFullscreen === 'function') {
    stage.requestFullscreen().catch(() => {
      if (v && typeof v.webkitEnterFullscreen === 'function') v.webkitEnterFullscreen();
    });
  } else if (v && typeof v.webkitEnterFullscreen === 'function') {
    v.webkitEnterFullscreen();
  }
}

export function forceWatchSyncNow() {
  if (state.watch.mode === 'idle') {
    broadcastWatchPacket({ kind: 'watch-state-request', fromId: state.selfId });
    showToast('Checking connected devices for active video...');
    return;
  }
  if (state.watch.mode === 'receiving') {
    broadcastWatchPacket({ kind: 'watch-state-request', fromId: state.selfId });
    showToast('Requested latest playback timestamp');
    return;
  }
  broadcastWatchSyncNow('manual');
  showToast('Synced playback with all connected devices');
}

export function updateWatchNavBadge() {
  if (el['sidebar-watch-dot']) {
    el['sidebar-watch-dot'].hidden = state.watch.mode === 'idle';
  }
}

function updateWatchHeaderUi() {
  const w = state.watch;
  const online = getOnlinePeerCount();
  if (el['watch-peers-line']) {
    el['watch-peers-line'].textContent = online === 0
      ? 'No devices connected — pair a device first to watch together'
      : `${online} ${online === 1 ? 'device' : 'devices'} synced live`;
  }
  if (el['watch-title-label']) {
    el['watch-title-label'].textContent = w.title || 'Nothing playing yet';
  }
  if (el['watch-mode-badge']) {
    const labels = {
      idle: 'Idle',
      'live-file': 'Live Stream',
      'live-screen': 'Live Screen',
      'local-sync': 'Synced Local',
      receiving: w.remotePeerName ? `Watching ${w.remotePeerName}` : 'Receiving Live',
    };
    el['watch-mode-badge'].textContent = labels[w.mode] || 'Idle';
  }
  if (el['watch-status-dot']) {
    const active = w.mode !== 'idle';
    el['watch-status-dot'].className = `live-health-dot ${active && online > 0 ? 'is-ok' : (active ? 'is-checking' : '')}`;
  }
  if (el['watch-status-text']) {
    if (w.mode === 'idle') el['watch-status-text'].textContent = online > 0 ? 'Ready to watch' : 'Offline';
    else if (online > 0) el['watch-status-text'].textContent = w.paused ? 'Paused · Synced' : 'Live · Synced';
    else el['watch-status-text'].textContent = 'Waiting for peer';
  }
}

export function syncWatchControlsUi() {
  const w = state.watch;
  const v = el['watch-video'];
  const active = w.mode !== 'idle';
  const isScreen = w.mode === 'live-screen';
  const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : w.duration;
  const cur = v && Number.isFinite(v.currentTime) ? v.currentTime : w.currentTime;

  if (el['watch-empty-overlay']) el['watch-empty-overlay'].hidden = active;
  if (el['watch-controls']) el['watch-controls'].hidden = !active;
  if (el['btn-watch-stop']) el['btn-watch-stop'].hidden = !active;
  if (el['btn-watch-play']) {
    el['btn-watch-play'].textContent = (v ? v.paused : w.paused) ? 'Play' : 'Pause';
    el['btn-watch-play'].disabled = isScreen;
  }
  if (el['btn-watch-back10']) el['btn-watch-back10'].disabled = isScreen || dur <= 0;
  if (el['btn-watch-fwd10']) el['btn-watch-fwd10'].disabled = isScreen || dur <= 0;
  if (el['watch-seek']) {
    el['watch-seek'].disabled = isScreen || dur <= 0;
    if (!w.isSeeking) {
      el['watch-seek'].value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0';
    }
  }
  if (el['watch-time-cur']) el['watch-time-cur'].textContent = formatWatchTime(cur);
  if (el['watch-time-dur']) el['watch-time-dur'].textContent = dur > 0 ? formatWatchTime(dur) : 'LIVE';
  if (el['watch-rate-select']) {
    el['watch-rate-select'].value = String(v ? v.playbackRate : w.playbackRate);
    el['watch-rate-select'].disabled = isScreen;
  }
  if (el['btn-watch-mute']) {
    el['btn-watch-mute'].textContent = v && v.muted ? 'Unmute' : 'Mute';
  }
}

export function renderWatchProgressList() {
  const listEl = el['watch-progress-list'];
  if (!listEl) return;
  loadSavedProgressList();
  listEl.innerHTML = '';
  if (state.watch.savedList.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-copy';
    empty.textContent = 'Your saved movie progress will appear here automatically so you can pick up where you left off.';
    listEl.appendChild(empty);
    return;
  }

  state.watch.savedList.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'watch-progress-row';

    const info = document.createElement('div');
    info.className = 'watch-progress-info';
    const title = document.createElement('span');
    title.className = 'watch-progress-title';
    title.textContent = item.title || 'Movie';
    const meta = document.createElement('span');
    meta.className = 'watch-progress-meta tabular-nums';
    const pct = item.duration > 0 ? Math.min(100, Math.round((item.time / item.duration) * 100)) : 0;
    meta.textContent = item.duration > 0
      ? `${formatWatchTime(item.time)} / ${formatWatchTime(item.duration)} (${pct}%)`
      : `Saved at ${formatWatchTime(item.time)}`;

    const bar = document.createElement('div');
    bar.className = 'watch-progress-bar';
    const fill = document.createElement('div');
    fill.className = 'watch-progress-fill';
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);

    info.appendChild(title);
    info.appendChild(meta);
    info.appendChild(bar);

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'btn-ghost btn-xs';
    rm.textContent = 'Remove';
    rm.addEventListener('click', () => removeSavedProgress(item.fileKey));

    row.appendChild(info);
    row.appendChild(rm);
    listEl.appendChild(row);
  });
}

export function renderWatchView() {
  updateWatchHeaderUi();
  syncWatchControlsUi();
  renderWatchProgressList();
  updateWatchNavBadge();
}
