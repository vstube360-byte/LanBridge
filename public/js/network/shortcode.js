import { DATA_CHANNEL_NAME, DEFAULT_LOCAL_STORE_ID } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { showToast } from '../ui/notifications.js';
import { closePeerSlot, createMeshPeerSlot, handleIncomingMeshSignal, wireMeshDataChannel } from './mesh.js';
import { enterRoom } from './room.js';
import { isPeerSlotAlive, startSignalingForRoom } from './signaling.js';

const PAIR_PIN_TTL_MS = 10 * 60 * 1000;
const PAIR_PIN_POLL_MS = 800;

export function normalizePairCode(raw) {
  return String(raw || '').replace(/\D/g, '').slice(0, 4);
}

export function generateShortPairCode() {
  const bytes = new Uint32Array(1);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return String(bytes[0] % 10000).padStart(4, '0');
  }
  return String(Math.floor(Math.random() * 10000)).padStart(4, '0');
}

export function codeMailboxId(code) {
  const norm = normalizePairCode(code);
  return norm.length === 4 ? `pin-${norm}` : '';
}

function ensureBroadcastChannel() {
  if (!state.signalBroadcastChannel) {
    startSignalingForRoom(state.roomId || DEFAULT_LOCAL_STORE_ID);
  }
}

export function sendCodeSignal(toId, payload, explicitCode = '', attempt = 0) {
  const code = normalizePairCode(explicitCode || state.activeCodePeers.get(toId) || (state.pairingCodeSession && state.pairingCodeSession.code));
  const roomId = codeMailboxId(code);
  if (!roomId || !toId) return false;
  if (attempt === 0 && state.signalBroadcastChannel) {
    try {
      state.signalBroadcastChannel.postMessage({
        kind: 'code-signal',
        code,
        fromId: state.selfId,
        fromName: state.selfName,
        toneIndex: state.selfToneIndex,
        toId,
        payload,
      });
    } catch (_err) {}
  }
  fetch('/api/signal/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      roomId,
      fromId: state.selfId,
      fromName: state.selfName,
      toId,
      payload,
    }),
  })
    .then((res) => {
      if (!res.ok && attempt < 2) {
        setTimeout(() => sendCodeSignal(toId, payload, code, attempt + 1), 600);
      }
    })
    .catch(() => {
      if (attempt < 2) {
        setTimeout(() => sendCodeSignal(toId, payload, code, attempt + 1), 600);
      }
    });
  return true;
}

function broadcastCodeSignal(code, payload) {
  if (!state.signalBroadcastChannel) return;
  try {
    state.signalBroadcastChannel.postMessage({
      kind: 'code-signal',
      code: normalizePairCode(code),
      fromId: state.selfId,
      fromName: state.selfName,
      toneIndex: state.selfToneIndex,
      toId: '*',
      payload,
    });
  } catch (_err) {}
}

function leaveCodeMailbox(code) {
  const pin = normalizePairCode(code);
  if (pin.length !== 4) return;
  fetch('/api/pair-pin/leave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin, peerId: state.selfId }),
  }).catch(() => {});
}

