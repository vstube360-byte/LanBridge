import { el } from '../core/dom.js';
import { navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { isPeerSlotAlive, isPeerSlotReconnecting } from '../network/signaling.js';
import { openProfilePopover } from './popovers.js';
import { isConvoMuted, isSafeAvatarUrl, renderAvatarContents } from '../utils/format.js';

export function getEffectiveRoster() {
  const map = new Map();
  state.knownPeers.forEach((kp, id) => {
    if (id === state.selfId) return;
    map.set(id, {
      id,
      name: kp.name || 'Peer',
      username: kp.username || '',
      customStatus: kp.customStatus || '',
      avatar: isSafeAvatarUrl(kp.avatar) ? kp.avatar : '',
      toneIndex: typeof kp.toneIndex === 'number' ? kp.toneIndex : 0,
      connected: false,
      connecting: false,
      lastSeen: kp.lastSeen || 0,
    });
  });
  state.peers.forEach((slot, id) => {
    if (id === state.selfId) return;
    const isOnline = isPeerSlotAlive(slot);
    const isConnecting = !isOnline && isPeerSlotReconnecting(slot);
    const existing = map.get(id) || {};
    const slotAvatar = slot.avatar !== undefined ? (isSafeAvatarUrl(slot.avatar) ? slot.avatar : '') : (existing.avatar || '');
    map.set(id, {
      id,
      name: slot.name || existing.name || 'Peer',
      username: slot.username || existing.username || '',
      customStatus: slot.customStatus || existing.customStatus || '',
      avatar: slotAvatar,
      toneIndex: typeof slot.toneIndex === 'number' ? slot.toneIndex : (existing.toneIndex || 0),
      connected: isOnline,
      connecting: isConnecting,
      lastSeen: isOnline ? (slot.lastActivityAt || Date.now()) : (existing.lastSeen || 0),
    });
  });
  return Array.from(map.values());
}

export function renderSidebar() {
  const roster = getEffectiveRoster();
  const onlineCount = roster.filter((p) => p.connected).length;
  const activeTx = state.messages.filter((m) => m.kind === 'file' && !m.complete && !m.failed).length;

  if (el['nav-everyone']) {
    el['nav-everyone'].classList.toggle('is-active', state.route.view === 'chat' && state.route.target === 'all');
  }
  if (el['nav-everyone-sub']) {
    el['nav-everyone-sub'].textContent = state.roomId
      ? `${onlineCount + 1} active · ${state.roomId}`
      : 'Group conversation';
  }
  if (el['unread-everyone']) {
    const c = state.unreadCounts.get('all') || 0;
    el['unread-everyone'].textContent = c > 99 ? '99+' : String(c);
    el['unread-everyone'].hidden = !state.prefs.showBadges || c <= 0 || isConvoMuted('all');
  }

  if (el['nav-devices']) el['nav-devices'].classList.toggle('is-active', state.route.view === 'devices');
  if (el['nav-transfers']) el['nav-transfers'].classList.toggle('is-active', state.route.view === 'transfers');
  if (el['nav-watch']) el['nav-watch'].classList.toggle('is-active', state.route.view === 'watch');
  if (el['nav-settings']) el['nav-settings'].classList.toggle('is-active', state.route.view === 'settings');
  if (el['sidebar-online-count']) el['sidebar-online-count'].textContent = String(onlineCount);
  if (el['sidebar-active-transfers']) {
    el['sidebar-active-transfers'].textContent = String(activeTx);
    el['sidebar-active-transfers'].hidden = activeTx <= 0;
  }

  // DMs list
  if (!el['sidebar-dms-body']) return;
  el['sidebar-dms-body'].innerHTML = '';
  if (roster.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-dm-empty';
    const txt = document.createElement('span');
    txt.textContent = 'No paired users yet.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-secondary btn-xs btn-full';
    btn.textContent = 'Add People';
    btn.addEventListener('click', () => navigate('/people'));
    empty.appendChild(txt);
    empty.appendChild(btn);
    el['sidebar-dms-body'].appendChild(empty);
    return;
  }

  roster
    .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name))
    .forEach((peer) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = state.route.view === 'chat' && state.route.target === peer.id;
      btn.className = `sidebar-item ${isActive ? 'is-active' : ''}`;
      btn.addEventListener('click', () => navigate(`/dm/${encodeURIComponent(peer.id)}`));

      const av = document.createElement('span');
      av.className = `avatar avatar-sm avatar-tone-${Math.abs(peer.toneIndex) % 5}`;
      const dot = document.createElement('span');
      dot.className = `presence-dot ${peer.connected ? 'is-online' : peer.connecting ? 'is-connecting' : ''}`;
      av.appendChild(dot);
      renderAvatarContents(av, peer.name, peer.avatar, { preserveDot: true });

      const info = document.createElement('span');
      info.className = 'sidebar-item-info';
      const title = document.createElement('span');
      title.className = 'sidebar-item-title';
      title.textContent = peer.name;
      const sub = document.createElement('span');
      sub.className = 'sidebar-item-sub';
      sub.textContent = peer.connected
        ? (peer.customStatus || 'Online')
        : peer.connecting
        ? 'Connecting...'
        : 'Offline';
      info.appendChild(title);
      info.appendChild(sub);

      btn.appendChild(av);
      btn.appendChild(info);

      const unread = state.unreadCounts.get(peer.id) || 0;
      if (isConvoMuted(peer.id)) {
        const muted = document.createElement('span');
        muted.className = 'meta-line';
        muted.textContent = 'Muted';
        btn.appendChild(muted);
      } else if (state.prefs.showBadges && unread > 0) {
        const badge = document.createElement('span');
        badge.className = 'unread-badge';
        badge.textContent = unread > 99 ? '99+' : String(unread);
        btn.appendChild(badge);
      }
      el['sidebar-dms-body'].appendChild(btn);
    });
}

