import { DATA_CHANNEL_NAME } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { addMessage, applyReactionLocal, insertMessageObject, renderMessages, renderSimpleChatMessages, updateConversationHeader } from '../features/chat.js';
import { renderDevicesView, resetPeopleQrPanels } from '../features/devices.js';
import { releaseWakeLock, requestWakeLock, startKeepAliveAudio, startKeepAliveHeartbeat, stopKeepAliveAudio } from '../features/keepalive.js';
import { handleIncomingFileChunk, handleIncomingFileEnd, handleIncomingFileStart, renderTransfersPeersStrip } from '../features/transfers.js';
import { flushPendingWatchRenegotiation, handleWatchFilePacket, handleWatchRemoteTrack, handleWatchSyncPacket, onWatchPeerClosed, onWatchPeerConnected } from '../features/watch.js';
import { configureDataChannelBuffers, safeSendJson } from './qr.js';
import { attachPeerConnectionMonitors, clearPeerDisconnectTimer, clearPeerReconnect, ensureKnownPeer, generatePairKey, getOnlinePeerCount, handlePairSignalMessage, isPeerSlotAlive, reconcileDiscoveredPeers, refreshConnectionStatus, refreshPeerUi, scheduleAutoReconnect, sendSignalToPeer, updateHeroHealthIndicator, updatePeerHealthDom } from './signaling.js';
import { onCodePeerConnected } from './shortcode.js';
import { idbDeleteByIndex, opfsDeleteFile, persistMessageRecord, persistRoomState } from '../storage/db.js';
import { pushNotification, showToast } from '../ui/notifications.js';
import { renderMembersPanel, renderSidebar } from '../ui/sidebar.js';
import { isSafeAvatarUrl } from '../utils/format.js';

export function closePeerSlot(peerId, suppressNotice = false) {
  const slot = state.peers.get(peerId);
  if (!slot) return;
  clearPeerDisconnectTimer(slot);
  const wasConnected = slot.connected;
  slot.connected = false;
  state.peers.delete(peerId);

  slot.incomingFiles.forEach((rec) => {
    rec.aborted = true;
    rec.coalesceParts = [];
    rec.coalesceBytes = 0;
    if (rec.msg && !rec.msg.complete) {
      rec.msg.failed = true;
      persistMessageRecord(rec.msg);
    }
    if (rec.opfsWriter) {
      try { rec.opfsWriter.abort().catch(() => {}); } catch (_e) {}
    }
    if (rec.opfsFileName) {
      opfsDeleteFile(rec.opfsFileName);
    }
    idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
  });
  slot.incomingFiles.clear();

  if (slot.dc) {
    slot.dc.onopen = slot.dc.onmessage = slot.dc.onclose = slot.dc.onerror = null;
    try { slot.dc.close(); } catch (_err) {}
  }
  if (slot.pc) {
    slot.pc.onicecandidate = slot.pc.onconnectionstatechange = slot.pc.oniceconnectionstatechange = slot.pc.ondatachannel = null;
    try { slot.pc.close(); } catch (_err) {}
  }
  const kp = state.knownPeers.get(peerId);
  if (kp) kp.connected = false;

  if (wasConnected && !suppressNotice) {
    showToast(`${slot.name} disconnected — trying to reconnect...`);
  }
  if (!suppressNotice && !state.manualDisconnects.has(peerId)) {
    scheduleAutoReconnect(peerId, 0);
  }
  if (getOnlinePeerCount() === 0 && !state.prefs.alwaysOnScreen && !state.miniplayerOpen) {
    stopKeepAliveAudio();
    releaseWakeLock();
  }
  onWatchPeerClosed(peerId);
  refreshPeerUi();
}

export function createMeshPeerSlot(peerId, name, toneIndex, pairKey = '') {
  const existing = state.peers.get(peerId);
  if (existing) {
    if (pairKey) existing.pairKey = pairKey;
    return existing;
  }

  const pc = new RTCPeerConnection({ iceServers: [] });
  const slot = {
    id: peerId,
    name: name || 'Peer',
    username: '',
    customStatus: '',
    toneIndex: typeof toneIndex === 'number' ? toneIndex : 0,
    pairKey: pairKey || '',
    pc,
    dc: null,
    connected: false,
    makingOffer: false,
    pendingRenegotiate: false,
    renegRetryTimer: null,
    nextOutSeq: 1,
    incomingFiles: new Map(),
    pendingCandidates: [],
    lastActivityAt: Date.now(),
    lastPingSentAt: 0,
    lastPongAt: 0,
    rttMs: null,
    missedPings: 0,
    disconnectTimer: null,
  };
  state.peers.set(peerId, slot);

  pc.onicecandidate = (evt) => {
    if (evt.candidate) sendSignalToPeer(peerId, { type: 'candidate', candidate: evt.candidate });
  };
  pc.ondatachannel = (evt) => wireMeshDataChannel(slot, evt.channel);
  pc.ontrack = (evt) => handleWatchRemoteTrack(slot, evt);
  attachPeerConnectionMonitors(slot);
  return slot;
}

