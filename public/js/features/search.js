import { el } from '../core/dom.js';
import { closeAllPopovers, navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { getEffectiveRoster } from '../ui/sidebar.js';
import { appendHighlightedText, formatBytes, formatTime } from '../utils/format.js';

export function collectSearchResults(rawQuery, category) {
  const q = (rawQuery || '').trim().toLowerCase();
  const groups = [];
  const roster = getEffectiveRoster();

  const match = (str) => !q || String(str || '').toLowerCase().includes(q);

  // Devices
  if (category === 'all' || category === 'devices') {
    const items = roster
      .filter((p) => match(p.name) || match(p.id))
      .map((p) => ({
        type: 'Device',
        title: p.name,
        snippet: p.connected ? 'Connected via WebRTC' : 'Paired device · Offline',
        meta: 'Devices',
        action: () => navigate('/people'),
      }));
    if (items.length) groups.push({ label: 'Devices', items });
  }

  // Files & Transfers
  if (category === 'all' || category === 'files') {
    const items = state.messages
      .filter((m) => m.kind === 'file')
      .filter((m) => match(m.name) || match(m.fromName))
      .slice(-25)
      .reverse()
      .map((m) => ({
        type: 'File',
        title: m.name,
        snippet: `${m.direction === 'out' ? 'Sent' : 'Received'} · ${formatBytes(m.size)} · ${m.complete ? 'Completed' : m.failed ? 'Failed' : 'In progress'}`,
        meta: formatTime(m.timestamp),
        action: () => navigate('/'),
      }));
    if (items.length) groups.push({ label: 'Files & Transfers', items });
  }

  return groups;
}

export function renderSearchResults(rawQuery, category, container, isModal) {
  if (!container) return;
  container.innerHTML = '';
  const groups = collectSearchResults(rawQuery, category);
  const flat = [];

  if (groups.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-copy';
    p.style.padding = '18px 8px';
    p.style.textAlign = 'center';
    p.textContent = rawQuery
      ? `No matches found for "${rawQuery}".`
      : 'Type to search saved files or paired devices.';
    container.appendChild(p);
    if (isModal) {
      state.modalSearchFlatResults = [];
      state.modalSearchSelectedIdx = 0;
    }
    return;
  }

  groups.forEach((g) => {
    const sec = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'search-group-title';
    title.textContent = `${g.label} (${g.items.length})`;
    sec.appendChild(title);

    g.items.forEach((item) => {
      const idx = flat.length;
      flat.push(item);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `search-result-row ${isModal && idx === state.modalSearchSelectedIdx ? 'is-selected' : ''}`;
      btn.setAttribute('data-search-idx', String(idx));

      const body = document.createElement('div');
      body.className = 'search-result-body';
      const t = document.createElement('div');
      t.className = 'search-result-title';
      appendHighlightedText(t, item.title, rawQuery);
      const sn = document.createElement('div');
      sn.className = 'search-result-snippet';
      appendHighlightedText(sn, item.snippet, rawQuery);
      body.appendChild(t);
      body.appendChild(sn);

      const meta = document.createElement('span');
      meta.className = 'meta-line tabular-nums';
      meta.textContent = item.meta;

      btn.appendChild(body);
      btn.appendChild(meta);
      btn.addEventListener('click', () => {
        if (isModal) closeSearchModal();
        item.action();
      });
      sec.appendChild(btn);
    });
    container.appendChild(sec);
  });

  if (isModal) {
    state.modalSearchFlatResults = flat;
    if (state.modalSearchSelectedIdx >= flat.length) state.modalSearchSelectedIdx = 0;
  }
}

export function openSearchModal() {
  if (!el['search-modal']) return;
  closeAllPopovers();
  el['search-modal'].hidden = false;
  state.modalSearchSelectedIdx = 0;
  el['modal-search-input'].value = '';
  renderSearchResults('', state.modalSearchCat, el['modal-search-results'], true);
  requestAnimationFrame(() => el['modal-search-input'].focus());
}

export function closeSearchModal() {
  if (el['search-modal']) el['search-modal'].hidden = true;
}
