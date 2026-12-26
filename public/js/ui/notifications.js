import { el } from '../core/dom.js';
import { navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { formatTime, isConvoMuted } from '../utils/format.js';

let toastTimer = null;

export function showToast(message) {
  if (!el['toast-banner']) return;
  el['toast-banner'].textContent = message;
  el['toast-banner'].hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el['toast-banner'].hidden = true;
  }, 2600);
}

export function pushNotification({ title, body, route, convoKey }) {
  if (convoKey && isConvoMuted(convoKey)) return;
  state.notifications.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    body,
    route: route || '/',
    ts: Date.now(),
  });
  if (state.notifications.length > 40) state.notifications.length = 40;
  state.hasUnreadNotifs = true;
  if (el['notif-unread-dot']) el['notif-unread-dot'].hidden = false;
  renderNotificationsPanel();

  if (
    state.prefs.desktopNotifs &&
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted' &&
    (document.hidden || state.route.view !== 'chat')
  ) {
    try {
      const n = new Notification(title, { body: String(body || '').slice(0, 120) });
      n.onclick = () => {
        window.focus();
        if (route) navigate(route);
      };
    } catch (_err) {}
  }
}

export function renderNotificationsPanel() {
  if (!el['notif-list']) return;
  el['notif-list'].innerHTML = '';
  if (state.notifications.length === 0) {
    const p = document.createElement('p');
    p.className = 'meta-line';
    p.style.padding = '12px 4px';
    p.textContent = 'No notifications yet.';
    el['notif-list'].appendChild(p);
    return;
  }
  state.notifications.forEach((n) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'notif-item';
    const t = document.createElement('span');
    t.className = 'notif-item-title';
    t.textContent = `${n.title} · ${formatTime(n.ts)}`;
    const b = document.createElement('span');
    b.className = 'notif-item-body';
    b.textContent = n.body;
    btn.appendChild(t);
    btn.appendChild(b);
    btn.addEventListener('click', () => {
      el['notif-popover'].hidden = true;
      if (n.route) navigate(n.route);
    });
    el['notif-list'].appendChild(btn);
  });
}
