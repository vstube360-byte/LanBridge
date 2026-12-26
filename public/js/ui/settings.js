import { PRECACHE_URLS, SETTINGS_CATS } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { syncAlwaysOnScreenUi, syncMiniplayerUi } from '../features/keepalive.js';
import { getOnlinePeerCount, updateHeroHealthIndicator } from '../network/signaling.js';
import { getEffectiveRoster } from './sidebar.js';
import { formatBytes, isConvoMuted, syncSelfIdentityUi, toggleMuteConvo } from '../utils/format.js';

export function setStatus(text, kind = 'neutral') {
  state.statusText = text;
  state.statusKind = kind;
  if (el['sidebar-room-dot']) {
    el['sidebar-room-dot'].className = `room-status-dot ${kind === 'connected' ? 'is-online' : kind === 'working' ? 'is-working' : kind === 'error' ? 'is-error' : ''}`;
  }
  if (el['sidebar-room-status']) {
    const online = getOnlinePeerCount();
    el['sidebar-room-status'].textContent = online > 0
      ? `${online} device${online === 1 ? '' : 's'} connected · Direct P2P`
      : 'Ready · Add a device to transfer files';
  }
  if (el['settings-connection-summary']) el['settings-connection-summary'].textContent = text;
  updateHeroHealthIndicator(false);
  syncMiniplayerUi();
}

export function updateNetworkIndicator() {
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (el['settings-network-status']) {
    el['settings-network-status'].textContent = offline ? 'Offline (Local Wi-Fi)' : 'Online';
  }
  syncSettingsUi();
}

export function syncSettingsUi() {
  syncSelfIdentityUi();
  if (el['settings-sw-status']) {
    if (!('serviceWorker' in navigator)) el['settings-sw-status'].textContent = 'Unavailable';
    else if (state.offlineCachedCount >= PRECACHE_URLS.length) {
      el['settings-sw-status'].textContent = `Ready · ${state.offlineCachedCount}/${PRECACHE_URLS.length} cached`;
    } else if (navigator.serviceWorker.controller) {
      el['settings-sw-status'].textContent = 'Active · Tap Load Offline PWA';
    } else {
      el['settings-sw-status'].textContent = 'Not pre-cached yet';
    }
  }
  if (el['settings-wakelock-status']) {
    if (state.prefs.alwaysOnScreen) {
      el['settings-wakelock-status'].textContent = state.wakeLock ? 'Always On · Screen Awake' : 'Always On · Keep-Alive';
    } else {
      el['settings-wakelock-status'].textContent = state.wakeLock ? 'Screen Awake' : 'Idle';
    }
  }
  syncAlwaysOnScreenUi();
  if (el['settings-msg-count']) {
    el['settings-msg-count'].textContent = String(state.messages.filter((m) => m.direction !== 'system').length);
  }
  if (el['notif-permission-label']) {
    const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
    el['notif-permission-label'].textContent =
      perm === 'granted'
        ? 'Browser notifications allowed'
        : perm === 'denied'
        ? 'Blocked in browser settings'
        : perm === 'unsupported'
        ? 'Not supported in this browser'
        : 'Tap Request Browser Permission to enable';
  }
  if (el['settings-storage-estimate'] && navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then((est) => {
      if (el['settings-storage-estimate']) {
        el['settings-storage-estimate'].textContent = est.usage
          ? `${formatBytes(est.usage)} used`
          : 'Minimal';
      }
    }).catch(() => {});
  }
  renderMutedListSettings();
  syncMiniplayerUi();
}

export function applySettingsCategory(cat) {
  const activeCat = SETTINGS_CATS.has(cat) ? cat : 'general';
  document.querySelectorAll('[data-settings-cat]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-settings-cat') === activeCat);
  });
  document.querySelectorAll('[data-settings-panel]').forEach((panel) => {
    panel.hidden = panel.getAttribute('data-settings-panel') !== activeCat;
  });
}

export function renderMutedListSettings() {
  if (!el['settings-muted-list']) return;
  if (state.prefs.mutedConvos.length === 0) {
    el['settings-muted-list'].textContent = 'No muted conversations.';
    return;
  }
  const wrap = document.createElement('div');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '6px';
  state.prefs.mutedConvos.forEach((key) => {
    const row = document.createElement('div');
    row.className = 'device-row';
    const label = key === 'all' ? '# Everyone' : (getEffectiveRoster().find((p) => p.id === key)?.name || key);
    const info = document.createElement('span');
    info.className = 'device-row-info';
    const name = document.createElement('span');
    name.className = 'device-row-name';
    name.textContent = label;
    info.appendChild(name);
    const unmuteBtn = document.createElement('button');
    unmuteBtn.type = 'button';
    unmuteBtn.className = 'btn-secondary btn-xs';
    unmuteBtn.textContent = 'Unmute';
    unmuteBtn.addEventListener('click', () => toggleMuteConvo(key));
    row.appendChild(info);
    row.appendChild(unmuteBtn);
    wrap.appendChild(row);
  });
  el['settings-muted-list'].innerHTML = '';
  el['settings-muted-list'].appendChild(wrap);
}

export function syncMuteButtonUi() {
  if (!el['btn-mute-convo']) return;
  const muted = isConvoMuted(state.activeTarget);
  el['btn-mute-convo'].classList.toggle('is-active', muted);
  el['btn-mute-convo'].title = muted ? 'Unmute conversation' : 'Mute conversation';
}
