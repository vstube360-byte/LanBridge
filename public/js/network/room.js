import { DEFAULT_LOCAL_STORE_ID, MAX_INLINE_PREVIEW_BYTES, STORAGE_KEYS } from '../core/config.js';
import { navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { insertMessageObject, renderMessages, updateConversationHeader } from '../features/chat.js';
import { renderDevicesView, resetPeopleQrPanels } from '../features/devices.js';
import { ensurePipStreamReady, hideMiniplayer, registerAutoPipMediaSession, releaseWakeLock, requestWakeLock, stopPipDrawLoop, syncMiniplayerUi } from '../features/keepalive.js';
import { renderTransfersDashboard } from '../features/transfers.js';
import { closePeerSlot } from './mesh.js';
import { stopDevicesScanner } from './qr.js';
import { refreshConnectionStatus, startSignalingForRoom, stopSignalingLoops } from './signaling.js';
import { clearRoomStorage, idbDelete, idbGet, idbGetAllByIndex, idbPut, persistRoomState } from '../storage/db.js';
import { showToast } from '../ui/notifications.js';
import { setStatus } from '../ui/settings.js';
import { renderMembersPanel, renderSidebar } from '../ui/sidebar.js';
import { generateRoomId, isSafeAvatarUrl, syncSelfIdentityUi } from '../utils/format.js';
import { revokePreviewUrls } from '../utils/pwa.js';

export async function enterRoom(roomId, options = {}) {
  if (!roomId) return;
  if (state.roomId && state.roomId !== roomId) closeAllPeerConnections();

  state.roomId = roomId;
  state.messages = [];
  state.messageUids.clear();
  state.knownPeers.clear();
  revokePreviewUrls();

  const savedRoom = await idbGet('rooms', roomId);
  if (savedRoom && Array.isArray(savedRoom.knownPeers)) {
    savedRoom.knownPeers.forEach((p) => {
      if (p && p.id && p.id !== state.selfId) {
        state.knownPeers.set(p.id, {
          id: p.id, name: p.name || 'Peer', username: p.username || '',
          customStatus: p.customStatus || '', avatar: isSafeAvatarUrl(p.avatar) ? p.avatar : '',
          toneIndex: typeof p.toneIndex === 'number' ? p.toneIndex : 0,
          pairKey: typeof p.pairKey === 'string' ? p.pairKey : '',
          connected: false, lastSeen: p.lastSeen || 0,
        });
      }
    });
  }

  const savedMsgs = await idbGetAllByIndex('messages', 'by_room', roomId);
  savedMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  for (let i = 0; i < savedMsgs.length; i++) {
    const m = savedMsgs[i];
    if (!m || !m.uid) continue;
    if (m.kind === 'file' && !m.complete && !m.failed) {
      m.failed = true;
      await idbPut('messages', m);
    }
    if (!m.reactions) m.reactions = {};
    insertMessageObject(m, { skipRender: true, persist: false });
    if (m.kind === 'file' && m.complete && m.mime && m.mime.startsWith('image/') && (m.size || 0) <= MAX_INLINE_PREVIEW_BYTES) {
      const fileRec = await idbGet('files', m.uid);
      if (fileRec && fileRec.blob) {
        const url = URL.createObjectURL(fileRec.blob);
        state.previewUrls.set(m.uid, url);
        m.blobUrl = url;
      }
    }
  }

  await persistRoomState();
  syncSelfIdentityUi();
  renderSidebar();
  renderMembersPanel();
  updateConversationHeader();
  renderMessages();
  if (state.route.view === 'devices') renderDevicesView();
  if (state.route.view === 'transfers') renderTransfersDashboard();
  refreshConnectionStatus();

  await requestWakeLock();
  startSignalingForRoom(roomId);
  ensurePipStreamReady();
  registerAutoPipMediaSession();
  syncMiniplayerUi();

  if (options.navigateTo) navigate(options.navigateTo);
}

export async function createNewRoom({ goToDevices = false } = {}) {
  const newRoomId = generateRoomId();
  await enterRoom(newRoomId, { navigateTo: goToDevices ? '/people' : '/' });
  showToast(`Created room ${newRoomId}`);
}

export async function restoreSavedRoomOnBoot() {
  let savedRoomId = '';
  try { savedRoomId = localStorage.getItem(STORAGE_KEYS.ACTIVE_ROOM) || ''; } catch (_err) {}
  await enterRoom(savedRoomId || DEFAULT_LOCAL_STORE_ID);
}

export function closeAllPeerConnections() {
  stopSignalingLoops();
  Array.from(state.peers.keys()).forEach((id) => closePeerSlot(id, true));
  state.peers.clear();
  if (state.pendingDirectInvite) {
    try { if (state.pendingDirectInvite.dc) state.pendingDirectInvite.dc.close(); if (state.pendingDirectInvite.pc) state.pendingDirectInvite.pc.close(); } catch (_err) {}
    state.pendingDirectInvite = null;
  }
  if (state.pendingDirectJoin) {
    try { if (state.pendingDirectJoin.dc) state.pendingDirectJoin.dc.close(); if (state.pendingDirectJoin.pc) state.pendingDirectJoin.pc.close(); } catch (_err) {}
    state.pendingDirectJoin = null;
  }
}

export async function leaveAndForgetRoom() {
  const oldStore = state.roomId || DEFAULT_LOCAL_STORE_ID;
  state.knownPeers.forEach((_kp, id) => state.manualDisconnects.add(id));
  state.autoReconnectTimers.forEach((t) => clearTimeout(t));
  state.autoReconnectTimers.clear();
  stopDevicesScanner();
  closeAllPeerConnections();
  state.knownPeers.clear();
  await idbPut('rooms', { roomId: oldStore, knownPeers: [], updatedAt: Date.now() });
  await hideMiniplayer({ forceExitPip: true });
  stopPipDrawLoop();
  releaseWakeLock();
  resetPeopleQrPanels();
  syncSelfIdentityUi();
  setStatus('Ready · Direct P2P', 'neutral');
  renderSidebar();
  renderMembersPanel();
  renderMessages();
  if (state.route.view === 'devices') renderDevicesView();
  if (state.route.view === 'transfers') renderTransfersDashboard();
  showToast('Disconnected and cleared peers');
}

export async function deleteRoomById(roomId) {
  if (!roomId) return;
  const wasCurrent = state.roomId === roomId;
  try {
    await fetch(`/api/signal/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
  } catch (_err) {}
  await clearRoomStorage(roomId);
  await idbDelete('rooms', roomId);

  if (wasCurrent) {
    stopDevicesScanner();
    closeAllPeerConnections();
    state.roomId = null;
    state.knownPeers.clear();
    state.messages = [];
    state.messageUids.clear();
    state.unreadCounts.clear();
    state.outgoingFileQueue = [];
    state.isSendingFile = false;
    revokePreviewUrls();
    try { localStorage.removeItem(STORAGE_KEYS.ACTIVE_ROOM); } catch (_err) {}
    await hideMiniplayer({ forceExitPip: true });
    stopPipDrawLoop();
    releaseWakeLock();
    syncSelfIdentityUi();
    setStatus('Ready on local device', 'neutral');
    renderSidebar();
    renderMembersPanel();
    renderMessages();
    if (state.route.view === 'transfers') renderTransfersDashboard();
  }

  if (state.route.view === 'devices') renderDevicesView();
  showToast(`Deleted ${roomId}`);
}
