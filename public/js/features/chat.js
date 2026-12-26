import { el } from '../core/dom.js';
import { flashMessage, navigate, syncChatLayout } from '../core/router.js';
import { state } from '../core/state.js';
import { renderDevicesView } from './devices.js';
import { downloadSavedFile, renderTransfersDashboard, renderTransfersPeersStrip } from './transfers.js';
import { safeSendJson } from '../network/qr.js';
import { getOnlinePeerCount, isPeerSlotAlive } from '../network/signaling.js';
import { persistMessageRecord } from '../storage/db.js';
import { showToast } from '../ui/notifications.js';
import { openContextMenu, openEmojiPicker, openProfilePopover } from '../ui/popovers.js';
import { syncMuteButtonUi } from '../ui/settings.js';
import { getEffectiveRoster } from '../ui/sidebar.js';
import { buildMessageContentEl, createFileIconEl, formatBytes, formatTime, renderAvatarContents } from '../utils/format.js';

export function updateConversationHeader() {
  syncChatLayout();
  syncMuteButtonUi();
  if (state.activeTarget === 'all') {
    const online = getOnlinePeerCount();
    if (el['chat-title']) el['chat-title'].textContent = '# Everyone';
    if (el['chat-subtitle']) el['chat-subtitle'].textContent = online > 0 ? `Direct WebRTC · ${online} connected` : 'Direct WebRTC · No peers connected';
    if (el['composer-input']) el['composer-input'].placeholder = 'Message #Everyone...';
    return;
  }
  const peer = getEffectiveRoster().find((p) => p.id === state.activeTarget);
  const peerName = peer ? peer.name : 'Direct Message';
  if (el['chat-title']) el['chat-title'].textContent = `@ ${peerName}`;
  if (el['chat-subtitle']) el['chat-subtitle'].textContent = peer && peer.connected ? 'Direct P2P · Online' : 'Direct P2P · Offline';
  if (el['composer-input']) el['composer-input'].placeholder = `Message ${peerName}...`;
}

export function startReply(msg) {
  state.replyTo = {
    uid: msg.uid,
    fromName: msg.direction === 'out' ? 'You' : (msg.fromName || 'Peer'),
    snippet: msg.kind === 'file' ? `File: ${msg.name}` : String(msg.kind === 'json' ? JSON.stringify(msg.body) : msg.body).slice(0, 80),
  };
  syncReplyBanner();
  el['composer-input'].focus();
}

export function syncReplyBanner() {
  if (!el['reply-banner']) return;
  if (!state.replyTo) { el['reply-banner'].hidden = true; return; }
  el['reply-banner-author'].textContent = state.replyTo.fromName;
  el['reply-banner-snippet'].textContent = state.replyTo.snippet;
  el['reply-banner'].hidden = false;
}

export function applyReactionLocal(uid, emoji, actorId, add) {
  const msg = state.messages.find((m) => m.uid === uid);
  if (!msg) return;
  if (!msg.reactions) msg.reactions = {};
  if (!Array.isArray(msg.reactions[emoji])) msg.reactions[emoji] = [];
  const list = msg.reactions[emoji];
  const idx = list.indexOf(actorId);
  if (add && idx === -1) list.push(actorId);
  if (!add && idx !== -1) list.splice(idx, 1);
  if (list.length === 0) delete msg.reactions[emoji];
  persistMessageRecord(msg);
  renderMessages();
}

export function toggleReaction(msg, emoji) {
  if (!msg || !msg.uid || msg.deleted) return;
  const list = (msg.reactions && msg.reactions[emoji]) || [];
  const add = !list.includes(state.selfId);
  applyReactionLocal(msg.uid, emoji, state.selfId, add);
  const packet = { kind: 'msg-react', uid: msg.uid, emoji, fromId: state.selfId, add };
  state.peers.forEach((p) => {
    if (p.connected && p.dc && p.dc.readyState === 'open') {
      if (!msg.targetId || msg.targetId === 'all' || msg.targetId === p.id || msg.fromId === p.id) {
        safeSendJson(p.dc, packet);
      }
    }
  });
}