export function maybeConnectToMeshPeer(peerId, name, toneIndex) {
  if (!peerId || peerId === state.selfId) return;
  const existing = state.peers.get(peerId);
  if (existing && (existing.connected || existing.makingOffer)) return;
  if (state.selfId.localeCompare(peerId) >= 0) return;

  const kp = state.knownPeers.get(peerId);
  const slot = createMeshPeerSlot(peerId, name, toneIndex, (kp && kp.pairKey) || '');
  if (!slot.dc) wireMeshDataChannel(slot, slot.pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true }));
  slot.makingOffer = true;
  slot.pc
    .createOffer()
    .then((offer) => slot.pc.setLocalDescription(offer))
    .then(() => sendSignalToPeer(peerId, { type: 'offer', sdp: slot.pc.localDescription }))
    .catch(() => closePeerSlot(peerId, true))
    .finally(() => { slot.makingOffer = false; });
}

export async function flushPendingCandidates(slot) {
  if (!slot || !slot.pc || !slot.pc.remoteDescription || !Array.isArray(slot.pendingCandidates)) return;
  const queue = slot.pendingCandidates.splice(0, slot.pendingCandidates.length);
  for (let i = 0; i < queue.length; i++) {
    try { await slot.pc.addIceCandidate(new RTCIceCandidate(queue[i])); } catch (_e) {}
  }
}

export async function handleIncomingMeshSignal(fromId, fromName, toneIndex, payload, pairKey = '') {
  if (!payload || !fromId || fromId === state.selfId) return;
  ensureKnownPeer(fromId, fromName, toneIndex);
  let slot = state.peers.get(fromId);
  const isIceRestart = payload.type === 'offer' && payload.iceRestart === true;
  const isMediaReneg = payload.type === 'offer' && payload.mediaRenegotiate === true;
  const isInBandReneg = isIceRestart || isMediaReneg;
  if (payload.type === 'offer' && !isInBandReneg && slot && !isPeerSlotAlive(slot) && slot.pc && slot.pc.signalingState !== 'have-local-offer') {
    closePeerSlot(fromId, true);
    slot = null;
  }
  if (!slot) slot = createMeshPeerSlot(fromId, fromName, toneIndex, pairKey);
  else {
    if (fromName) slot.name = fromName;
    if (pairKey) slot.pairKey = pairKey;
  }

  try {
    if (payload.type === 'offer' && payload.sdp) {
      if (!isInBandReneg && isPeerSlotAlive(slot)) return;
      const isPolite = state.selfId.localeCompare(fromId) > 0;
      const offerCollision = slot.makingOffer || slot.pc.signalingState !== 'stable';
      if (offerCollision) {
        if (isInBandReneg && isPolite) {
          try {
            await slot.pc.setLocalDescription({ type: 'rollback' });
          } catch (rbErr) {
            console.warn('[LanBridge] Offer rollback failed:', rbErr);
          }
        } else if (isInBandReneg && !isPolite) {
          slot.pendingRenegotiate = true;
          return;
        }
      }
      await slot.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
      await flushPendingCandidates(slot);
      const answer = await slot.pc.createAnswer();
      await slot.pc.setLocalDescription(answer);
      const ansPkt = { type: 'answer', sdp: slot.pc.localDescription };
      if (isIceRestart && slot.dc && slot.dc.readyState === 'open') {
        safeSendJson(slot.dc, {
          kind: 'mesh-signal',
          roomId: state.roomId,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
          toId: fromId,
          payload: ansPkt,
        });
      }
      sendSignalToPeer(fromId, ansPkt);
    } else if (payload.type === 'answer' && payload.sdp) {
      if (slot.pc.signalingState === 'have-local-offer') {
        await slot.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await flushPendingCandidates(slot);
      }
    } else if (payload.type === 'candidate' && payload.candidate) {
      if (slot.pc.remoteDescription) {
        await slot.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
      } else {
        if (!Array.isArray(slot.pendingCandidates)) slot.pendingCandidates = [];
        slot.pendingCandidates.push(payload.candidate);
      }
    }
  } catch (err) {
    console.warn('[LanBridge] Mesh signal error:', payload && payload.type, err);
  } finally {
    if (slot && slot.pc && slot.pc.signalingState === 'stable' && slot.pendingRenegotiate) {
      flushPendingWatchRenegotiation(slot);
    }
  }
}

