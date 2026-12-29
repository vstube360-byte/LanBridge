import { DATA_CHANNEL_NAME } from '../core/config.js';
import { el } from '../core/dom.js';
import { navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { updateConversationHeader, updateSimpleChatStatus } from '../features/chat.js';
import { renderDevicesView } from '../features/devices.js';
import { renderTransfersPeersStrip } from '../features/transfers.js';
import { closePeerSlot, createMeshPeerSlot, handleIncomingMeshSignal, maybeConnectToMeshPeer, wireMeshDataChannel } from './mesh.js';
import { safeSendJson } from './qr.js';
import { handleCodeBroadcastMessage, sendCodeSignal } from './shortcode.js';
import { persistRoomState } from '../storage/db.js';
import { showToast } from '../ui/notifications.js';
import { setStatus } from '../ui/settings.js';
import { renderMembersPanel, renderSidebar } from '../ui/sidebar.js';

export function stopSignalingLoops() {
  if (state.signalPollTimer) { clearTimeout(state.signalPollTimer); state.signalPollTimer = null; }
  if (state.signalBroadcastChannel) {
    try { state.signalBroadcastChannel.close(); } catch (_err) {}
    state.signalBroadcastChannel = null;
  }
}

export function generatePairKey() {
  const bytes = new Uint8Array(18);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function pairMailboxId(pairKey) {
  return pairKey ? `pair-${pairKey}` : '';
}

export function sendPairSignal(toId, payload, explicitPairKey = '', attempt = 0) {
  const kp = state.knownPeers.get(toId);
  const pairKey = explicitPairKey || (kp && kp.pairKey) || '';
  const roomId = pairMailboxId(pairKey);
  if (!roomId || !toId) return false;
  if (attempt === 0 && state.signalBroadcastChannel) {
    try {
      state.signalBroadcastChannel.postMessage({
        kind: 'pair-signal',
        roomId,
        pairKey,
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
        setTimeout(() => sendPairSignal(toId, payload, pairKey, attempt + 1), 700);
      }
    })
    .catch(() => {
      if (attempt < 2) {
        setTimeout(() => sendPairSignal(toId, payload, pairKey, attempt + 1), 700);
      }
    });
  return true;
}

export function leavePairMailbox(pairKey) {
  const roomId = pairMailboxId(pairKey);
  if (!roomId) return;
  fetch('/api/signal/leave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId, peerId: state.selfId }),
  }).catch(() => {});
}

export function clearPeerReconnect(peerId, leaveMailbox = false) {
  const entry = state.reconnectingPeers.get(peerId);
  if (entry && entry.timeoutId) clearTimeout(entry.timeoutId);
  state.reconnectingPeers.delete(peerId);
  if (leaveMailbox) {
    const kp = state.knownPeers.get(peerId);
    if (kp && kp.pairKey) leavePairMailbox(kp.pairKey);
  }
}

export function markIncomingPairReconnect(peerId, timeoutMs = 25000) {
  if (!peerId || state.reconnectingPeers.has(peerId)) return;
  const timeoutId = setTimeout(() => {
    if (!state.reconnectingPeers.has(peerId)) return;
    clearPeerReconnect(peerId, false);
    refreshPeerUi();
  }, timeoutMs);
  state.reconnectingPeers.set(peerId, { startedAt: Date.now(), timeoutId, passive: true, lastReqAt: 0 });
  refreshPeerUi();
  startPairListenerLoop();
}

export function sendSignalToPeer(toId, payload) {
  const slot = state.peers.get(toId);
  const kp = state.knownPeers.get(toId);
  const pairKey = (slot && slot.pairKey) || (kp && kp.pairKey) || '';
  const packet = {
    kind: 'mesh-signal',
    roomId: state.roomId,
    fromId: state.selfId,
    fromName: state.selfName,
    toneIndex: state.selfToneIndex,
    toId,
    payload,
  };
  // Send ICE candidates and in-band renegotiation directly over the open DataChannel
  // so offline QR/token pairs receive media tracks and candidates immediately.
  const canSendDirect = Boolean(
    slot && slot.connected && slot.dc && slot.dc.readyState === 'open'
  );
  const isDirectSignal = Boolean(
    payload && (
      payload.type === 'candidate' ||
      payload.type === 'answer' ||
      payload.mediaRenegotiate === true ||
      payload.iceRestart === true
    )
  );
  if (canSendDirect && isDirectSignal) {
    safeSendJson(slot.dc, packet);
    if (!payload.iceRestart) {
      return;
    }
  }
  // Relay via any still-connected 3rd peer for 100% offline mesh auto-recovery
  state.peers.forEach((s) => {
    if (s.id !== toId && s.connected && s.dc && s.dc.readyState === 'open') {
      safeSendJson(s.dc, packet);
    }
  });
  if (pairKey) {
    sendPairSignal(toId, payload, pairKey);
    return;
  }
  const activeCode = state.activeCodePeers.get(toId);
  if (activeCode) {
    sendCodeSignal(toId, payload, activeCode);
    return;
  }
  if (state.signalBroadcastChannel) {
    try { state.signalBroadcastChannel.postMessage(packet); } catch (_err) {}
  }
}

export async function handlePairSignalMessage(kp, msg) {
  if (!kp || !msg || !msg.fromId || msg.fromId === state.selfId || msg.fromId !== kp.id) return;
  if (msg.payload && msg.payload.type === 'reconnect-request') {
    const wasReconnecting = state.reconnectingPeers.has(kp.id);
    markIncomingPairReconnect(kp.id);
    if (state.selfId.localeCompare(kp.id) < 0) {
      maybeStartPairOffer(kp, true);
    } else if (!wasReconnecting) {
      sendPairSignal(kp.id, { type: 'reconnect-ack' }, kp.pairKey);
    }
    return;
  }
  if (msg.payload && msg.payload.type === 'reconnect-ack') {
    return;
  }
  if (msg.payload && msg.payload.type === 'offer') {
    markIncomingPairReconnect(kp.id);
  }
  await handleIncomingMeshSignal(msg.fromId, msg.fromName || kp.name, typeof msg.toneIndex === 'number' ? msg.toneIndex : (kp.toneIndex || 0), msg.payload, kp.pairKey);
}

export function startSignalingForRoom(_roomId) {
  stopSignalingLoops();
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const bc = new BroadcastChannel('lanbridge-pair-signal');
      bc.onmessage = (evt) => {
        const data = evt && evt.data;
        if (!data) return;
        if (data.kind === 'code-signal') {
          handleCodeBroadcastMessage(data);
          return;
        }
        if (data.kind !== 'pair-signal' || data.toId !== state.selfId) return;
        const kp = state.knownPeers.get(data.fromId);
        if (!kp || !kp.pairKey || kp.pairKey !== data.pairKey) return;
        handlePairSignalMessage(kp, data);
      };
      state.signalBroadcastChannel = bc;
    } catch (_err) {}
  }
  startPairListenerLoop();
}