export function renderMembersPanel() {
  if (!el['members-list']) return;
  el['members-list'].innerHTML = '';
  const roster = getEffectiveRoster();
  const selfEntry = {
    id: state.selfId,
    name: state.selfName,
    username: state.selfUsername,
    customStatus: state.selfCustomStatus,
    avatar: state.selfAvatar,
    toneIndex: state.selfToneIndex,
    connected: true,
    isSelf: true,
  };

  const online = [selfEntry, ...roster.filter((p) => p.connected)];
  const offline = roster.filter((p) => !p.connected);

  const buildGroup = (label, members, isOffline) => {
    if (members.length === 0) return;
    const g = document.createElement('div');
    g.style.marginBottom = '14px';
    const head = document.createElement('div');
    head.className = 'members-group-title tabular-nums';
    head.textContent = `${label} — ${members.length}`;
    g.appendChild(head);

    members.forEach((m) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `member-row ${isOffline ? 'is-offline' : ''}`;
      btn.addEventListener('click', (e) => openProfilePopover(m, e.currentTarget));

      const av = document.createElement('span');
      av.className = `avatar avatar-sm ${m.isSelf ? 'avatar-self' : `avatar-tone-${Math.abs(m.toneIndex) % 5}`}`;
      const dot = document.createElement('span');
      dot.className = `presence-dot ${m.connected ? 'is-online' : m.connecting ? 'is-connecting' : ''}`;
      av.appendChild(dot);
      renderAvatarContents(av, m.name, m.avatar, { preserveDot: true });

      const info = document.createElement('span');
      info.className = 'member-info';
      const nm = document.createElement('span');
      nm.className = 'member-name';
      nm.textContent = m.isSelf ? `${m.name} (You)` : m.name;
      const st = document.createElement('span');
      st.className = 'member-status';
      st.textContent = m.connected
        ? (m.customStatus || 'Online on Wi-Fi')
        : m.connecting
        ? 'Connecting...'
        : 'Offline';
      info.appendChild(nm);
      info.appendChild(st);
      btn.appendChild(av);
      btn.appendChild(info);
      g.appendChild(btn);
    });
    el['members-list'].appendChild(g);
  };

  buildGroup('Online', online, false);
  buildGroup('Offline', offline, true);
}