export function buildActivePeerList() {
  const list = [{ peerId: state.selfId, name: state.selfName, toneIndex: state.selfToneIndex }];
  state.peers.forEach((slot) => {
    if (slot.connected) list.push({ peerId: slot.id, name: slot.name, toneIndex: slot.toneIndex });
  });
  return list;
}

export function wireMeshDataChannel(slot, dc) {
  slot.dc = dc;
  configureDataChannelBuffers(dc);
  attachPeerConnectionMonitors(slot);

  dc.onopen = () => {
    configureDataChannelBuffers(dc);
    const wasConnected = slot.connected;
    slot.connected = true;
    slot.lastActivityAt = Date.now();
    slot.missedPings = 0;
    clearPeerDisconnectTimer(slot);
    state.peers.set(slot.id, slot);
    const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
    if (kp) {
      kp.connected = true;
      if (kp.pairKey) clearPeerReconnect(slot.id, true);
    }

    safeSendJson(dc, {
      kind: 'peer-hello',
      peerId: state.selfId,
      name: state.selfName,
      username: state.selfUsername,
      customStatus: state.selfCustomStatus,
      avatar: state.selfAvatar,
      toneIndex: state.selfToneIndex,
      roomId: state.roomId,
    });
    safeSendJson(dc, { kind: 'peer-list', peers: buildActivePeerList() });
    const recentUids = state.messages
      .filter((m) => m.direction !== 'system' && m.kind !== 'file' && m.uid)
      .slice(-200)
      .map((m) => m.uid);
    safeSendJson(dc, { kind: 'history-digest', uids: recentUids });

    state.manualDisconnects.delete(slot.id);
    onCodePeerConnected(slot.id);
    const prevAuto = state.autoReconnectTimers.get(slot.id);
    if (prevAuto) { clearTimeout(prevAuto); state.autoReconnectTimers.delete(slot.id); }
    startKeepAliveHeartbeat();
    requestWakeLock();
    if (state.prefs.keepAliveAudio) startKeepAliveAudio();
    refreshPeerUi();
    resetPeopleQrPanels();
    onWatchPeerConnected(slot);
    if (!wasConnected) {
      showToast(`${slot.name} connected`);
      pushNotification({ title: 'Peer connected', body: `${slot.name} connected via WebRTC`, route: `/dm/${encodeURIComponent(slot.id)}`, convoKey: slot.id });
    }
  };

  dc.onmessage = (evt) => {
    slot.lastActivityAt = Date.now();
    slot.missedPings = 0;
    if (slot.disconnectTimer) {
      clearPeerDisconnectTimer(slot);
      const kp = state.knownPeers.get(slot.id);
      if (kp && slot.connected) kp.connected = true;
      refreshPeerUi();
    }
    if (evt.data instanceof ArrayBuffer || ArrayBuffer.isView(evt.data)) {
      const view = evt.data instanceof ArrayBuffer
        ? new Uint8Array(evt.data)
        : new Uint8Array(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength);
      if (view.byteLength < 4) return;
      const seq = new DataView(view.buffer, view.byteOffset, 4).getUint32(0, false);
      const payload = view.subarray(4);
      handleIncomingFileChunk(slot, seq, payload);
      return;
    }

    let packet;
    try { packet = JSON.parse(evt.data); } catch (_err) { return; }

    if (packet.kind === 'ping') { safeSendJson(dc, { kind: 'pong', ts: packet.ts || Date.now() }); return; }
    if (packet.kind === 'pong') {
      const now = Date.now();
      slot.lastPongAt = now;
      const sentTs = Number(packet.ts);
      if (Number.isFinite(sentTs) && sentTs > 0 && now >= sentTs && now - sentTs < 30000) {
        slot.rttMs = Math.max(1, Math.round(now - sentTs));
      }
      updatePeerHealthDom(slot, true);
      updateHeroHealthIndicator(true);
      refreshConnectionStatus();
      return;
    }

    if (packet.kind === 'pair-key' && typeof packet.pairKey === 'string' && packet.pairKey.length >= 16) {
      const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
      if (kp) {
        kp.pairKey = packet.pairKey;
        slot.pairKey = packet.pairKey;
        if (isPeerSlotAlive(slot)) clearPeerReconnect(slot.id, true);
        persistRoomState();
        refreshPeerUi();
      }
      return;
    }

    if (packet.kind === 'peer-hello' || packet.kind === 'profile-update') {
      if (packet.peerId && packet.peerId !== state.selfId && slot.id !== packet.peerId && slot.id.startsWith('direct-')) {
        const oldId = slot.id;
        state.peers.delete(oldId);
        state.knownPeers.delete(oldId);
        const stale = state.peers.get(packet.peerId);
        if (stale && stale !== slot) {
          try { if (stale.dc) stale.dc.close(); if (stale.pc) stale.pc.close(); } catch (_err) {}
        }
        slot.id = packet.peerId;
        state.peers.set(slot.id, slot);
      }
      if (packet.name) slot.name = packet.name;
      if (typeof packet.username === 'string') slot.username = packet.username;
      if (typeof packet.customStatus === 'string') slot.customStatus = packet.customStatus;
      if (typeof packet.avatar === 'string') slot.avatar = isSafeAvatarUrl(packet.avatar) ? packet.avatar : '';
      if (typeof packet.toneIndex === 'number') slot.toneIndex = packet.toneIndex;
      const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
      if (kp) {
        kp.connected = isPeerSlotAlive(slot);
        if (typeof packet.username === 'string') kp.username = packet.username;
        if (typeof packet.customStatus === 'string') kp.customStatus = packet.customStatus;
        if (typeof packet.avatar === 'string') kp.avatar = isSafeAvatarUrl(packet.avatar) ? packet.avatar : '';
        if (typeof packet.pairKey === 'string' && packet.pairKey.length >= 16 && !kp.pairKey) {
          kp.pairKey = packet.pairKey;
        }
        if (!kp.pairKey && state.selfId.localeCompare(slot.id) < 0) {
          kp.pairKey = generatePairKey();
        }
        if (kp.pairKey) {
          slot.pairKey = kp.pairKey;
          clearPeerReconnect(slot.id, true);
          safeSendJson(dc, { kind: 'pair-key', peerId: state.selfId, pairKey: kp.pairKey });
        }
      }
      persistRoomState();
      renderSidebar();
      renderMembersPanel();
      renderMessages();
      updateConversationHeader();
      if (state.route.view === 'devices') renderDevicesView();
      if (state.route.view === 'transfers') renderTransfersPeersStrip();
      return;
    }

    if (packet.kind === 'peer-list' && Array.isArray(packet.peers)) {
      reconcileDiscoveredPeers(packet.peers);
      return;
    }

    if (packet.kind === 'mesh-signal') {
      if (packet.toId === state.selfId && packet.fromId) {
        if (packet.payload && packet.payload.type === 'reconnect-request') {
          const kp = state.knownPeers.get(packet.fromId);
          if (kp) handlePairSignalMessage(kp, packet);
        } else {
          handleIncomingMeshSignal(packet.fromId, packet.fromName || 'Peer', packet.toneIndex || 0, packet.payload, slot.pairKey || '');
        }
      } else if (packet.toId) {
        const targetSlot = state.peers.get(packet.toId);
        if (targetSlot && targetSlot.connected && targetSlot.dc && targetSlot.dc.readyState === 'open') {
          safeSendJson(targetSlot.dc, packet);
        }
      }
      return;
    }

    if (packet.kind === 'history-digest' && Array.isArray(packet.uids)) {
      const peerHas = new Set(packet.uids);
      const missing = state.messages
        .filter(
          (m) =>
            m.direction !== 'system' && m.kind !== 'file' && m.uid && !peerHas.has(m.uid) &&
            (m.targetId === 'all' || !m.targetId || m.targetId === slot.id || m.fromId === slot.id)
        )
        .slice(-80)
        .map((m) => ({
          uid: m.uid, kind: m.kind, fromId: m.fromId, fromName: m.fromName, toneIndex: m.toneIndex,
          targetId: m.targetId || 'all', body: m.body, ts: m.timestamp, bytes: m.bytes,
          replyTo: m.replyTo || null, reactions: m.reactions || {}, editedAt: m.editedAt || null, deleted: !!m.deleted,
        }));
      if (missing.length > 0) safeSendJson(dc, { kind: 'history-patch', items: missing });
      return;
    }

    if (packet.kind === 'history-patch' && Array.isArray(packet.items)) {
      let added = 0;
      packet.items.forEach((item) => {
        if (!item || !item.uid || state.messageUids.has(item.uid)) return;
        if (item.targetId && item.targetId !== 'all' && item.targetId !== state.selfId && item.fromId !== state.selfId) return;
        insertMessageObject({
          uid: item.uid, direction: item.fromId === state.selfId ? 'out' : 'in',
          kind: item.kind === 'json' ? 'json' : 'text',
          fromId: item.fromId || slot.id, fromName: item.fromName || slot.name,
          toneIndex: typeof item.toneIndex === 'number' ? item.toneIndex : slot.toneIndex,
          targetId: item.targetId || 'all', body: item.body, timestamp: item.ts || Date.now(),
          bytes: item.bytes || 0, replyTo: item.replyTo || null, reactions: item.reactions || {},
          editedAt: item.editedAt || null, deleted: !!item.deleted,
        }, { skipRender: true, persist: true });
        added++;
      });
      if (added > 0) { state.messages.sort((a, b) => a.timestamp - b.timestamp); renderMessages(); }
      return;
    }

    if (packet.kind === 'msg-react' && packet.uid && packet.emoji) {
      applyReactionLocal(packet.uid, packet.emoji, packet.fromId || slot.id, !!packet.add);
      return;
    }

    if (packet.kind === 'msg-edit' && packet.uid) {
      const m = state.messages.find((x) => x.uid === packet.uid);
      if (m && m.fromId === (packet.fromId || slot.id)) {
        m.body = String(packet.body || '');
        m.editedAt = packet.editedAt || Date.now();
        persistMessageRecord(m);
        renderMessages();
      }
      return;
    }

    if (packet.kind === 'msg-delete' && packet.uid) {
      const m = state.messages.find((x) => x.uid === packet.uid);
      if (m && m.fromId === (packet.fromId || slot.id)) {
        m.deleted = true;
        m.body = '';
        persistMessageRecord(m);
        renderMessages();
      }
      return;
    }

    if (packet.kind === 'file-start') { handleIncomingFileStart(slot, packet); return; }
    if (packet.kind === 'file-end') { handleIncomingFileEnd(slot, packet); return; }
    if (packet.kind === 'watch-sync' || packet.kind === 'watch-state-request' || packet.kind === 'watch-stop') {
      handleWatchSyncPacket(slot, packet);
      return;
    }
    if (
      packet.kind === 'watch-file-check' ||
      packet.kind === 'watch-file-have' ||
      packet.kind === 'watch-file-need' ||
      packet.kind === 'watch-file-start' ||
      packet.kind === 'watch-file-end' ||
      packet.kind === 'watch-file-cancel'
    ) {
      handleWatchFilePacket(slot, packet);
      return;
    }

    if (packet.kind === 'text' || packet.kind === 'json') {
      const isDm = packet.targetId && packet.targetId !== 'all';
      const convoKey = isDm ? (packet.fromId || slot.id) : 'all';
      const msg = addMessage({
        uid: packet.uid || `${slot.id}-${packet.ts || Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        direction: 'in', kind: packet.kind,
        fromId: packet.fromId || slot.id, fromName: packet.fromName || slot.name,
        toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : slot.toneIndex,
        targetId: packet.targetId || 'all', body: packet.body,
        timestamp: packet.ts || Date.now(), bytes: evt.data.length,
        replyTo: packet.replyTo || null, reactions: {},
      });
      const chatOpenForPeer = Boolean(
        state.chatModalPeerId === convoKey &&
        el['simple-chat-modal'] &&
        !el['simple-chat-modal'].hidden
      );
      if (msg && chatOpenForPeer) {
        state.unreadCounts.set(convoKey, 0);
        renderSimpleChatMessages(true);
      } else if (msg && !(state.route.view === 'chat' && state.activeTarget === convoKey)) {
        state.unreadCounts.set(convoKey, (state.unreadCounts.get(convoKey) || 0) + 1);
        renderSidebar();
        if (state.route.view === 'transfers') renderTransfersPeersStrip();
        if (state.route.view === 'devices') renderDevicesView();
        const bodyText = msg.kind === 'json' ? JSON.stringify(msg.body) : String(msg.body);
        showToast(`${msg.fromName}: ${bodyText.slice(0, 60)}${bodyText.length > 60 ? '...' : ''}`);
        pushNotification({
          title: isDm ? `${msg.fromName} (Chat)` : `${msg.fromName}`,
          body: bodyText,
          route: '/',
          convoKey,
        });
      }
    }
  };

  dc.onclose = () => closePeerSlot(slot.id, false);
  dc.onerror = () => closePeerSlot(slot.id, false);
}