export function getOfflinePairedDevices() {
  const list = [];
  state.knownPeers.forEach((kp, id) => {
    if (!kp || !kp.pairKey || id === state.selfId) return;
    const slot = state.peers.get(id);
    if (isPeerSlotAlive(slot)) return;
    list.push(kp);
  });
  return list;
}

export function startPairListenerLoop() {
  if (state.pairPollTimer) clearTimeout(state.pairPollTimer);
  const schedule = (ms) => {
    if (state.pairPollTimer) clearTimeout(state.pairPollTimer);
    state.pairPollTimer = setTimeout(tick, ms);
  };
  const tick = async () => {
    const offlinePairs = getOfflinePairedDevices();
    if (offlinePairs.length > 0 && document.visibilityState === 'visible' && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      await pollPairMailboxesNow();
    }
    const fast = state.reconnectingPeers.size > 0;
    schedule(fast ? 1200 : 5000);
  };
  schedule(1000);
}

export async function pollPairMailboxesNow() {
  if (state.pairPollBusy) return;
  const offlinePairs = getOfflinePairedDevices();
  if (offlinePairs.length === 0) return;
  state.pairPollBusy = true;
  try {
    for (let i = 0; i < offlinePairs.length; i++) {
      const kp = offlinePairs[i];
      const roomId = pairMailboxId(kp.pairKey);
      if (!roomId) continue;
      try {
        const url = `/api/signal/poll?roomId=${encodeURIComponent(roomId)}&peerId=${encodeURIComponent(state.selfId)}&name=${encodeURIComponent(state.selfName)}`;
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) continue;
        const data = await res.json();
        const recEntry = state.reconnectingPeers.get(kp.id);
        if (recEntry && !recEntry.passive && Date.now() - (recEntry.lastReqAt || 0) >= 4000) {
          recEntry.lastReqAt = Date.now();
          sendPairSignal(kp.id, { type: 'reconnect-request' }, kp.pairKey);
        }
        if (data && Array.isArray(data.peers)) {
          const peerPresent = data.peers.some((p) => p && p.peerId === kp.id);
          if (peerPresent && recEntry) {
            maybeStartPairOffer(kp);
          }
        }
        if (data && Array.isArray(data.messages)) {
          for (let j = 0; j < data.messages.length; j++) {
            await handlePairSignalMessage(kp, data.messages[j]);
          }
        }
      } catch (_err) {}
    }
  } finally {
    state.pairPollBusy = false;
  }
}

