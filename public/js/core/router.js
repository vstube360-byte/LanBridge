import { SETTINGS_CATS } from './config.js';
import { el } from './dom.js';
import { state } from './state.js';
import { renderMessages, syncReplyBanner, updateConversationHeader } from '../features/chat.js';
import { renderDevicesView } from '../features/devices.js';
import { renderSearchResults } from '../features/search.js';
import { renderTransfersDashboard } from '../features/transfers.js';
import { renderWatchView } from '../features/watch.js';
import { stopDevicesScanner } from '../network/qr.js';
import { applySettingsCategory, syncSettingsUi } from '../ui/settings.js';
import { renderMembersPanel, renderSidebar } from '../ui/sidebar.js';

export function parseLocation() {
  const pathname = window.location.pathname || '/';
  const params = new URLSearchParams(window.location.search || '');
  if (pathname === '/' || pathname === '/index.html' || pathname === '/transfers' || pathname === '/chat' || pathname.startsWith('/dm/')) {
    return { view: 'transfers', target: 'all', category: 'general', query: '' };
  }
  if (pathname === '/people' || pathname === '/devices') {
    return { view: 'devices', target: 'all', category: 'general', query: '' };
  }
  if (pathname === '/watch' || pathname === '/live') {
    return { view: 'watch', target: 'all', category: 'general', query: '' };
  }
  if (pathname === '/search') {
    return { view: 'search', target: 'all', category: 'general', query: params.get('q') || '' };
  }
  if (pathname === '/settings' || pathname.startsWith('/settings/')) {
    const cat = pathname.slice('/settings/'.length).split('/')[0] || 'general';
    return { view: 'settings', target: 'all', category: SETTINGS_CATS.has(cat) ? cat : 'general', query: '' };
  }
  return { view: 'notfound', target: 'all', category: 'general', query: '' };
}

export function navigate(path, { replace = false, flashUid = null } = {}) {
  if (window.location.pathname + window.location.search !== path) {
    if (replace) history.replaceState({}, '', path);
    else history.pushState({}, '', path);
  }
  closeMobileSidebar();
  closeAllPopovers();
  applyRoute({ flashUid });
}

export function applyRoute({ flashUid = null } = {}) {
  const route = parseLocation();
  state.route = route;

  // Stop devices camera if leaving /devices
  if (route.view !== 'devices' && state.devicesScannerOpen) {
    stopDevicesScanner();
  }

  el['view-chat'].hidden = route.view !== 'chat';
  el['view-devices'].hidden = route.view !== 'devices';
  el['view-transfers'].hidden = route.view !== 'transfers';
  if (el['view-watch']) el['view-watch'].hidden = route.view !== 'watch';
  el['view-search'].hidden = route.view !== 'search';
  el['view-settings'].hidden = route.view !== 'settings';
  el['view-notfound'].hidden = route.view !== 'notfound';

  if (route.view === 'chat') {
    state.activeTarget = route.target || 'all';
    state.unreadCounts.set(state.activeTarget, 0);
    state.replyTo = null;
    syncReplyBanner();
    syncChatLayout();
    updateConversationHeader();
    renderMessages();
    renderMembersPanel();
    if (flashUid) {
      requestAnimationFrame(() => flashMessage(flashUid));
    }
  } else if (route.view === 'devices') {
    renderDevicesView();
  } else if (route.view === 'transfers') {
    renderTransfersDashboard();
  } else if (route.view === 'watch') {
    renderWatchView();
  } else if (route.view === 'search') {
    if (el['page-search-input']) el['page-search-input'].value = route.query || '';
    renderSearchResults(route.query || '', state.pageSearchCat, el['page-search-results'], false);
  } else if (route.view === 'settings') {
    applySettingsCategory(route.category || 'general');
    syncSettingsUi();
  }

  document.querySelectorAll('.ft-bottom-btn[data-ft-tab]').forEach((btn) => {
    const tab = btn.getAttribute('data-ft-tab');
    btn.classList.toggle('is-active', tab === route.view);
  });
  renderSidebar();
}

export function flashMessage(uid) {
  const row = document.querySelector(`[data-msg-uid="${CSS.escape(uid)}"]`);
  if (row) {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('is-flash');
    void row.offsetWidth;
    row.classList.add('is-flash');
  }
}

export function syncChatLayout() {
  const showMembers = state.activeTarget === 'all' && state.membersOpen;
  if (el['chat-layout']) el['chat-layout'].classList.toggle('members-collapsed', !showMembers);
  if (el['btn-toggle-members']) {
    el['btn-toggle-members'].hidden = state.activeTarget !== 'all';
    el['btn-toggle-members'].classList.toggle('is-active', showMembers);
  }
}

export function openMobileSidebar() {
  el['app-sidebar'].classList.add('is-open');
  el['sidebar-backdrop'].hidden = false;
}

export function closeMobileSidebar() {
  el['app-sidebar'].classList.remove('is-open');
  el['sidebar-backdrop'].hidden = true;
}

export function closeAllPopovers() {
  if (el['profile-popover']) el['profile-popover'].hidden = true;
  if (el['emoji-popover']) el['emoji-popover'].hidden = true;
  if (el['notif-popover']) el['notif-popover'].hidden = true;
  if (el['context-menu']) el['context-menu'].hidden = true;
}