function formatRemainingMs(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

export function syncShortCodeUi() {
  const s = state.pairingCodeSession;
  if (el['code-idle-wrap']) el['code-idle-wrap'].hidden = Boolean(s && s.role === 'host');
  if (el['code-active-wrap']) el['code-active-wrap'].hidden = !(s && s.role === 'host');
  if (s && s.role === 'host') {
    if (el['code-display-value']) el['code-display-value'].textContent = s.code;
    if (el['code-timer-line']) {
      const rem = Math.max(0, s.expiresAt - Date.now());
      el['code-timer-line'].textContent = `Expires in ${formatRemainingMs(rem)}`;
    }
    if (el['code-status-line']) {
      el['code-status-line'].textContent = s.statusText || (s.serverOk === false
        ? 'Server offline — works on same device or use QR below'
        : 'Type this 4-digit code on the other device');
    }
  }
  if (el['code-join-status']) {
    if (s && s.role === 'join') {
      el['code-join-status'].hidden = false;
      el['code-join-status'].textContent = s.statusText || `Connecting with ${s.code}...`;
    } else if (!el['code-join-status'].dataset.persistMsg) {
      el['code-join-status'].hidden = true;
    }
  }
  if (el['btn-code-join']) {
    const joining = Boolean(s && s.role === 'join');
    el['btn-code-join'].disabled = joining;
    el['btn-code-join'].textContent = joining ? 'Connecting...' : 'Connect';
  }
}

export function maybeStartCodeOffer(peerId, name, toneIndex, code) {
  if (!peerId || peerId === state.selfId || !code) return;
  const existing = state.peers.get(peerId);
  if (existing && isPeerSlotAlive(existing)) return;
  if (existing && existing.makingOffer) return;
  state.activeCodePeers.set(peerId, normalizePairCode(code));
  if (state.selfId.localeCompare(peerId) >= 0) return;
  if (existing && existing.pc && (existing.pc.connectionState === 'connecting' || existing.pc.signalingState === 'have-local-offer')) {
    return;
  }
  if (existing) closePeerSlot(peerId, true);
  const slot = createMeshPeerSlot(peerId, name || 'Peer', typeof toneIndex === 'number' ? toneIndex : 0, '');
  if (!slot.dc) wireMeshDataChannel(slot, slot.pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true }));
  slot.makingOffer = true;
  slot.pc
    .createOffer()
    .then((offer) => slot.pc.setLocalDescription(offer))
    .then(() => sendCodeSignal(peerId, { type: 'offer', sdp: slot.pc.localDescription }, code))
    .catch(() => closePeerSlot(peerId, true))
    .finally(() => { slot.makingOffer = false; });
}

export async function handleCodeSignalMessage(code, msg) {
  const norm = normalizePairCode(code);
  const s = state.pairingCodeSession;
  if (!s || s.code !== norm || !msg || !msg.fromId || msg.fromId === state.selfId) return;

  const fromId = msg.fromId;
  const fromName = msg.fromName || 'Device';
  const toneIndex = typeof msg.toneIndex === 'number' ? msg.toneIndex : 0;
  state.activeCodePeers.set(fromId, norm);

  const payload = msg.payload || {};
  if (payload.type === 'code-join' || payload.type === 'code-ack') {
    s.statusText = `Found ${fromName} — connecting...`;
    syncShortCodeUi();
    if (state.selfId.localeCompare(fromId) < 0) {
      maybeStartCodeOffer(fromId, fromName, toneIndex, norm);
    } else if (payload.type === 'code-join') {
      sendCodeSignal(fromId, { type: 'code-ack' }, norm);
    }
    return;
  }

  if (payload.type === 'offer') {
    s.statusText = `Completing direct connection with ${fromName}...`;
    syncShortCodeUi();
  }
  await handleIncomingMeshSignal(fromId, fromName, toneIndex, payload, '');
}

export function handleCodeBroadcastMessage(data) {
  if (!data || data.kind !== 'code-signal') return;
  const s = state.pairingCodeSession;
  if (!s || s.code !== normalizePairCode(data.code)) return;
  if (data.toId && data.toId !== '*' && data.toId !== state.selfId) return;
  handleCodeSignalMessage(data.code, data);
}

