import { STORAGE_KEYS } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { safeSendJson } from '../network/qr.js';
import { getOnlinePeerCount, isPeerSlotAlive, sendSignalToPeer } from '../network/signaling.js';
import { showToast } from '../ui/notifications.js';
import {
  cancelWatchFileSends,
  ensureWatchFileOnAllPeers,
  ensureWatchFileOnPeer,
  handleWatchFilePacket,
  removeCurrentWatchCopy,
  renderWatchFileSyncUi,
  saveCurrentWatchCopy,
  setWatchFileReadyHandler,
} from './watch-files.js';

export { handleWatchFilePacket, removeCurrentWatchCopy, saveCurrentWatchCopy };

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
    if (w.mode === 'idle' || w.mode === 'receiving' || w.autoLoadedFromHost) return;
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

function stopCanvasCapture() {
  const w = state.watch;
  if (w.canvasCaptureTimer) {
    clearInterval(w.canvasCaptureTimer);
    w.canvasCaptureTimer = null;
  }
  if (w.captureFallbackActive && w.liveStream) {
    w.liveStream.getTracks().forEach((t) => { try { t.stop(); } catch (_err) {} });
  }
  w.captureFallbackActive = false;
  if (w.canvasCaptureEl) {
    w.canvasCaptureEl = null;
  }
}

function detachLiveStreamTrackListener() {
  const w = state.watch;
  if (w.liveStream && w.liveStreamTrackListener) {
    try { w.liveStream.removeEventListener('addtrack', w.liveStreamTrackListener); } catch (_err) {}
  }
  w.liveStreamTrackListener = null;
}

function clearStreamTracksOnPeer(slot) {
  if (!slot || !slot.pc) return;
  if (slot.renegRetryTimer) {
    clearTimeout(slot.renegRetryTimer);
    slot.renegRetryTimer = null;
  }
  if (Array.isArray(slot.watchSenders) && slot.watchSenders.length > 0) {
    slot.watchSenders.forEach((sender) => {
      try { slot.pc.removeTrack(sender); } catch (_err) {}
    });
    slot.watchSenders = [];
    renegotiateMediaWithPeer(slot);
  }
}

export function flushPendingWatchRenegotiation(slot) {
  if (!slot || !slot.pc || !isPeerSlotAlive(slot)) return;
  if (slot.renegRetryTimer) {
    clearTimeout(slot.renegRetryTimer);
    slot.renegRetryTimer = null;
  }
  if (slot.makingOffer || slot.pc.signalingState !== 'stable') {
    slot.pendingRenegotiate = true;
    slot.renegRetryTimer = setTimeout(() => {
      slot.renegRetryTimer = null;
      if (slot.pendingRenegotiate) flushPendingWatchRenegotiation(slot);
    }, 250);
    return;
  }
  slot.pendingRenegotiate = false;
  renegotiateMediaWithPeer(slot);
}

function scheduleRenegRetry(slot, delayMs = 250) {
  if (!slot) return;
  slot.pendingRenegotiate = true;
  if (slot.renegRetryTimer) return;
  slot.renegRetryTimer = setTimeout(() => {
    slot.renegRetryTimer = null;
    if (slot.pendingRenegotiate) flushPendingWatchRenegotiation(slot);
  }, delayMs);
}

function renegotiateMediaWithPeer(slot) {
  if (!slot || !slot.pc || !isPeerSlotAlive(slot)) return;
  if (slot.makingOffer || slot.pc.signalingState !== 'stable') {
    scheduleRenegRetry(slot, 250);
    return;
  }
  slot.makingOffer = true;
  slot.pendingRenegotiate = false;
  slot.pc
    .createOffer()
    .then((offer) => slot.pc.setLocalDescription(offer))
    .then(() => {
      const pkt = { type: 'offer', mediaRenegotiate: true, sdp: slot.pc.localDescription };
      sendSignalToPeer(slot.id, pkt);
    })
    .catch((err) => {
      console.warn('[LanBridge] Media renegotiation failed:', err);
      if (isPeerSlotAlive(slot)) scheduleRenegRetry(slot, 400);
    })
    .finally(() => {
      slot.makingOffer = false;
      if (slot.pendingRenegotiate && slot.pc && slot.pc.signalingState === 'stable') {
        flushPendingWatchRenegotiation(slot);
      }
    });
}