export function maybeStartPairOffer(kp, forceReplaceStale = false) {
  if (!kp || !kp.pairKey) return;
  const existing = state.peers.get(kp.id);
  if (existing && isPeerSlotAlive(existing)) return;
  if (existing && existing.makingOffer) return;
  if (state.selfId.localeCompare(kp.id) >= 0) return;
  if (existing && !forceReplaceStale && existing.pc && (existing.pc.connectionState === 'connecting' || existing.pc.signalingState === 'have-local-offer')) {
    return;
  }
  if (existing) closePeerSlot(kp.id, true);
  const slot = createMeshPeerSlot(kp.id, kp.name, kp.toneIndex || 0, kp.pairKey);
  if (!slot.dc) wireMeshDataChannel(slot, slot.pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true }));
  slot.makingOffer = true;
  slot.pc
    .createOffer()
    .then((offer) => slot.pc.setLocalDescription(offer))
    .then(() => sendPairSignal(kp.id, { type: 'offer', sdp: slot.pc.localDescription }, kp.pairKey))
    .catch(() => closePeerSlot(kp.id, true))
    .finally(() => { slot.makingOffer = false; });
}

export async function reconnectToPairedDevice(peerId) {
  const kp = state.knownPeers.get(peerId);
  if (!kp || !kp.pairKey) {
    showToast('Scan QR once more to enable one-tap reconnect');
    navigate('/people');
    return;
  }
  const existing = state.peers.get(peerId);
  if (existing && isPeerSlotAlive(existing)) {
    showToast(`${kp.name} is already connected`);
    return;
  }
  clearPeerReconnect(peerId, false);
  const timeoutId = setTimeout(() => {
    const entry = state.reconnectingPeers.get(peerId);
    if (!entry) return;
    clearPeerReconnect(peerId, false);
    const slot = state.peers.get(peerId);
    if (!isPeerSlotAlive(slot)) {
      if (entry.serverUnreachable) {
        showToast('Server is offline — use QR pairing to reconnect directly');
        navigate('/people');
      } else {
        showToast(`Could not reach ${kp.name} — make sure LanBridge is open on both devices`);
      }
      refreshPeerUi();
    }
  }, 35000);
  state.reconnectingPeers.set(peerId, { startedAt: Date.now(), timeoutId, passive: false, lastReqAt: Date.now(), serverUnreachable: false });
  refreshPeerUi();
  startPairListenerLoop();

  try {
    const res = await fetch('/api/signal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: pairMailboxId(kp.pairKey),
        peerId: state.selfId,
        name: state.selfName,
        toneIndex: state.selfToneIndex,
      }),
    });
    if (!res.ok) throw new Error('Server unreachable');
    const data = await res.json();
    sendPairSignal(peerId, { type: 'reconnect-request' }, kp.pairKey);
    const peerPresent = data && Array.isArray(data.peers) && data.peers.some((p) => p && p.peerId === peerId);
    if (peerPresent && state.selfId.localeCompare(peerId) < 0) {
      maybeStartPairOffer(kp, true);
    }
    pollPairMailboxesNow();
    showToast(`Reconnecting to ${kp.name}...`);
  } catch (_err) {
    const entry = state.reconnectingPeers.get(peerId);
    if (entry) entry.serverUnreachable = true;
    sendPairSignal(peerId, { type: 'reconnect-request' }, kp.pairKey);
    showToast('Reconnect server is offline — retrying automatically (or use QR pairing)');
  }
}