export function saveEditedMessage(msg, newBody) {
  const trimmed = String(newBody || '').trim();
  if (!trimmed) return;
  msg.body = trimmed;
  msg.editedAt = Date.now();
  state.editingUid = null;
  persistMessageRecord(msg);
  renderMessages();
  const packet = { kind: 'msg-edit', uid: msg.uid, fromId: state.selfId, body: trimmed, editedAt: msg.editedAt };
  state.peers.forEach((p) => {
    if (p.connected && p.dc && p.dc.readyState === 'open') {
      if (!msg.targetId || msg.targetId === 'all' || msg.targetId === p.id) safeSendJson(p.dc, packet);
    }
  });
}

export function deleteOwnMessage(msg) {
  if (!msg || msg.direction !== 'out') return;
  msg.deleted = true;
  msg.body = '';
  persistMessageRecord(msg);
  renderMessages();
  const packet = { kind: 'msg-delete', uid: msg.uid, fromId: state.selfId };
  state.peers.forEach((p) => {
    if (p.connected && p.dc && p.dc.readyState === 'open') {
      if (!msg.targetId || msg.targetId === 'all' || msg.targetId === p.id) safeSendJson(p.dc, packet);
    }
  });
}

export function insertMessageObject(msg, opts = {}) {
  if (!msg.id) msg.id = state.nextMsgId++;
  if (!msg.uid) msg.uid = `${msg.fromId || state.selfId}-${msg.timestamp || Date.now()}-${state.nextLocalSeq++}`;
  if (!msg.reactions) msg.reactions = {};
  if (msg.direction !== 'system' && state.messageUids.has(msg.uid)) return null;
  if (msg.direction !== 'system') state.messageUids.add(msg.uid);
  state.messages.push(msg);
  if (opts.persist !== false) persistMessageRecord(msg);
  if (!opts.skipRender && state.route.view === 'chat') renderMessages();
  if (!opts.skipRender && msg.kind === 'file' && state.route.view === 'transfers') renderTransfersDashboard();
  if (!opts.skipRender && msg.kind === 'text' && state.chatModalPeerId && el['simple-chat-modal'] && !el['simple-chat-modal'].hidden) {
    renderSimpleChatMessages(true);
  }
  return msg;
}

export function addMessage(msg) {
  return insertMessageObject(msg, { skipRender: false, persist: true });
}

export function getVisibleMessages() {
  return state.messages.filter((msg) => {
    if (state.streamFilter === 'files' && msg.kind !== 'file') return false;
    if (msg.direction === 'system') return state.activeTarget === 'all';
    if (state.activeTarget === 'all') return !msg.targetId || msg.targetId === 'all';
    const isOutToTarget = msg.direction === 'out' && msg.targetId === state.activeTarget;
    const isInFromTarget = msg.direction === 'in' && msg.fromId === state.activeTarget && msg.targetId === state.selfId;
    return isOutToTarget || isInFromTarget;
  });
}