function attachLiveStreamToPeer(slot, { forceReneg = false } = {}) {
  const stream = state.watch.liveStream;
  if (!stream || !slot || !slot.pc || !isPeerSlotAlive(slot)) return;

  if (!Array.isArray(slot.watchSenders)) slot.watchSenders = [];
  let changed = false;

  // Prune senders whose track ended so switching videos always attaches fresh tracks
  const aliveSenders = [];
  slot.watchSenders.forEach((sender) => {
    if (!sender.track || sender.track.readyState === 'ended') {
      try { slot.pc.removeTrack(sender); } catch (_err) {}
      changed = true;
    } else {
      aliveSenders.push(sender);
    }
  });
  slot.watchSenders = aliveSenders;

  const tracks = stream.getTracks().filter((t) => t.readyState === 'live');
  const existingTrackIds = new Set(slot.watchSenders.map((s) => s.track && s.track.id).filter(Boolean));
  tracks.forEach((track) => {
    if (existingTrackIds.has(track.id)) return;
    try {
      const sender = slot.pc.addTrack(track, stream);
      slot.watchSenders.push(sender);
      changed = true;
    } catch (err) {
      console.warn('[LanBridge] addTrack failed:', err);
    }
  });

  if (changed || (forceReneg && slot.watchSenders.length > 0)) {
    renegotiateMediaWithPeer(slot);
  }
}

function bindLiveStreamTrackListener(stream) {
  if (!stream) return;
  detachLiveStreamTrackListener();
  const onAddTrack = () => {
    if (state.watch.liveStream !== stream) return;
    state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
  };
  stream.addEventListener('addtrack', onAddTrack);
  state.watch.liveStreamTrackListener = onAddTrack;
}

function captureStreamFromVideo(videoEl) {
  if (!videoEl) return null;
  try {
    if (typeof videoEl.captureStream === 'function') {
      return videoEl.captureStream();
    }
    if (typeof videoEl.mozCaptureStream === 'function') {
      return videoEl.mozCaptureStream();
    }
  } catch (err) {
    console.warn('[LanBridge] video captureStream failed:', err);
  }
  return null;
}

function startCanvasCaptureFallback(videoEl) {
  if (!videoEl || state.watch.mode !== 'live-file') return false;
  const probe = document.createElement('canvas');
  if (typeof probe.captureStream !== 'function') return false;

  stopCanvasCapture();
  const drawFrame = () => {
    if (state.watch.mode !== 'live-file') {
      stopCanvasCapture();
      return;
    }
    const vw = videoEl.videoWidth || 0;
    const vh = videoEl.videoHeight || 0;
    if (vw > 0 && vh > 0 && videoEl.readyState >= 2) {
      const scale = vw > 1280 ? 1280 / vw : 1;
      const cw = Math.max(2, Math.round(vw * scale));
      const ch = Math.max(2, Math.round(vh * scale));
      if (probe.width !== cw || probe.height !== ch) {
        probe.width = cw;
        probe.height = ch;
      }
      const ctx = probe.getContext('2d');
      if (ctx) {
        try { ctx.drawImage(videoEl, 0, 0, cw, ch); } catch (_err) {}
      }
    }
  };

  drawFrame();
  let stream;
  try {
    stream = probe.captureStream(24);
  } catch (err) {
    console.warn('[LanBridge] canvas captureStream failed:', err);
    return false;
  }
  if (!stream || stream.getVideoTracks().length === 0) return false;

  detachLiveStreamTrackListener();
  state.watch.canvasCaptureEl = probe;
  state.watch.captureFallbackActive = true;
  state.watch.liveStream = stream;
  state.watch.canvasCaptureTimer = setInterval(drawFrame, 42);
  bindLiveStreamTrackListener(stream);
  state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
  showToast('Streaming video frames via compatibility mode (use Sync Local File for full audio)');
  return true;
}