export async function joinHttpRoomSignal(roomId) {
  if (!roomId) return;
  try {
    const res = await fetch('/api/signal/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, peerId: state.selfId, name: state.selfName, toneIndex: state.selfToneIndex }),
    });
    if (!res.ok) { state.serverSignalingAvailable = false; return; }
    const data = await res.json();
    state.serverSignalingAvailable = true;
    if (data && Array.isArray(data.peers)) reconcileDiscoveredPeers(data.peers);
  } catch (_err) {
    state.serverSignalingAvailable = false;
  }
}

export function scheduleNextSignalPoll(delayMs) {
  if (state.signalPollTimer) clearTimeout(state.signalPollTimer);
  if (!state.roomId) return;
  state.signalPollTimer = setTimeout(pollSignalOnce, delayMs);
}

export async function pollSignalOnce() {
  // Direct WebRTC QR mode: no HTTP room-code polling.
}

export function reconcileDiscoveredPeers(peersList) {
  let changed = false;
  peersList.forEach((p) => {
    const id = p.peerId || p.id;
    if (!id || id === state.selfId) return;
    if (!state.knownPeers.has(id)) changed = true;
    ensureKnownPeer(id, p.name || 'Peer', p.toneIndex || 0);
    maybeConnectToMeshPeer(id, p.name || 'Peer', p.toneIndex || 0);
  });
  if (changed) {
    renderSidebar();
    renderMembersPanel();
    if (state.route.view === 'devices') renderDevicesView();
  }
}

export function ensureKnownPeer(peerId, name, toneIndex) {
  if (!peerId || peerId === state.selfId) return null;
  let info = state.knownPeers.get(peerId);
  if (!info) {
    info = { id: peerId, name: name || 'Peer', username: '', customStatus: '', avatar: '', toneIndex: typeof toneIndex === 'number' ? toneIndex : 0, connected: false, lastSeen: Date.now() };
    state.knownPeers.set(peerId, info);
    persistRoomState();
  } else {
    if (name) info.name = name;
    if (typeof toneIndex === 'number') info.toneIndex = toneIndex;
    info.lastSeen = Date.now();
  }
  return info;
}

export function isPeerSlotAlive(slot) {
  if (!slot || !slot.connected || !slot.dc || slot.dc.readyState !== 'open') return false;
  if (slot.pc) {
    const cs = slot.pc.connectionState;
    const is = slot.pc.iceConnectionState;
    if (cs === 'failed' || cs === 'closed' || cs === 'disconnected') return false;
    if (is === 'failed' || is === 'closed' || is === 'disconnected') return false;
  }
  return true;
}

export function isPeerSlotReconnecting(slot) {
  if (!slot) return false;
  if (state.reconnectingPeers.has(slot.id)) return true;
  if (!slot.pc) return false;
  const cs = slot.pc.connectionState;
  const is = slot.pc.iceConnectionState;
  return cs === 'connecting' || cs === 'disconnected' || is === 'checking' || is === 'disconnected';
}

export function getOnlinePeerCount() {
  let count = 0;
  state.peers.forEach((slot) => { if (isPeerSlotAlive(slot)) count++; });
  return count;
}

export function refreshConnectionStatus() {
  const online = getOnlinePeerCount();
  let reconnecting = 0;
  state.peers.forEach((slot) => { if (!isPeerSlotAlive(slot) && slot.connected && isPeerSlotReconnecting(slot)) reconnecting++; });
  if (online > 0) setStatus(`${online} connected · Direct P2P`, 'connected');
  else if (reconnecting > 0) setStatus('Reconnecting · Direct P2P', 'connecting');
  else setStatus('Ready · Direct P2P', 'neutral');
  if (state.route.view === 'devices') renderDevicesView();
}

export function refreshPeerUi() {
  refreshConnectionStatus();
  renderSidebar();
  renderMembersPanel();
  updateConversationHeader();
  if (state.route.view === 'transfers') renderTransfersPeersStrip();
  if (state.chatModalPeerId) updateSimpleChatStatus();
}

export function clearPeerDisconnectTimer(slot) {
  if (slot && slot.disconnectTimer) {
    clearTimeout(slot.disconnectTimer);
    slot.disconnectTimer = null;
  }
}