export function renderMessages() {
  const container = el['chat-messages'];
  if (!container) return;
  container.innerHTML = '';
  container.classList.toggle('is-compact', state.prefs.compactBubbles);

  const visible = getVisibleMessages();
  if (visible.length === 0) {
    el['chat-empty-state'].hidden = false;
    el['chat-empty-title'].textContent =
      state.activeTarget === 'all' ? 'Connect with people nearby' : 'Start a direct conversation';
    el['chat-empty-copy'].textContent =
      state.activeTarget === 'all'
        ? 'Scan WebRTC QR codes to connect directly over local Wi-Fi. Messages and files stay on your devices.'
        : 'Messages and files sent here are private between you and this peer.';
    el['chat-empty-actions'].hidden = getOnlinePeerCount() > 0;
    return;
  }

  el['chat-empty-state'].hidden = true;

  visible.forEach((msg) => {
    if (msg.direction === 'system') {
      const sys = document.createElement('div');
      sys.className = 'msg-system-row';
      sys.textContent = `${formatTime(msg.timestamp)} · ${msg.body}`;
      container.appendChild(sys);
      return;
    }

    const row = document.createElement('article');
    row.className = `msg-row ${msg.direction === 'out' ? 'is-own' : ''}`;
    row.setAttribute('data-msg-uid', msg.uid);

    // Right-click desktop context menu
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu(msg, e.clientX, e.clientY);
    });
    // Mobile long-press context menu
    let pressTimer = null;
    row.addEventListener('touchstart', (e) => {
      const touch = e.touches && e.touches[0];
      if (!touch) return;
      pressTimer = setTimeout(() => {
        openContextMenu(msg, touch.clientX, touch.clientY);
      }, 460);
    }, { passive: true });
    const cancelPress = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
    row.addEventListener('touchend', cancelPress);
    row.addEventListener('touchmove', cancelPress);

    // Avatar button -> Profile Popover
    const avBtn = document.createElement('button');
    avBtn.type = 'button';
    avBtn.className = `msg-avatar-btn avatar ${msg.direction === 'out' ? 'avatar-self' : `avatar-tone-${Math.abs(msg.toneIndex || 0) % 5}`}`;
    const authorName = msg.direction === 'out' ? state.selfName : (msg.fromName || 'Peer');
    const peerMatch = msg.direction === 'out' ? null : getEffectiveRoster().find((p) => p.id === msg.fromId);
    const authorAvatar = msg.direction === 'out' ? state.selfAvatar : (peerMatch ? peerMatch.avatar : '');
    renderAvatarContents(avBtn, authorName, authorAvatar);
    avBtn.addEventListener('click', (e) => {
      const targetPerson = msg.direction === 'out'
        ? { id: state.selfId, name: state.selfName, username: state.selfUsername, customStatus: state.selfCustomStatus, avatar: state.selfAvatar, toneIndex: state.selfToneIndex, connected: true, isSelf: true }
        : (peerMatch || { id: msg.fromId, name: authorName, avatar: '', toneIndex: msg.toneIndex || 0, connected: false });
      openProfilePopover(targetPerson, e.currentTarget);
    });
    row.appendChild(avBtn);

    const col = document.createElement('div');
    col.className = 'msg-body-col';

    // Quoted Reply Reference
    if (msg.replyTo && !msg.deleted) {
      const refBtn = document.createElement('button');
      refBtn.type = 'button';
      refBtn.className = 'msg-reply-ref';
      const ra = document.createElement('span');
      ra.className = 'msg-reply-author';
      ra.textContent = msg.replyTo.fromName;
      const rs = document.createElement('span');
      rs.className = 'msg-reply-snippet';
      rs.textContent = msg.replyTo.snippet;
      refBtn.appendChild(ra);
      refBtn.appendChild(rs);
      refBtn.addEventListener('click', () => flashMessage(msg.replyTo.uid));
      col.appendChild(refBtn);
    }

    // Header: Author + Timestamp (+ edited)
    const head = document.createElement('div');
    head.className = 'msg-header';
    const authorBtn = document.createElement('button');
    authorBtn.type = 'button';
    authorBtn.className = 'msg-author-btn';
    authorBtn.textContent = msg.direction === 'out' ? `${state.selfName} (You)` : authorName;
    authorBtn.addEventListener('click', (e) => avBtn.click());
    const metaText = document.createElement('span');
    metaText.className = 'msg-meta-text';
    metaText.textContent = `${formatTime(msg.timestamp)}${msg.editedAt && !msg.deleted ? ' · edited' : ''}`;
    head.appendChild(authorBtn);
    head.appendChild(metaText);
    col.appendChild(head);

    // Content / Edit Mode / File Card
    if (msg.deleted) {
      const del = document.createElement('div');
      del.className = 'msg-content is-deleted';
      del.textContent = 'Message deleted';
      col.appendChild(del);
    } else if (state.editingUid === msg.uid) {
      const editWrap = document.createElement('div');
      editWrap.className = 'msg-edit-box';
      const ta = document.createElement('textarea');
      ta.className = 'text-input';
      ta.rows = 2;
      ta.value = String(msg.body || '');
      const actRow = document.createElement('div');
      actRow.className = 'msg-edit-actions';
      const saveB = document.createElement('button');
      saveB.type = 'button';
      saveB.className = 'btn-primary btn-xs';
      saveB.textContent = 'Save';
      saveB.addEventListener('click', () => saveEditedMessage(msg, ta.value));
      const cancelB = document.createElement('button');
      cancelB.type = 'button';
      cancelB.className = 'btn-ghost btn-xs';
      cancelB.textContent = 'Cancel';
      cancelB.addEventListener('click', () => { state.editingUid = null; renderMessages(); });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEditedMessage(msg, ta.value); }
        if (e.key === 'Escape') { state.editingUid = null; renderMessages(); }
      });
      actRow.appendChild(saveB);
      actRow.appendChild(cancelB);
      editWrap.appendChild(ta);
      editWrap.appendChild(actRow);
      col.appendChild(editWrap);
      requestAnimationFrame(() => ta.focus());
    } else if (msg.kind === 'file') {
      const card = document.createElement('div');
      card.className = 'msg-file-card';
      const top = document.createElement('div');
      top.className = 'msg-file-head';
      top.appendChild(createFileIconEl(msg.name, msg.mime));
      const fm = document.createElement('div');
      fm.className = 'msg-file-meta';
      const fn = document.createElement('div');
      fn.className = 'msg-file-name';
      fn.textContent = msg.name;
      const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
      const fs = document.createElement('div');
      fs.className = 'msg-file-sub';
      fs.setAttribute('data-file-status', String(msg.id));
      fs.textContent = msg.failed
        ? `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} · Failed`
        : msg.complete
        ? `${formatBytes(msg.size)} · Ready`
        : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;
      fm.appendChild(fn);
      fm.appendChild(fs);
      top.appendChild(fm);
      card.appendChild(top);

      if (!msg.complete && !msg.failed) {
        const track = document.createElement('div');
        track.className = 'progress-track';
        const fill = document.createElement('div');
        fill.className = 'progress-fill';
        fill.setAttribute('data-file-bar', String(msg.id));
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        card.appendChild(track);
      } else if (msg.complete) {
        const previewUrl = msg.blobUrl || state.previewUrls.get(msg.uid);
        if (previewUrl && msg.mime && msg.mime.startsWith('image/')) {
          const img = document.createElement('img');
          img.className = 'msg-file-preview';
          img.src = previewUrl;
          img.alt = msg.name;
          card.appendChild(img);
        }
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'btn-secondary btn-xs';
        dl.style.alignSelf = 'flex-start';
        dl.textContent = msg.direction === 'in' ? 'Save File' : 'Download Copy';
        dl.addEventListener('click', () => downloadSavedFile(msg));
        card.appendChild(dl);
      }
      col.appendChild(card);
    } else if (msg.kind === 'json') {
      const pre = document.createElement('pre');
      pre.className = 'msg-codeblock';
      pre.textContent = JSON.stringify(msg.body, null, 2);
      col.appendChild(pre);
    } else {
      col.appendChild(buildMessageContentEl(msg.body));
    }

    // Reaction pills
    const reactionEntries = Object.entries(msg.reactions || {}).filter(([, list]) => Array.isArray(list) && list.length > 0);
    if (reactionEntries.length > 0 && !msg.deleted) {
      const rBar = document.createElement('div');
      rBar.className = 'msg-reactions';
      reactionEntries.forEach(([emoji, list]) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `reaction-chip ${list.includes(state.selfId) ? 'is-mine' : ''}`;
        chip.textContent = `${emoji} ${list.length}`;
        chip.addEventListener('click', () => toggleReaction(msg, emoji));
        rBar.appendChild(chip);
      });
      col.appendChild(rBar);
    }

    row.appendChild(col);

    // Hover Quick Actions (hidden until hover)
    if (!msg.deleted) {
      const hover = document.createElement('div');
      hover.className = 'msg-hover-actions';
      const reactB = document.createElement('button');
      reactB.type = 'button';
      reactB.className = 'quick-act-btn';
      reactB.title = 'Add reaction';
      reactB.textContent = '😀';
      reactB.addEventListener('click', (e) => openEmojiPicker(e.currentTarget, (em) => toggleReaction(msg, em)));
      hover.appendChild(reactB);

      const replyB = document.createElement('button');
      replyB.type = 'button';
      replyB.className = 'quick-act-btn';
      replyB.title = 'Reply';
      replyB.textContent = '↩';
      replyB.addEventListener('click', () => startReply(msg));
      hover.appendChild(replyB);

      if (msg.direction === 'out' && msg.kind === 'text') {
        const editB = document.createElement('button');
        editB.type = 'button';
        editB.className = 'quick-act-btn';
        editB.title = 'Edit';
        editB.textContent = '✎';
        editB.addEventListener('click', () => { state.editingUid = msg.uid; renderMessages(); });
        hover.appendChild(editB);
      }
      if (msg.direction === 'out') {
        const delB = document.createElement('button');
        delB.type = 'button';
        delB.className = 'quick-act-btn is-danger';
        delB.title = 'Delete';
        delB.textContent = '×';
        delB.addEventListener('click', () => deleteOwnMessage(msg));
        hover.appendChild(delB);
      }
      row.appendChild(hover);
    }

    container.appendChild(row);
  });

  if (state.prefs.autoScroll) {
    el['chat-feed-wrap'].scrollTop = el['chat-feed-wrap'].scrollHeight;
  }
  if (state.route.view === 'transfers') renderTransfersDashboard();
}

