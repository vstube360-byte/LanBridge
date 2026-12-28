import { DATA_CHANNEL_NAME, DEFAULT_LOCAL_STORE_ID, PAYLOAD_PREFIX } from '../core/config.js';
import { el } from '../core/dom.js';
import { navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { createChatActionButton, createDeviceIconEl } from './chat.js';
import { closePeerSlot, wireMeshDataChannel } from '../network/mesh.js';
import { configureDataChannelBuffers, decodeSignalPayload, encodeSignalPayload, inspectLocalCandidates, primeCameraPermissionForLocalIPs, renderQrToCanvas, stopCameraScanner, waitForIceGatheringComplete } from '../network/qr.js';
import { enterRoom } from '../network/room.js';
import { clearPeerReconnect, getPeerHealthInfo, reconnectToPairedDevice, refreshPeerUi } from '../network/signaling.js';
import { syncShortCodeUi } from '../network/shortcode.js';
import { persistRoomState } from '../storage/db.js';
import { showToast } from '../ui/notifications.js';
import { getEffectiveRoster } from '../ui/sidebar.js';
import { randomCode } from '../utils/format.js';

export function resetPeopleQrPanels() {
  if (el['people-offer-idle']) el['people-offer-idle'].hidden = Boolean(state.pendingDirectInvite);
  if (el['people-offer-loading']) el['people-offer-loading'].hidden = true;
  if (el['people-offer-ready']) el['people-offer-ready'].hidden = !state.pendingDirectInvite;
  if (el['people-offer-token']) {
    el['people-offer-token'].value = (state.pendingDirectInvite && state.pendingDirectInvite.offerCode) || '';
  }
  if (el['devices-answer-wrap'] && !state.pendingDirectJoin) el['devices-answer-wrap'].hidden = true;
  syncShortCodeUi();
}

export async function removePeerById(peerId) {
  if (!peerId) return;
  state.manualDisconnects.add(peerId);
  const prevAuto = state.autoReconnectTimers.get(peerId);
  if (prevAuto) { clearTimeout(prevAuto); state.autoReconnectTimers.delete(peerId); }
  clearPeerReconnect(peerId, true);
  closePeerSlot(peerId, true);
  state.peers.delete(peerId);
  state.knownPeers.delete(peerId);
  await persistRoomState();
  refreshPeerUi();
  if (state.route.view === 'devices') renderDevicesView();
  showToast('Device removed');
}

export async function generateInlineOfferQr() {
  if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
  if (state.pendingDirectInvite) {
    try {
      if (state.pendingDirectInvite.dc) state.pendingDirectInvite.dc.close();
      if (state.pendingDirectInvite.pc) state.pendingDirectInvite.pc.close();
    } catch (_err) {}
    state.pendingDirectInvite = null;
  }

  if (el['people-offer-idle']) el['people-offer-idle'].hidden = true;
  if (el['people-offer-ready']) el['people-offer-ready'].hidden = true;
  if (el['people-offer-loading']) el['people-offer-loading'].hidden = false;

  await primeCameraPermissionForLocalIPs();
  const pc = new RTCPeerConnection({ iceServers: [] });
  const dc = pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true });
  configureDataChannelBuffers(dc);
  const tempId = `direct-${randomCode(5).toLowerCase()}`;
  state.pendingDirectInvite = { tempId, pc, dc, offerCode: '' };

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGatheringComplete(pc);
    const code = encodeSignalPayload(pc.localDescription);
    state.pendingDirectInvite.offerCode = code;
    const stats = inspectLocalCandidates(pc.localDescription.sdp);
    if (el['people-offer-ice-warning']) {
      el['people-offer-ice-warning'].hidden = !(stats.ipv4Count === 0 && stats.mdnsCount > 0);
    }
    renderQrToCanvas(el['people-offer-qr-canvas'], code);
    if (el['people-offer-token']) el['people-offer-token'].value = code;
    if (el['people-offer-meta']) el['people-offer-meta'].textContent = 'Have the other device scan this QR or copy the token';
    if (el['people-offer-loading']) el['people-offer-loading'].hidden = true;
    if (el['people-offer-ready']) el['people-offer-ready'].hidden = false;
  } catch (_err) {
    state.pendingDirectInvite = null;
    if (el['people-offer-loading']) el['people-offer-loading'].hidden = true;
    if (el['people-offer-idle']) el['people-offer-idle'].hidden = false;
    showToast('Could not generate WebRTC QR');
  }
}