export function getPeerHealthInfo(slot) {
  if (!slot || !isPeerSlotAlive(slot)) {
    return { cls: 'is-stale', text: 'Offline' };
  }
  const missed = slot.missedPings || 0;
  const pongAge = slot.lastPongAt ? Date.now() - slot.lastPongAt : Infinity;
  if (missed >= 2) {
    return { cls: 'is-stale', text: `No reply (${missed}/5)` };
  }
  if (missed === 1 && pongAge > 6500) {
    return { cls: 'is-checking', text: 'Checking...' };
  }
  if (typeof slot.rttMs === 'number' && slot.rttMs > 250) {
    return { cls: 'is-slow', text: `Slow · ${slot.rttMs} ms` };
  }
  if (typeof slot.rttMs === 'number') {
    return { cls: 'is-ok', text: `Alive · ${slot.rttMs} ms` };
  }
  return { cls: 'is-checking', text: 'Checking...' };
}

export function pulseHealthDotElement(dotEl) {
  if (!dotEl) return;
  dotEl.classList.remove('is-pulsing');
  void dotEl.offsetWidth;
  dotEl.classList.add('is-pulsing');
}

export function updatePeerHealthDom(slot, pulse = false) {
  if (!slot || !slot.id) return;
  const info = getPeerHealthInfo(slot);
  document.querySelectorAll(`[data-peer-health-dot="${CSS.escape(slot.id)}"]`).forEach((dot) => {
    dot.className = `live-health-dot ${info.cls}`;
    if (pulse) pulseHealthDotElement(dot);
  });
  document.querySelectorAll(`[data-peer-health-text="${CSS.escape(slot.id)}"]`).forEach((txt) => {
    txt.textContent = info.text;
  });
}

export function updateHeroHealthIndicator(pulse = false) {
  const btn = el['btn-live-health-check'];
  const dot = el['live-health-dot'];
  const label = el['live-health-label'];
  if (!btn || !dot || !label) return;
  const aliveSlots = [];
  state.peers.forEach((s) => { if (isPeerSlotAlive(s)) aliveSlots.push(s); });
  if (aliveSlots.length === 0) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const now = Date.now();
  let worstCls = 'is-ok';
  let maxMissed = 0;
  let hasOverduePing = false;
  let maxRtt = null;
  aliveSlots.forEach((s) => {
    const m = s.missedPings || 0;
    const pongAge = s.lastPongAt ? now - s.lastPongAt : Infinity;
    if (m > maxMissed) maxMissed = m;
    if (m === 1 && pongAge > 6500) hasOverduePing = true;
    if (typeof s.rttMs === 'number' && (maxRtt === null || s.rttMs > maxRtt)) maxRtt = s.rttMs;
  });
  if (maxMissed >= 2) {
    worstCls = 'is-stale';
    label.textContent = `No reply (${maxMissed}/5)`;
  } else if (hasOverduePing) {
    worstCls = 'is-checking';
    label.textContent = 'Checking...';
  } else if (maxRtt !== null && maxRtt > 250) {
    worstCls = 'is-slow';
    label.textContent = `Slow · ${maxRtt} ms`;
  } else if (maxRtt !== null) {
    worstCls = 'is-ok';
    label.textContent = `Alive · ${maxRtt} ms`;
  } else {
    worstCls = 'is-checking';
    label.textContent = 'Checking...';
  }
  dot.className = `live-health-dot ${worstCls}`;
  if (pulse) pulseHealthDotElement(dot);
}

export function probePeerSlot(slot) {
  if (!slot || !slot.dc) return;
  if (slot.dc.readyState === 'closing' || slot.dc.readyState === 'closed') {
    closePeerSlot(slot.id, false);
    return;
  }
  if (slot.pc && (slot.pc.connectionState === 'failed' || slot.pc.connectionState === 'closed' || slot.pc.iceConnectionState === 'failed' || slot.pc.iceConnectionState === 'closed')) {
    closePeerSlot(slot.id, false);
    return;
  }
  if (slot.connected && slot.dc.readyState === 'open') {
    const now = Date.now();
    slot.lastPingSentAt = now;
    const ok = safeSendJson(slot.dc, { kind: 'ping', ts: now });
    updatePeerHealthDom(slot, true);
    if (!ok) {
      slot.missedPings = (slot.missedPings || 0) + 1;
      if (slot.missedPings >= 2) closePeerSlot(slot.id, false);
    }
  }
}

export function probeAllPeersNow() {
  Array.from(state.peers.values()).forEach((slot) => probePeerSlot(slot));
  updateHeroHealthIndicator(true);
  refreshPeerUi();
}

