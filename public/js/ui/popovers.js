import { EMOJI_CATALOG, QUICK_REACTIONS } from '../core/config.js';
import { el } from '../core/dom.js';
import { closeAllPopovers, navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { deleteOwnMessage, renderMessages, startReply, toggleReaction } from '../features/chat.js';
import { showToast } from './notifications.js';
import { isConvoMuted, renderAvatarContents, sanitizeUsername, saveProfile, toggleMuteConvo } from '../utils/format.js';
import { copyText } from '../utils/pwa.js';

export function positionFloatingEl(node, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  const popW = node.offsetWidth || 300;
  const popH = node.offsetHeight || 220;
  let left = rect.left;
  let top = rect.bottom + 8;
  if (left + popW > window.innerWidth - 12) left = window.innerWidth - popW - 12;
  if (left < 12) left = 12;
  if (top + popH > window.innerHeight - 12) top = Math.max(12, rect.top - popH - 8);
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
}

export function openProfilePopover(person, anchorEl) {
  const pop = el['profile-popover'];
  if (!pop) return;
  closeAllPopovers();
  pop.innerHTML = '';

  const head = document.createElement('div');
  head.style.display = 'flex';
  head.style.alignItems = 'center';
  head.style.gap = '12px';

  const av = document.createElement('span');
  av.className = `avatar avatar-lg ${person.isSelf ? 'avatar-self' : `avatar-tone-${Math.abs(person.toneIndex || 0) % 5}`}`;
  const dot = document.createElement('span');
  dot.className = `presence-dot ${person.connected ? 'is-online' : ''}`;
  av.appendChild(dot);
  renderAvatarContents(av, person.name, person.isSelf ? state.selfAvatar : person.avatar, { preserveDot: true });

  const meta = document.createElement('div');
  meta.style.minWidth = '0';
  const nameEl = document.createElement('div');
  nameEl.style.fontSize = '15px';
  nameEl.style.fontWeight = '700';
  nameEl.textContent = person.name;
  const userEl = document.createElement('div');
  userEl.className = 'meta-line';
  userEl.textContent = `@${person.username || sanitizeUsername(person.name) || 'peer'}`;
  meta.appendChild(nameEl);
  meta.appendChild(userEl);
  head.appendChild(av);
  head.appendChild(meta);
  pop.appendChild(head);

  if (person.isSelf) {
    const form = document.createElement('div');
    form.style.display = 'flex';
    form.style.flexDirection = 'column';
    form.style.gap = '8px';

    const nameIn = document.createElement('input');
    nameIn.className = 'text-input';
    nameIn.value = state.selfName;
    nameIn.maxLength = 28;
    nameIn.placeholder = 'Display name';

    const userIn = document.createElement('input');
    userIn.className = 'text-input';
    userIn.value = state.selfUsername;
    userIn.maxLength = 24;
    userIn.placeholder = 'Username';

    const statusIn = document.createElement('input');
    statusIn.className = 'text-input';
    statusIn.value = state.selfCustomStatus;
    statusIn.maxLength = 40;
    statusIn.placeholder = 'Custom status';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn-primary btn-sm btn-full';
    saveBtn.textContent = 'Save Profile';
    saveBtn.addEventListener('click', () => {
      saveProfile({ name: nameIn.value, username: userIn.value, customStatus: statusIn.value });
      pop.hidden = true;
      showToast('Profile updated');
    });

    form.appendChild(nameIn);
    form.appendChild(userIn);
    form.appendChild(statusIn);
    form.appendChild(saveBtn);
    pop.appendChild(form);
  } else {
    const st = document.createElement('div');
    st.className = 'muted-copy';
    st.textContent = person.connected
      ? `Online · ${person.customStatus || 'Connected over WebRTC'}`
      : 'Offline · Reconnects automatically when on same Wi-Fi';
    pop.appendChild(st);

    const devInfo = document.createElement('div');
    devInfo.className = 'meta-line tabular-nums';
    devInfo.textContent = `Device ID: ${person.id} · Local P2P`;
    pop.appendChild(devInfo);

    const actions = document.createElement('div');
    actions.className = 'inline-row';
    const dmBtn = document.createElement('button');
    dmBtn.type = 'button';
    dmBtn.className = 'btn-primary btn-sm';
    dmBtn.style.flex = '1';
    dmBtn.textContent = 'Send DM';
    dmBtn.addEventListener('click', () => {
      pop.hidden = true;
      navigate(`/dm/${encodeURIComponent(person.id)}`);
    });
    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'btn-secondary btn-sm';
    muteBtn.textContent = isConvoMuted(person.id) ? 'Unmute' : 'Mute';
    muteBtn.addEventListener('click', () => {
      toggleMuteConvo(person.id);
      muteBtn.textContent = isConvoMuted(person.id) ? 'Unmute' : 'Mute';
    });
    actions.appendChild(dmBtn);
    actions.appendChild(muteBtn);
    pop.appendChild(actions);
  }

  pop.hidden = false;
  positionFloatingEl(pop, anchorEl);
}

export function openEmojiPicker(anchorEl, onPick) {
  const pop = el['emoji-popover'];
  if (!pop) return;
  closeAllPopovers();
  pop.innerHTML = '';
  const grid = document.createElement('div');
  grid.className = 'emoji-grid';
  EMOJI_CATALOG.forEach((emoji) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'emoji-btn';
    btn.textContent = emoji;
    btn.addEventListener('click', () => {
      onPick(emoji);
      pop.hidden = true;
    });
    grid.appendChild(btn);
  });
  pop.appendChild(grid);
  pop.hidden = false;
  positionFloatingEl(pop, anchorEl);
}