export function renderDevicesView() {
  const listEl = el['people-rooms-list'];
  if (!listEl) return;
  resetPeopleQrPanels();

  const roster = getEffectiveRoster();
  listEl.innerHTML = '';

  if (roster.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'people-empty-state';
    const txt = document.createElement('p');
    txt.className = 'muted-copy';
    txt.textContent = 'No devices paired yet. Tap Show My QR or Scan QR to connect directly.';
    empty.appendChild(txt);
    listEl.appendChild(empty);
    return;
  }

  roster
    .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name))
    .forEach((peer) => {
      const row = document.createElement('div');
      row.className = 'device-row';

      const iconWrap = createDeviceIconEl(peer.connected, peer.connecting);

      const info = document.createElement('div');
      info.className = 'device-row-info';
      const nm = document.createElement('span');
      nm.className = 'device-row-name';
      nm.textContent = peer.name;
      const meta = document.createElement('span');
      meta.className = 'device-row-meta';
      if (peer.connected) {
        const slot = state.peers.get(peer.id);
        const health = getPeerHealthInfo(slot);
        const line = document.createElement('span');
        line.className = 'peer-health-line';
        const hDot = document.createElement('span');
        hDot.className = `live-health-dot ${health.cls}`;
        hDot.setAttribute('data-peer-health-dot', peer.id);
        const hTxt = document.createElement('span');
        hTxt.setAttribute('data-peer-health-text', peer.id);
        hTxt.textContent = health.text;
        line.appendChild(hDot);
        line.appendChild(hTxt);
        meta.appendChild(line);
      } else {
        meta.textContent = peer.connecting ? 'Reconnecting...' : 'Offline';
      }
      info.appendChild(nm);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'people-room-actions';

      const kp = state.knownPeers.get(peer.id);
      const isReconnecting = state.reconnectingPeers.has(peer.id);
      if (peer.connected) {
        actions.appendChild(createChatActionButton(peer.id));
      } else if (kp && kp.pairKey) {
        const reconBtn = document.createElement('button');
        reconBtn.type = 'button';
        reconBtn.className = 'btn-primary btn-xs';
        reconBtn.textContent = isReconnecting ? 'Connecting...' : 'Reconnect';
        reconBtn.disabled = isReconnecting;
        reconBtn.addEventListener('click', () => reconnectToPairedDevice(peer.id));
        actions.appendChild(reconBtn);
      }

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn-danger btn-xs';
      rmBtn.textContent = 'Remove';
      let confirmTimer = null;
      rmBtn.addEventListener('click', async () => {
        if (rmBtn.dataset.confirming !== '1') {
          rmBtn.dataset.confirming = '1';
          rmBtn.textContent = 'Confirm?';
          confirmTimer = setTimeout(() => {
            rmBtn.dataset.confirming = '0';
            rmBtn.textContent = 'Remove';
          }, 4000);
          return;
        }
        if (confirmTimer) clearTimeout(confirmTimer);
        await removePeerById(peer.id);
      });
      actions.appendChild(rmBtn);

      row.appendChild(iconWrap);
      row.appendChild(info);
      row.appendChild(actions);
      listEl.appendChild(row);
    });
}

export async function applyPairingCode(rawInput) {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) { showToast('Invalid QR code'); return; }

  if (trimmed.startsWith(PAYLOAD_PREFIX)) {
    let desc;
    try { desc = decodeSignalPayload(trimmed); } catch (err) { showToast(err.message); return; }
    if (desc.type === 'answer') {
      await applyDirectAnswerCode(trimmed);
      return;
    }
    // Offer -> create Answer QR inline
    await primeCameraPermissionForLocalIPs();
    if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
    if (state.pendingDirectJoin) {
      try { if (state.pendingDirectJoin.pc) state.pendingDirectJoin.pc.close(); } catch (_err) {}
      state.pendingDirectJoin = null;
    }
    const pc = new RTCPeerConnection({ iceServers: [] });
    state.pendingDirectJoin = { pc, dc: null };
    pc.ondatachannel = (evt) => {
      const slot = {
        id: `direct-${randomCode(5).toLowerCase()}`,
        name: 'Direct Peer', username: '', customStatus: '', avatar: '',
        toneIndex: Math.floor(Math.random() * 5),
        pc, dc: evt.channel, connected: false, nextOutSeq: 1, incomingFiles: new Map(),
      };
      wireMeshDataChannel(slot, evt.channel);
      state.pendingDirectJoin = null;
    };
    await pc.setRemoteDescription(desc);
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    await waitForIceGatheringComplete(pc);
    const ansCode = encodeSignalPayload(pc.localDescription);
    el['devices-answer-wrap'].hidden = false;
    el['devices-answer-code'].value = ansCode;
    if (el['devices-offer-paste']) el['devices-offer-paste'].value = '';
    renderQrToCanvas(el['devices-answer-qr-canvas'], ansCode);
    showToast('Answer ready — have the other device scan or paste it');
    return;
  }

  showToast('Unrecognized QR code (expected WebRTC QR)');
}

export async function openDirectQrModal() {
  if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
  navigate('/people');
  generateInlineOfferQr();
}

export async function applyDirectAnswerCode(rawCode) {
  if (!state.pendingDirectInvite) { showToast('Tap Show My QR first'); return; }
  try {
    const desc = decodeSignalPayload(rawCode);
    if (desc.type !== 'answer') throw new Error('Expected an Answer QR code');
    const { tempId, pc, dc } = state.pendingDirectInvite;
    await pc.setRemoteDescription(desc);
    const slot = {
      id: tempId, name: 'Direct Peer', username: '', customStatus: '', avatar: '',
      toneIndex: Math.floor(Math.random() * 5), pc, dc, connected: false,
      nextOutSeq: 1, incomingFiles: new Map(),
    };
    wireMeshDataChannel(slot, dc);
    state.pendingDirectInvite = null;
    if (el['people-answer-paste']) el['people-answer-paste'].value = '';
    resetPeopleQrPanels();
    closeDirectQrModal();
    showToast('Connecting peer via WebRTC...');
  } catch (err) {
    showToast(err.message || 'Invalid answer QR code');
  }
}

export function closeDirectQrModal() {
  stopCameraScanner();
  if (el['direct-qr-modal']) el['direct-qr-modal'].hidden = true;
}