export function triggerIceRestart(slot) {
  if (!slot || !slot.pc || !state.peers.has(slot.id)) return;
  if (slot.makingOffer) return;
  const now = Date.now();
  if (slot.lastIceRestartAt && now - slot.lastIceRestartAt < 4000) return;
  slot.lastIceRestartAt = now;
  // Glare-free: smaller peerId creates the ICE-restart offer; larger peerId asks via signal
  if (state.selfId.localeCompare(slot.id) >= 0) {
    const kp = state.knownPeers.get(slot.id);
    if (kp && kp.pairKey) sendSignalToPeer(slot.id, { type: 'reconnect-request' });
    return;
  }
  try {
    if (typeof slot.pc.restartIce === 'function') slot.pc.restartIce();
    slot.makingOffer = true;
    slot.pc
      .createOffer({ iceRestart: true })
      .then((offer) => slot.pc.setLocalDescription(offer))
      .then(() => {
        const pkt = { type: 'offer', iceRestart: true, sdp: slot.pc.localDescription };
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
  } catch (_err) {
    slot.makingOffer = false;
  }
}

export function scheduleAutoReconnect(peerId, attempt = 0) {
  if (!peerId || state.manualDisconnects.has(peerId)) return;
  const kp = state.knownPeers.get(peerId);
  if (!kp || !kp.pairKey) return;
  const existing = state.peers.get(peerId);
  if (isPeerSlotAlive(existing)) return;
  const prev = state.autoReconnectTimers.get(peerId);
  if (prev) clearTimeout(prev);
  const delays = [1500, 3000, 6000, 10000, 15000];
  const delay = delays[Math.min(attempt, delays.length - 1)];
  const t = setTimeout(() => {
    state.autoReconnectTimers.delete(peerId);
    if (state.manualDisconnects.has(peerId)) return;
    const curKp = state.knownPeers.get(peerId);
    if (!curKp || !curKp.pairKey) return;
    const curSlot = state.peers.get(peerId);
    if (isPeerSlotAlive(curSlot)) return;
    // Silent retry via BroadcastChannel, 3rd-peer mesh, and server mailbox if reachable
    sendSignalToPeer(peerId, { type: 'reconnect-request' });
    if (state.selfId.localeCompare(peerId) < 0) maybeStartPairOffer(curKp, false);
    pollPairMailboxesNow();
    if (attempt < 12) scheduleAutoReconnect(peerId, attempt + 1);
  }, delay);
  state.autoReconnectTimers.set(peerId, t);
}

export function handlePeerTransportStateChange(slot) {
  if (!slot || !slot.pc || !state.peers.has(slot.id)) return;
  const cs = slot.pc.connectionState;
  const is = slot.pc.iceConnectionState;

  if (cs === 'closed' || is === 'closed') {
    closePeerSlot(slot.id, false);
    return;
  }

  if (cs === 'failed' || is === 'failed') {
    if (!slot.iceRestartAttempted) {
      slot.iceRestartAttempted = true;
      triggerIceRestart(slot);
      if (!slot.disconnectTimer) {
        slot.disconnectTimer = setTimeout(() => {
          slot.disconnectTimer = null;
          if (!state.peers.has(slot.id)) return;
          if (!isPeerSlotAlive(slot)) closePeerSlot(slot.id, false);
        }, 8000);
      }
      return;
    }
    closePeerSlot(slot.id, false);
    return;
  }

  if (cs === 'disconnected' || is === 'disconnected') {
    const kp = state.knownPeers.get(slot.id);
    if (kp) kp.connected = false;
    refreshPeerUi();
    probePeerSlot(slot);
    triggerIceRestart(slot);
    if (!slot.disconnectTimer) {
      slot.disconnectTimer = setTimeout(() => {
        slot.disconnectTimer = null;
        if (!state.peers.has(slot.id)) return;
        if (!isPeerSlotAlive(slot)) closePeerSlot(slot.id, false);
      }, 15000);
    }
    return;
  }

  if (cs === 'connected' || is === 'connected' || is === 'completed') {
    slot.iceRestartAttempted = false;
    clearPeerDisconnectTimer(slot);
    if (slot.connected && slot.dc && slot.dc.readyState === 'open') {
      const kp = state.knownPeers.get(slot.id);
      if (kp) kp.connected = true;
    }
    refreshPeerUi();
  }
}

export function attachPeerConnectionMonitors(slot) {
  if (!slot || !slot.pc) return;
  const onChange = () => handlePeerTransportStateChange(slot);
  slot.pc.onconnectionstatechange = onChange;
  slot.pc.oniceconnectionstatechange = onChange;
}