export function hasAnyOpenConnection() {
  return getOnlinePeerCount() > 0;
}

export function sendPayload() {
  if (!state.roomId) { showToast('Create or join a room first'); navigate('/people'); return; }
  const raw = el['composer-input'].value;
  if (!raw.trim()) return;

  const ts = Date.now();
  const uid = `${state.selfId}-${ts}-${state.nextLocalSeq++}`;
  const targetId = state.activeTarget;
  const replyTo = state.replyTo ? { ...state.replyTo } : null;
  const packet = {
    uid, kind: 'text', fromId: state.selfId, fromName: state.selfName,
    toneIndex: state.selfToneIndex, targetId, body: raw, ts, replyTo,
  };
  const serialized = JSON.stringify(packet);
  state.peers.forEach((peer) => {
    if (!peer.connected || !peer.dc || peer.dc.readyState !== 'open') return;
    if (targetId === 'all' || targetId === peer.id) safeSendJson(peer.dc, packet);
  });

  addMessage({
    uid, direction: 'out', kind: 'text', fromId: state.selfId, fromName: state.selfName,
    toneIndex: state.selfToneIndex, targetId, body: raw, timestamp: ts,
    bytes: serialized.length, replyTo, reactions: {},
  });

  el['composer-input'].value = '';
  el['composer-input'].style.height = 'auto';
  state.replyTo = null;
  syncReplyBanner();
}