async function pollCodeMailboxOnce() {
  const s = state.pairingCodeSession;
  if (!s || s.busy) return;
  if (Date.now() >= s.expiresAt) {
    const expiredCode = s.code;
    stopShortCodeSession({ notify: false });
    if (el['code-join-status']) {
      el['code-join-status'].dataset.persistMsg = '1';
      el['code-join-status'].textContent = `Code ${expiredCode} expired`;
      el['code-join-status'].hidden = false;
    }
    showToast(`Code ${expiredCode} expired`);
    return;
  }

  s.busy = true;
  try {
    const roomId = codeMailboxId(s.code);
    const url = `/api/signal/poll?roomId=${encodeURIComponent(roomId)}&peerId=${encodeURIComponent(state.selfId)}&name=${encodeURIComponent(state.selfName)}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const wasOffline = s.serverOk === false;
    s.serverOk = true;
    // Re-register host PIN automatically if server restarted while waiting
    if (s.role === 'host' && wasOffline) {
      fetch('/api/pair-pin/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: s.code, peerId: state.selfId, name: state.selfName, toneIndex: state.selfToneIndex }),
      }).catch(() => {});
    }
    if (data && Array.isArray(data.peers)) {
      data.peers.forEach((p) => {
        if (!p || !p.peerId || p.peerId === state.selfId) return;
        state.activeCodePeers.set(p.peerId, s.code);
        if (!s.statusText || s.statusText.startsWith('Type ') || s.statusText.startsWith('Waiting') || s.statusText.startsWith('Looking')) {
          s.statusText = `Found ${p.name || 'Device'} — connecting...`;
          syncShortCodeUi();
        }
        if (state.selfId.localeCompare(p.peerId) < 0) {
          maybeStartCodeOffer(p.peerId, p.name || 'Device', p.toneIndex || 0, s.code);
        } else {
          sendCodeSignal(p.peerId, { type: 'code-ack' }, s.code);
        }
      });
    }
    if (data && Array.isArray(data.messages)) {
      for (let i = 0; i < data.messages.length; i++) {
        await handleCodeSignalMessage(s.code, data.messages[i]);
      }
    }
  } catch (_err) {
    s.serverOk = false;
  } finally {
    s.busy = false;
    syncShortCodeUi();
  }
}

function startCodeTimers() {
  const s = state.pairingCodeSession;
  if (!s) return;
  const schedulePoll = () => {
    if (!state.pairingCodeSession || state.pairingCodeSession !== s) return;
    s.pollTimer = setTimeout(async () => {
      await pollCodeMailboxOnce();
      schedulePoll();
    }, PAIR_PIN_POLL_MS);
  };
  s.tickTimer = setInterval(() => {
    if (!state.pairingCodeSession || state.pairingCodeSession !== s) return;
    if (Date.now() >= s.expiresAt) {
      pollCodeMailboxOnce();
      return;
    }
    syncShortCodeUi();
  }, 1000);
  schedulePoll();
}

export function stopShortCodeSession(options = {}) {
  const { leaveMailbox = true, notify = false } = options;
  const s = state.pairingCodeSession;
  state.pairingCodeSession = null;
  if (s) {
    if (s.pollTimer) clearTimeout(s.pollTimer);
    if (s.tickTimer) clearInterval(s.tickTimer);
    if (leaveMailbox) leaveCodeMailbox(s.code);
  }
  state.activeCodePeers.forEach((code, peerId) => {
    if (!s || code === s.code) {
      state.activeCodePeers.delete(peerId);
    }
  });
  syncShortCodeUi();
  if (notify) showToast('Code cancelled');
}

export function onCodePeerConnected(peerId) {
  const code = state.activeCodePeers.get(peerId);
  if (!code) return;
  state.activeCodePeers.delete(peerId);
  if (el['code-join-input']) el['code-join-input'].value = '';
  if (state.pairingCodeSession && state.pairingCodeSession.code === code) {
    stopShortCodeSession({ leaveMailbox: true, notify: false });
  }
}

export async function startHostShortCode() {
  if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
  ensureBroadcastChannel();
  stopShortCodeSession({ leaveMailbox: true, notify: false });
  if (el['code-join-status']) delete el['code-join-status'].dataset.persistMsg;

  const fallbackPin = generateShortPairCode();
  const s = {
    code: fallbackPin,
    role: 'host',
    expiresAt: Date.now() + PAIR_PIN_TTL_MS,
    pollTimer: null,
    tickTimer: null,
    busy: false,
    serverOk: null,
    statusText: 'Type this 4-digit code on the other device',
  };
  state.pairingCodeSession = s;
  syncShortCodeUi();

  try {
    const res = await fetch('/api/pair-pin/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        peerId: state.selfId,
        name: state.selfName,
        toneIndex: state.selfToneIndex,
      }),
    });
    if (!res.ok) throw new Error('Server unreachable');
    const data = await res.json();
    if (state.pairingCodeSession !== s) return;
    if (data && typeof data.pin === 'string' && data.pin.length === 4) {
      s.code = data.pin;
    }
    if (data && Number.isFinite(data.expiresAt)) {
      s.expiresAt = data.expiresAt;
    }
    s.serverOk = true;
    s.statusText = 'Type this 4-digit code on the other device';
    if (data && Array.isArray(data.peers)) {
      data.peers.forEach((p) => {
        if (!p || !p.peerId || p.peerId === state.selfId) return;
        state.activeCodePeers.set(p.peerId, s.code);
        if (state.selfId.localeCompare(p.peerId) < 0) {
          maybeStartCodeOffer(p.peerId, p.name || 'Device', p.toneIndex || 0, s.code);
        }
      });
    }
  } catch (_err) {
    if (state.pairingCodeSession !== s) return;
    s.serverOk = false;
    s.statusText = 'Server offline — works on same device or use QR below';
  }
  syncShortCodeUi();
  startCodeTimers();
}

export async function joinWithShortCode(rawCode) {
  const code = normalizePairCode(rawCode);
  if (code.length !== 4) {
    showToast('Enter a 4-digit code');
    if (el['code-join-input']) el['code-join-input'].focus();
    return;
  }
  if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
  ensureBroadcastChannel();
  stopShortCodeSession({ leaveMailbox: true, notify: false });
  if (el['code-join-status']) delete el['code-join-status'].dataset.persistMsg;

  const s = {
    code,
    role: 'join',
    expiresAt: Date.now() + 45 * 1000,
    pollTimer: null,
    tickTimer: null,
    busy: false,
    serverOk: null,
    statusText: `Connecting with ${code}...`,
  };
  state.pairingCodeSession = s;
  syncShortCodeUi();
  broadcastCodeSignal(code, { type: 'code-join' });

  try {
    const res = await fetch('/api/pair-pin/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: code,
        peerId: state.selfId,
        name: state.selfName,
        toneIndex: state.selfToneIndex,
      }),
    });
    if (res.status === 404) {
      if (state.pairingCodeSession !== s) return;
      stopShortCodeSession({ leaveMailbox: false, notify: false });
      if (el['code-join-status']) {
        el['code-join-status'].dataset.persistMsg = '1';
        el['code-join-status'].textContent = `Code ${code} not found or expired`;
        el['code-join-status'].hidden = false;
      }
      showToast(`Code ${code} not found or expired`);
      return;
    }
    if (!res.ok) throw new Error('Server unreachable');
    const data = await res.json();
    if (state.pairingCodeSession !== s) return;
    s.serverOk = true;
    const otherPeers = (data && Array.isArray(data.peers))
      ? data.peers.filter((p) => p && p.peerId && p.peerId !== state.selfId)
      : [];
    if (otherPeers.length > 0) {
      otherPeers.forEach((p) => {
        state.activeCodePeers.set(p.peerId, code);
        s.statusText = `Found ${p.name || 'Device'} — connecting...`;
        if (state.selfId.localeCompare(p.peerId) < 0) {
          maybeStartCodeOffer(p.peerId, p.name || 'Device', p.toneIndex || 0, code);
        } else {
          sendCodeSignal(p.peerId, { type: 'code-join' }, code);
        }
      });
    } else {
      s.statusText = `Waiting for device on ${code}...`;
    }
  } catch (_err) {
    if (state.pairingCodeSession !== s) return;
    s.serverOk = false;
    s.statusText = 'Server offline — works on same device or use QR below';
  }
  syncShortCodeUi();
  startCodeTimers();
}