function waitForVideoReady(videoEl, timeoutMs = 1500) {
  if (!videoEl) return Promise.resolve(false);
  if (videoEl.readyState >= 2 && videoEl.videoWidth > 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      videoEl.removeEventListener('loadeddata', onReady);
      videoEl.removeEventListener('canplay', onReady);
      videoEl.removeEventListener('playing', onReady);
      resolve(ok);
    };
    const onReady = () => {
      if (videoEl.readyState >= 2 && videoEl.videoWidth > 0) done(true);
    };
    const timer = setTimeout(() => done(videoEl.readyState >= 2 && videoEl.videoWidth > 0), timeoutMs);
    videoEl.addEventListener('loadeddata', onReady);
    videoEl.addEventListener('canplay', onReady);
    videoEl.addEventListener('playing', onReady);
  });
}

function ensureLiveCaptureAttached() {
  const w = state.watch;
  const v = el['watch-video'];
  if (w.mode !== 'live-file' || !v) return;
  if (w.captureFallbackActive) {
    state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
    return;
  }
  let stream = w.liveStream;
  if (!stream) {
    stream = captureStreamFromVideo(v);
    if (stream) {
      w.liveStream = stream;
      bindLiveStreamTrackListener(stream);
    }
  }
  if (stream && stream.getTracks().some((t) => t.readyState === 'live')) {
    state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
  } else if (v.readyState >= 2 && v.videoWidth > 0) {
    if (!startCanvasCaptureFallback(v) && w.mode === 'live-file') {
      w.mode = 'local-sync';
      showToast('Live capture unavailable — switched to Synced Local mode');
      broadcastWatchSyncNow('start');
      renderWatchView();
    }
  }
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
  detachLiveStreamTrackListener();
  stopCanvasCapture();

  if (w.liveStream && w.mode === 'live-screen') {
    w.liveStream.getTracks().forEach((t) => { try { t.stop(); } catch (_err) {} });
  }
  w.liveStream = null;
  if (w.remoteStream) {
    w.remoteStream.getTracks().forEach((t) => {
      try { w.remoteStream.removeTrack(t); } catch (_err) {}
    });
  }
  w.remoteStream = null;
  w.remotePeerId = '';
  w.remotePeerName = '';
  w.remoteMode = '';
  w.hasRemoteFrames = false;
  w.lastStreamReqAt = 0;
  w.localFile = null;
  w.fileSize = 0;
  w.fileMime = '';
  w.autoLoadedFromHost = false;
  w.incomingTransfer = null;

  cancelWatchFileSends();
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

function loadAutoSyncedWatchFile(blob, { fileKey, name, size, mime, slot, fromCache = false } = {}) {
  if (!blob) return;
  const v = el['watch-video'];
  if (!v) return;
  const w = state.watch;
  const resumeAt = Math.max(0, Number(w.currentTime) || 0);
  const shouldPlay = !w.paused;
  const targetRate = Number.isFinite(w.playbackRate) && w.playbackRate > 0 ? w.playbackRate : 1;

  detachLiveStreamTrackListener();
  stopCanvasCapture();
  w.liveStream = null;
  if (w.remoteStream) {
    w.remoteStream.getTracks().forEach((t) => {
      try { w.remoteStream.removeTrack(t); } catch (_err) {}
    });
  }
  w.remoteStream = null;
  w.hasRemoteFrames = false;
  clearLocalMediaUrl();

  const url = URL.createObjectURL(blob);
  w.localUrl = url;
  w.localFile = blob;
  w.fileKey = fileKey || makeFileKey(blob);
  w.fileSize = size || blob.size || 0;
  w.fileMime = mime || blob.type || 'video/mp4';
  w.title = name || w.title || blob.name || 'Shared Video';
  w.autoLoadedFromHost = true;
  w.mode = 'local-sync';
  if (slot) {
    w.remotePeerId = slot.id;
    w.remotePeerName = slot.name || w.remotePeerName || 'Peer';
  }
  if (w.fileKey) w.cachedFiles.set(w.fileKey, blob);

  suppressEmit(750);
  v.srcObject = null;
  v.src = url;
  v.muted = false;
  v.playbackRate = targetRate;

  const onReady = () => {
    v.removeEventListener('loadedmetadata', onReady);
    suppressEmit(750);
    if (resumeAt > 0.2) {
      try { v.currentTime = resumeAt; } catch (_err) {}
    }
    if (Math.abs((v.playbackRate || 1) - targetRate) > 0.01) {
      v.playbackRate = targetRate;
    }
    if (shouldPlay) {
      v.play()
        .then(() => {
          if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = !v.muted;
        })
        .catch(() => {
          v.muted = true;
          v.play().catch(() => {});
          if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = false;
        });
    }
    syncWatchControlsUi();
  };
  v.addEventListener('loadedmetadata', onReady);

  startWatchTimers();
  renderWatchView();
  showToast(
    fromCache
      ? `Found "${w.title}" on this device — synced!`
      : `Downloaded "${w.title}" — switched to full-quality synced playback`
  );
}

setWatchFileReadyHandler(loadAutoSyncedWatchFile);

export async function startLiveVideoFileShare(file) {
  if (!file) return;
  const v = el['watch-video'];
  if (!v) return;
  stopWatchSession({ notify: false, broadcast: false });

  const url = URL.createObjectURL(file);
  const fileKey = makeFileKey(file);
  state.watch.localUrl = url;
  state.watch.localFile = file;
  state.watch.fileSize = file.size || 0;
  state.watch.fileMime = file.type || 'video/mp4';
  state.watch.autoLoadedFromHost = false;
  state.watch.cachedFiles.set(fileKey, file);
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

  // Wait briefly for the first decoded frame so captureStream() yields live video/audio tracks
  await waitForVideoReady(v, 1500);
  if (state.watch.mode !== 'live-file' || state.watch.localUrl !== url) return;

  const stream = captureStreamFromVideo(v);
  if (stream) {
    state.watch.liveStream = stream;
    bindLiveStreamTrackListener(stream);
    if (stream.getTracks().some((t) => t.readyState === 'live')) {
      state.peers.forEach((slot) => attachLiveStreamToPeer(slot));
    } else if (v.readyState >= 2 && v.videoWidth > 0) {
      setTimeout(() => {
        if (state.watch.mode !== 'live-file' || state.watch.captureFallbackActive || state.watch.liveStream !== stream) return;
        const hasVideo = stream.getVideoTracks().some((t) => t.readyState === 'live');
        if (!hasVideo && v.readyState >= 2 && v.videoWidth > 0) {
          startCanvasCaptureFallback(v);
        }
      }, 1500);
    }
  } else if (!startCanvasCaptureFallback(v)) {
    // Graceful fallback on browsers without video.captureStream() or canvas.captureStream()
    state.watch.mode = 'local-sync';
    showToast('Live video capture not supported — sending video file automatically to paired devices');
    startWatchTimers();
    broadcastWatchSyncNow('start');
    ensureWatchFileOnAllPeers();
    renderWatchView();
    return;
  }

  startWatchTimers();
  broadcastWatchSyncNow('start');
  ensureWatchFileOnAllPeers();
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
  state.watch.localFile = file;
  state.watch.fileSize = file.size || 0;
  state.watch.fileMime = file.type || 'video/mp4';
  state.watch.autoLoadedFromHost = false;
  state.watch.cachedFiles.set(fileKey, file);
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
  ensureWatchFileOnAllPeers();
  renderWatchView();
  showToast(`Loaded "${state.watch.title}" — checking paired devices`);
}

export function handleWatchRemoteTrack(slot, evt) {
  if (!evt || !slot || !evt.track) return;
  const w = state.watch;
  const v = el['watch-video'];

  // Keep a single persistent MediaStream so separate audio & video ontrack calls never overwrite each other
  if (!w.remoteStream || w.remotePeerId !== slot.id) {
    w.remoteStream = new MediaStream();
    w.hasRemoteFrames = false;
  }
  const stream = w.remoteStream;

  // Drop ended tracks of the same kind so switching videos cleanly replaces old streams
  stream.getTracks().forEach((existing) => {
    if (existing.kind === evt.track.kind && existing.readyState === 'ended') {
      try { stream.removeTrack(existing); } catch (_err) {}
    }
  });

  const existingIds = new Set(stream.getTracks().map((t) => t.id));
  if (!existingIds.has(evt.track.id)) {
    stream.addTrack(evt.track);
    existingIds.add(evt.track.id);
  }
  if (evt.streams && evt.streams[0]) {
    evt.streams[0].getTracks().forEach((t) => {
      if (!existingIds.has(t.id) && t.readyState === 'live') {
        stream.addTrack(t);
        existingIds.add(t.id);
      }
    });
  }

  w.remotePeerId = slot.id;
  w.remotePeerName = slot.name || 'Peer';
  if (w.mode !== 'live-file' && w.mode !== 'live-screen') {
    w.mode = 'receiving';
  }
  if (!w.remoteMode || w.remoteMode === 'local-sync') {
    w.remoteMode = 'live-file';
  }

  if (v) {
    v.removeAttribute('src');
    if (v.srcObject !== stream) {
      v.srcObject = stream;
    }
    const tryPlay = () => {
      if (w.mode !== 'receiving' || v.srcObject !== stream) return;
      v.play()
        .then(() => {
          if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = !v.muted;
          if (v.videoWidth > 0 && v.readyState >= 2) {
            w.hasRemoteFrames = true;
            syncWatchControlsUi();
          }
        })
        .catch(() => {
          // Fallback for autoplay policy: start muted and show one-tap Unmute
          v.muted = true;
          v.play().catch(() => {});
          if (el['watch-unmute-btn']) el['watch-unmute-btn'].hidden = false;
        });
    };
    tryPlay();
    evt.track.onunmute = () => {
      if (evt.track.kind === 'video' && v.videoWidth > 0 && v.readyState >= 2) {
        w.hasRemoteFrames = true;
      }
      tryPlay();
      syncWatchControlsUi();
    };
    evt.track.onended = () => {
      try { stream.removeTrack(evt.track); } catch (_err) {}
      if (evt.track.kind === 'video' && stream.getVideoTracks().every((t) => t.readyState === 'ended')) {
        w.hasRemoteFrames = false;
        syncWatchControlsUi();
      }
    };
  }
  renderWatchView();
}

export function handleWatchSyncPacket(slot, packet) {
  if (!packet) return;
  const w = state.watch;
  const v = el['watch-video'];
  if (packet.kind === 'watch-state-request') {
    if (w.mode === 'live-file') {
      ensureLiveCaptureAttached();
      attachLiveStreamToPeer(slot, { forceReneg: Boolean(packet.force) });
    } else if (w.mode === 'live-screen') {
      attachLiveStreamToPeer(slot, { forceReneg: Boolean(packet.force) });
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
  if (packet.mode) w.remoteMode = packet.mode;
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

  // Clear stale remote stream if host switched to local-sync
  if (w.mode === 'receiving' && w.remoteMode === 'local-sync') {
    w.hasRemoteFrames = false;
    if (v && v.srcObject) {
      v.srcObject = null;
    }
  }

  // Auto-request stream tracks if receiver knows a live share is active but frames haven't arrived yet
  if (
    w.mode === 'receiving' &&
    (w.remoteMode === 'live-file' || w.remoteMode === 'live-screen') &&
    !w.hasRemoteFrames &&
    Date.now() - (w.lastStreamReqAt || 0) > 2500
  ) {
    w.lastStreamReqAt = Date.now();
    safeSendJson(slot.dc, { kind: 'watch-state-request', fromId: state.selfId, force: true });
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
  if (state.watch.mode === 'live-file') {
    ensureLiveCaptureAttached();
    attachLiveStreamToPeer(slot);
    safeSendJson(slot.dc, buildWatchSyncPacket('reply'));
    ensureWatchFileOnPeer(slot);
  } else if (state.watch.mode === 'live-screen') {
    attachLiveStreamToPeer(slot);
    safeSendJson(slot.dc, buildWatchSyncPacket('reply'));
  } else if (state.watch.mode === 'local-sync') {
    safeSendJson(slot.dc, buildWatchSyncPacket('reply'));
    ensureWatchFileOnPeer(slot);
  } else {
    safeSendJson(slot.dc, { kind: 'watch-state-request', fromId: state.selfId });
  }
  if (state.route.view === 'watch') updateWatchHeaderUi();
}

export function onWatchPeerClosed(peerId) {
  cancelWatchFileSends(peerId);
  if (state.watch.incomingTransfer && state.watch.incomingTransfer.peerId === peerId) {
    state.watch.incomingTransfer = null;
  }
  if (state.watch.remotePeerId === peerId && state.watch.mode === 'receiving') {
    state.watch.remoteStream = null;
    state.watch.remotePeerId = '';
    state.watch.hasRemoteFrames = false;
    state.watch.remoteMode = '';
    const v = el['watch-video'];
    if (v) v.srcObject = null;
    syncWatchControlsUi();
  }
  renderWatchFileSyncUi();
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
  const onFrameReady = () => {
    if (state.watch.mode === 'receiving' && v.srcObject && v.videoWidth > 0) {
      state.watch.hasRemoteFrames = true;
    } else if (state.watch.mode === 'live-file') {
      ensureLiveCaptureAttached();
    }
    syncWatchControlsUi();
  };
  v.addEventListener('loadeddata', onFrameReady);
  v.addEventListener('playing', onFrameReady);
  v.addEventListener('resize', onFrameReady);
  v.addEventListener('timeupdate', () => {
    if (!state.watch.isSeeking && Number.isFinite(v.currentTime)) {
      state.watch.currentTime = v.currentTime;
    }
    syncWatchControlsUi();
  });
  v.addEventListener('play', () => {
    state.watch.paused = false;
    if (state.watch.mode === 'live-file') {
      ensureLiveCaptureAttached();
    }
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
    broadcastWatchPacket({ kind: 'watch-state-request', fromId: state.selfId, force: true });
    showToast('Checking connected devices for active video...');
    return;
  }
  if (state.watch.mode === 'receiving') {
    state.watch.lastStreamReqAt = Date.now();
    broadcastWatchPacket({ kind: 'watch-state-request', fromId: state.selfId, force: true });
    showToast('Requested live video stream...');
    return;
  }
  if (state.watch.mode === 'live-file') {
    ensureLiveCaptureAttached();
    ensureWatchFileOnAllPeers();
  } else if (state.watch.mode === 'local-sync' && !state.watch.autoLoadedFromHost) {
    ensureWatchFileOnAllPeers();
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
  if (el['watch-wait-overlay']) {
    const hasFrames = w.hasRemoteFrames || Boolean(v && v.srcObject && v.videoWidth > 0 && v.readyState >= 2);
    const inc = w.incomingTransfer;
    const showWait = w.mode === 'receiving' && !hasFrames;
    el['watch-wait-overlay'].hidden = !showWait;
    if (showWait) {
      const peerLabel = w.remotePeerName || 'Peer';
      if (inc) {
        if (el['watch-wait-spinner']) el['watch-wait-spinner'].hidden = false;
        if (el['watch-wait-title']) el['watch-wait-title'].textContent = `Syncing "${inc.name || w.title || 'video'}" to this device...`;
        if (el['watch-wait-text']) {
          el['watch-wait-text'].textContent = `${inc.pct}% received from ${inc.peerName || peerLabel} — playback starts automatically once ready.`;
        }
        if (el['btn-watch-wait-action']) el['btn-watch-wait-action'].textContent = 'Sync Now';
        if (el['btn-watch-wait-local']) el['btn-watch-wait-local'].hidden = false;
      } else if (w.remoteMode === 'local-sync') {
        if (el['watch-wait-spinner']) el['watch-wait-spinner'].hidden = false;
        if (el['watch-wait-title']) el['watch-wait-title'].textContent = `${peerLabel} is sharing ${w.title || 'a movie'}`;
        if (el['watch-wait-text']) el['watch-wait-text'].textContent = 'Waiting for automatic video transfer to start — or pick your own local copy below.';
        if (el['btn-watch-wait-action']) el['btn-watch-wait-action'].textContent = 'Sync Local File';
        if (el['btn-watch-wait-local']) el['btn-watch-wait-local'].hidden = true;
      } else {
        if (el['watch-wait-spinner']) el['watch-wait-spinner'].hidden = false;
        if (el['watch-wait-title']) el['watch-wait-title'].textContent = `Connecting live video from ${peerLabel}...`;
        if (el['watch-wait-text']) {
          el['watch-wait-text'].textContent = w.title
            ? `Waiting for video frames for "${w.title}". If the host has not pressed Play yet, video starts once frames flow.`
            : 'Waiting for video frames from your paired device.';
        }
        if (el['btn-watch-wait-action']) el['btn-watch-wait-action'].textContent = 'Retry Stream';
        if (el['btn-watch-wait-local']) el['btn-watch-wait-local'].hidden = false;
      }
    }
  }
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
  renderWatchFileSyncUi();
  renderWatchProgressList();
  updateWatchNavBadge();
}