export function insertFormatting(fmt) {
  const ta = el['composer-input'];
  const start = ta.selectionStart || 0;
  const end = ta.selectionEnd || 0;
  const sel = ta.value.slice(start, end);
  let replacement = sel;
  if (fmt === 'bold') replacement = `**${sel || 'bold'}**`;
  else if (fmt === 'italic') replacement = `*${sel || 'italic'}*`;
  else if (fmt === 'code') replacement = `\`${sel || 'code'}\``;
  else if (fmt === 'block') replacement = `\`\`\`\n${sel || 'code'}\n\`\`\``;
  else if (fmt === 'quote') replacement = `> ${sel || 'quote'}`;
  ta.value = ta.value.slice(0, start) + replacement + ta.value.slice(end);
  ta.focus();
  autoGrowComposer();
}

export function autoGrowComposer() {
  const ta = el['composer-input'];
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
}

export function createDeviceIconEl(isOnline, isConnecting) {
  const wrap = document.createElement('span');
  wrap.className = `ft-device-icon ${isOnline ? 'is-online' : ''}`;
  wrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4" stroke-linecap="round"/></svg>';
  const dot = document.createElement('span');
  dot.className = `presence-dot ${isOnline ? 'is-online' : isConnecting ? 'is-connecting' : ''}`;
  wrap.appendChild(dot);
  return wrap;
}

export function createChatActionButton(peerId) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-secondary btn-xs';
  btn.textContent = 'Chat';
  const unread = state.unreadCounts.get(peerId) || 0;
  if (unread > 0) {
    const pill = document.createElement('span');
    pill.className = 'chat-unread-pill';
    pill.textContent = unread > 99 ? '99+' : String(unread);
    btn.appendChild(pill);
  }
  btn.addEventListener('click', () => openSimpleChat(peerId));
  return btn;
}