export function openContextMenu(msg, x, y) {
  const menu = el['context-menu'];
  if (!menu || !msg || msg.direction === 'system') return;
  closeAllPopovers();
  state.contextMenuMsg = msg;
  menu.innerHTML = '';

  // Quick reactions row
  if (!msg.deleted) {
    const emojiRow = document.createElement('div');
    emojiRow.className = 'ctx-emoji-row';
    QUICK_REACTIONS.forEach((emoji) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-emoji-btn';
      b.textContent = emoji;
      b.addEventListener('click', () => {
        toggleReaction(msg, emoji);
        menu.hidden = true;
      });
      emojiRow.appendChild(b);
    });
    menu.appendChild(emojiRow);
  }

  const addItem = (label, onClick, isDanger = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `ctx-item ${isDanger ? 'is-danger' : ''}`;
    b.textContent = label;
    b.addEventListener('click', () => {
      menu.hidden = true;
      onClick();
    });
    menu.appendChild(b);
  };

  if (!msg.deleted) {
    addItem('Reply', () => startReply(msg));
    if (msg.kind !== 'file') {
      addItem('Copy text', () => copyText(msg.kind === 'json' ? JSON.stringify(msg.body, null, 2) : String(msg.body), 'Copied'));
    }
    if (msg.direction === 'out' && msg.kind === 'text') {
      addItem('Edit message', () => {
        state.editingUid = msg.uid;
        renderMessages();
      });
    }
    if (msg.direction === 'out') {
      addItem('Delete message', () => deleteOwnMessage(msg), true);
    } else if (msg.fromId) {
      addItem(`DM ${msg.fromName || 'Peer'}`, () => navigate(`/dm/${encodeURIComponent(msg.fromId)}`));
    }
  }

  menu.hidden = false;
  const w = menu.offsetWidth || 200;
  const h = menu.offsetHeight || 200;
  menu.style.left = `${Math.min(Math.max(8, x), window.innerWidth - w - 8)}px`;
  menu.style.top = `${Math.min(Math.max(8, y), window.innerHeight - h - 8)}px`;
}