export function updateSimpleChatStatus() {
  const peerId = state.chatModalPeerId;
  if (!peerId || !el['simple-chat-modal'] || el['simple-chat-modal'].hidden) return;
  const slot = state.peers.get(peerId);
  const kp = state.knownPeers.get(peerId);
  const connected = isPeerSlotAlive(slot);
  if (el['simple-chat-title']) {
    el['simple-chat-title'].textContent = (slot && slot.name) || (kp && kp.name) || 'Chat';
  }
  if (el['simple-chat-status']) {
    el['simple-chat-status'].textContent = connected ? 'Connected' : 'Offline';
  }
  if (el['simple-chat-input']) {
    el['simple-chat-input'].disabled = !connected;
    el['simple-chat-input'].placeholder = connected ? 'Type a message...' : 'Device offline';
  }
  if (el['btn-simple-chat-send']) {
    el['btn-simple-chat-send'].disabled = !connected;
  }
}

export function openSimpleChat(peerId) {
  if (!peerId || !el['simple-chat-modal']) return;
  state.chatModalPeerId = peerId;
  state.unreadCounts.set(peerId, 0);
  el['simple-chat-modal'].hidden = false;
  updateSimpleChatStatus();
  renderSimpleChatMessages(true);
  if (state.route.view === 'transfers') renderTransfersPeersStrip();
  if (state.route.view === 'devices') renderDevicesView();
  if (el['simple-chat-input'] && !el['simple-chat-input'].disabled) {
    setTimeout(() => { try { el['simple-chat-input'].focus(); } catch (_err) {} }, 20);
  }
}

export function closeSimpleChat() {
  if (!el['simple-chat-modal'] || el['simple-chat-modal'].hidden) return;
  el['simple-chat-modal'].hidden = true;
  state.chatModalPeerId = null;
}

export function renderSimpleChatMessages(scrollToBottom = false) {
  const container = el['simple-chat-messages'];
  const peerId = state.chatModalPeerId;
  if (!container || !peerId) return;
  const msgs = state.messages.filter((m) => {
    if (!m || m.kind !== 'text' || m.deleted) return false;
    const isOut = m.direction === 'out' && m.targetId === peerId;
    const isIn = m.direction === 'in' && m.fromId === peerId && (!m.targetId || m.targetId === state.selfId || m.targetId === 'all');
    return isOut || isIn;
  });
  container.innerHTML = '';
  if (msgs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'simple-chat-empty';
    empty.textContent = 'No messages yet.';
    container.appendChild(empty);
    return;
  }
  msgs.forEach((m) => {
    const bubble = document.createElement('div');
    bubble.className = `simple-chat-bubble ${m.direction === 'out' ? 'is-out' : 'is-in'}`;
    const body = document.createElement('span');
    body.textContent = String(m.body || '');
    const time = document.createElement('span');
    time.className = 'simple-chat-time';
    try {
      time.textContent = new Date(m.timestamp || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (_err) {
      time.textContent = '';
    }
    bubble.appendChild(body);
    bubble.appendChild(time);
    container.appendChild(bubble);
  });
  if (scrollToBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

export function sendSimpleChatMessage() {
  const peerId = state.chatModalPeerId;
  const input = el['simple-chat-input'];
  if (!peerId || !input) return;
  const text = input.value.trim();
  if (!text) return;
  const slot = state.peers.get(peerId);
  if (!isPeerSlotAlive(slot) || !slot.dc || slot.dc.readyState !== 'open') {
    updateSimpleChatStatus();
    showToast('Device is offline');
    return;
  }
  const ts = Date.now();
  const uid = `${state.selfId}-${ts}-${state.nextLocalSeq++}`;
  const packet = {
    uid,
    kind: 'text',
    fromId: state.selfId,
    fromName: state.selfName,
    toneIndex: state.selfToneIndex,
    targetId: peerId,
    body: text,
    ts,
    replyTo: null,
  };
  const serialized = JSON.stringify(packet);
  safeSendJson(slot.dc, packet);
  input.value = '';
  input.style.height = 'auto';
  addMessage({
    uid,
    direction: 'out',
    kind: 'text',
    fromId: state.selfId,
    fromName: state.selfName,
    toneIndex: state.selfToneIndex,
    targetId: peerId,
    body: text,
    timestamp: ts,
    bytes: serialized.length,
    replyTo: null,
    reactions: {},
  });
  renderSimpleChatMessages(true);
  input.focus();
}
