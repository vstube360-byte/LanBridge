import { STORAGE_KEYS } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { applyThemeAndAccent } from '../core/theme.js';
import { renderMessages } from '../features/chat.js';
import { safeSendJson } from '../network/qr.js';
import { showToast } from '../ui/notifications.js';
import { renderMutedListSettings, syncMuteButtonUi } from '../ui/settings.js';
import { renderMembersPanel, renderSidebar } from '../ui/sidebar.js';

export function randomCode(len) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const buf = new Uint8Array(len);
    crypto.getRandomValues(buf);
    for (let i = 0; i < len; i++) out += alphabet[buf[i] % alphabet.length];
    return out;
  }
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

export function generateRoomId() {
  return `RM-${randomCode(4)}-${randomCode(4)}`;
}

export function ensurePersistentPeerIdentity() {
  let savedId = '';
  let savedTone = null;
  try {
    savedId = localStorage.getItem(STORAGE_KEYS.PEER_ID) || '';
    const rawTone = localStorage.getItem(STORAGE_KEYS.TONE_INDEX);
    if (rawTone !== null) savedTone = Number(rawTone);
  } catch (_err) {}
  if (!savedId) {
    savedId = `p-${randomCode(8).toLowerCase()}`;
    try { localStorage.setItem(STORAGE_KEYS.PEER_ID, savedId); } catch (_err) {}
  }
  if (!Number.isFinite(savedTone)) {
    savedTone = Math.floor(Math.random() * 5);
    try { localStorage.setItem(STORAGE_KEYS.TONE_INDEX, String(savedTone)); } catch (_err) {}
  }
  state.selfId = savedId;
  state.selfToneIndex = Math.abs(savedTone) % 5;
}

export function defaultDeviceName() {
  const ua = navigator.userAgent || '';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android';
  if (/Mac/i.test(ua)) return 'Mac';
  if (/Win/i.test(ua)) return 'PC';
  return 'Device';
}

export function sanitizeUsername(raw) {
  return (raw || '')
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_.-]/g, '')
    .slice(0, 24);
}

export function getInitials(name) {
  const parts = (name || 'P').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'P';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function isSafeAvatarUrl(val) {
  return typeof val === 'string' && /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(val) && val.length < 100000;
}

export function processAvatarImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type || !file.type.startsWith('image/')) {
      reject(new Error('Please select an image file'));
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const natW = img.naturalWidth || img.width;
      const natH = img.naturalHeight || img.height;
      if (!natW || !natH) {
        reject(new Error('Invalid image dimensions'));
        return;
      }
      const side = Math.min(natW, natH);
      const sx = Math.floor((natW - side) / 2);
      const sy = Math.floor((natH - side) / 2);
      const size = 128;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      if (!isSafeAvatarUrl(dataUrl)) {
        reject(new Error('Image could not be compressed enough'));
        return;
      }
      resolve(dataUrl);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read image file'));
    };
    img.src = url;
  });
}

export function renderAvatarContents(container, name, avatarUrl, options = {}) {
  if (!container) return;
  const initials = getInitials(name);
  const safeUrl = isSafeAvatarUrl(avatarUrl) ? avatarUrl : '';
  const dot = options.preserveDot ? container.querySelector('.presence-dot') : null;
  if (safeUrl) {
    let img = container.querySelector('.avatar-img');
    if (!img) {
      img = document.createElement('img');
      img.className = 'avatar-img';
      img.alt = '';
      container.insertBefore(img, container.firstChild);
    }
    if (img.getAttribute('src') !== safeUrl) img.setAttribute('src', safeUrl);
    const textEl = container.querySelector('.avatar-initials');
    if (textEl) {
      textEl.textContent = initials;
      textEl.hidden = true;
    } else {
      Array.from(container.childNodes).forEach((node) => {
        if (node.nodeType === Node.TEXT_NODE) node.remove();
      });
    }
  } else {
    const existingImg = container.querySelector('.avatar-img');
    if (existingImg) existingImg.remove();
    const textEl = container.querySelector('.avatar-initials');
    if (textEl) {
      textEl.textContent = initials;
      textEl.hidden = false;
    } else {
      const hasOther = Boolean(dot);
      if (hasOther) {
        let span = document.createElement('span');
        span.className = 'avatar-initials';
        span.textContent = initials;
        container.insertBefore(span, dot);
      } else {
        container.textContent = initials;
      }
    }
  }
}

export async function handleAvatarFileSelected(file) {
  if (!file) return;
  try {
    const dataUrl = await processAvatarImageFile(file);
    saveProfile({ avatar: dataUrl });
    showToast('Profile picture updated');
  } catch (err) {
    showToast(err && err.message ? err.message : 'Could not update profile picture');
  }
}

export function initProfile() {
  let name = '';
  let username = '';
  let status = '';
  let avatar = '';
  try {
    name = localStorage.getItem(STORAGE_KEYS.NAME) || '';
    username = localStorage.getItem(STORAGE_KEYS.USERNAME) || '';
    status = localStorage.getItem(STORAGE_KEYS.STATUS_MSG) || '';
    avatar = localStorage.getItem(STORAGE_KEYS.AVATAR) || '';
  } catch (_err) {}
  state.selfName = name.trim() || defaultDeviceName();
  state.selfUsername = sanitizeUsername(username) || sanitizeUsername(state.selfName) || state.selfId.slice(2, 8);
  state.selfCustomStatus = status.trim() || 'Online on Wi-Fi';
  state.selfAvatar = isSafeAvatarUrl(avatar) ? avatar : '';
  syncSelfIdentityUi();
}

export function saveProfile({ name, username, customStatus, avatar }) {
  if (typeof name === 'string') {
    state.selfName = name.trim() || defaultDeviceName();
    try { localStorage.setItem(STORAGE_KEYS.NAME, name); } catch (_err) {}
  }
  if (typeof username === 'string') {
    state.selfUsername = sanitizeUsername(username) || sanitizeUsername(state.selfName) || state.selfId.slice(2, 8);
    try { localStorage.setItem(STORAGE_KEYS.USERNAME, state.selfUsername); } catch (_err) {}
  }
  if (typeof customStatus === 'string') {
    state.selfCustomStatus = customStatus.trim() || 'Online on Wi-Fi';
    try { localStorage.setItem(STORAGE_KEYS.STATUS_MSG, state.selfCustomStatus); } catch (_err) {}
  }
  if (avatar !== undefined) {
    state.selfAvatar = isSafeAvatarUrl(avatar) ? avatar : '';
    try {
      if (state.selfAvatar) localStorage.setItem(STORAGE_KEYS.AVATAR, state.selfAvatar);
      else localStorage.removeItem(STORAGE_KEYS.AVATAR);
    } catch (_err) {}
  }
  syncSelfIdentityUi();
  renderMessages();
  broadcastProfileUpdate();
}

export function broadcastProfileUpdate() {
  const packet = {
    kind: 'profile-update',
    peerId: state.selfId,
    name: state.selfName,
    username: state.selfUsername,
    customStatus: state.selfCustomStatus,
    avatar: state.selfAvatar,
    toneIndex: state.selfToneIndex,
  };
  state.peers.forEach((slot) => {
    if (slot.connected && slot.dc && slot.dc.readyState === 'open') {
      safeSendJson(slot.dc, packet);
    }
  });
}

export function initPreferences() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PREFS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (['dark', 'light', 'system'].includes(parsed.theme)) state.prefs.theme = parsed.theme;
      if (typeof parsed.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.accent)) state.prefs.accent = parsed.accent;
      if (typeof parsed.autoScroll === 'boolean') state.prefs.autoScroll = parsed.autoScroll;
      if (typeof parsed.compactBubbles === 'boolean') state.prefs.compactBubbles = parsed.compactBubbles;
      if (typeof parsed.alwaysOnScreen === 'boolean') state.prefs.alwaysOnScreen = parsed.alwaysOnScreen;
      if (typeof parsed.autoPip === 'boolean') state.prefs.autoPip = parsed.autoPip;
      if (typeof parsed.keepAliveAudio === 'boolean') state.prefs.keepAliveAudio = parsed.keepAliveAudio;
      if (typeof parsed.desktopNotifs === 'boolean') state.prefs.desktopNotifs = parsed.desktopNotifs;
      if (typeof parsed.showBadges === 'boolean') state.prefs.showBadges = parsed.showBadges;
      if (Array.isArray(parsed.mutedConvos)) state.prefs.mutedConvos = parsed.mutedConvos;
    }
  } catch (_err) {}

  if (el['toggle-auto-scroll']) el['toggle-auto-scroll'].checked = state.prefs.autoScroll;
  if (el['toggle-compact-bubbles']) el['toggle-compact-bubbles'].checked = state.prefs.compactBubbles;
  if (el['toggle-aos']) el['toggle-aos'].checked = state.prefs.alwaysOnScreen;
  if (el['toggle-auto-pip']) el['toggle-auto-pip'].checked = state.prefs.autoPip;
  if (el['toggle-keepalive-audio']) el['toggle-keepalive-audio'].checked = state.prefs.keepAliveAudio;
  if (el['toggle-notif-desktop']) el['toggle-notif-desktop'].checked = state.prefs.desktopNotifs;
  if (el['toggle-notif-badges']) el['toggle-notif-badges'].checked = state.prefs.showBadges;

  applyThemeAndAccent();
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (state.prefs.theme === 'system') applyThemeAndAccent();
    });
  }
}

export function savePreferences() {
  try {
    localStorage.setItem(STORAGE_KEYS.PREFS, JSON.stringify(state.prefs));
  } catch (_err) {}
}

export function isConvoMuted(key) {
  return state.prefs.mutedConvos.includes(key);
}

export function toggleMuteConvo(key) {
  if (isConvoMuted(key)) {
    state.prefs.mutedConvos = state.prefs.mutedConvos.filter((k) => k !== key);
    showToast('Conversation unmuted');
  } else {
    state.prefs.mutedConvos.push(key);
    showToast('Conversation muted');
  }
  savePreferences();
  syncMuteButtonUi();
  renderSidebar();
  renderMutedListSettings();
}

export function syncSelfIdentityUi() {
  renderAvatarContents(el['dock-self-avatar'], state.selfName, state.selfAvatar, { preserveDot: true });
  if (el['dock-self-name']) el['dock-self-name'].textContent = state.selfName;
  if (el['dock-self-status']) el['dock-self-status'].textContent = state.selfCustomStatus || 'Online on Wi-Fi';
  renderAvatarContents(el['settings-avatar-preview'], state.selfName, state.selfAvatar);
  if (el['btn-settings-remove-avatar']) el['btn-settings-remove-avatar'].hidden = !state.selfAvatar;
  if (el['settings-display-name'] && document.activeElement !== el['settings-display-name']) {
    el['settings-display-name'].value = state.selfName;
  }
  if (el['settings-username'] && document.activeElement !== el['settings-username']) {
    el['settings-username'].value = state.selfUsername;
  }
  if (el['settings-custom-status'] && document.activeElement !== el['settings-custom-status']) {
    el['settings-custom-status'].value = state.selfCustomStatus;
  }
  if (el['settings-peer-id']) el['settings-peer-id'].textContent = state.selfId;
  if (el['settings-role-summary']) el['settings-role-summary'].textContent = 'Direct WebRTC P2P';
  if (el['sidebar-room-name']) el['sidebar-room-name'].textContent = 'Direct P2P';
  renderMembersPanel();
}

export function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatTimeFull(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${i === 0 ? val : val.toFixed(1)} ${units[i]}`;
}

export function formatSpeed(bps) {
  if (!bps || bps <= 0) return '';
  return `${formatBytes(bps)}/s`;
}

export function getFileBadge(name, mime) {
  const ext = (name || '').split('.').pop();
  if (ext && ext !== name && ext.length <= 4) return ext.toUpperCase();
  if (mime && mime.startsWith('image/')) return 'IMG';
  if (mime && mime.startsWith('video/')) return 'VID';
  if (mime && mime.startsWith('audio/')) return 'AUD';
  if (mime === 'application/pdf') return 'PDF';
  return 'FILE';
}

export function createFileIconEl(name, mime) {
  const wrap = document.createElement('span');
  wrap.className = 'file-type-icon';
  wrap.setAttribute('aria-hidden', 'true');
  const ext = ((name || '').split('.').pop() || '').toLowerCase();
  let pathMarkup = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>';
  if (mime && mime.startsWith('image/')) {
    pathMarkup = '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>';
  } else if (mime && mime.startsWith('video/')) {
    pathMarkup = '<rect x="2" y="5" width="15" height="14" rx="2"/><path d="M22 7l-5 5 5 5V7z"/>';
  } else if (mime && mime.startsWith('audio/')) {
    pathMarkup = '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>';
  } else if (['json', 'js', 'ts', 'html', 'css', 'py'].includes(ext)) {
    pathMarkup = '<path d="M16 18l6-6-6-6"/><path d="M8 6l-6 6 6 6"/>';
  } else if (['zip', 'tar', 'gz', 'rar', '7z'].includes(ext)) {
    pathMarkup = '<path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/>';
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = pathMarkup;
  const extSpan = document.createElement('span');
  extSpan.className = 'file-type-ext';
  extSpan.textContent = getFileBadge(name, mime).slice(0, 4);
  wrap.appendChild(svg);
  wrap.appendChild(extSpan);
  return wrap;
}

// Safe inline markdown rendering (zero innerHTML with untrusted data)

export function renderInlineFormatted(parent, text) {
  const tokens = String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g);
  tokens.forEach((tok) => {
    if (!tok) return;
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      const c = document.createElement('code');
      c.textContent = tok.slice(1, -1);
      parent.appendChild(c);
    } else if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      const s = document.createElement('strong');
      s.textContent = tok.slice(2, -2);
      parent.appendChild(s);
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length >= 3) {
      const em = document.createElement('em');
      em.textContent = tok.slice(1, -1);
      parent.appendChild(em);
    } else {
      parent.appendChild(document.createTextNode(tok));
    }
  });
}

export function buildMessageContentEl(rawText) {
  const container = document.createElement('div');
  container.className = 'msg-content';
  const text = String(rawText || '');
  const parts = text.split(/(```[\s\S]*?```)/g);
  parts.forEach((part) => {
    if (!part) return;
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3).replace(/^\n/, '');
      const pre = document.createElement('pre');
      pre.className = 'msg-codeblock';
      pre.textContent = inner;
      container.appendChild(pre);
    } else {
      const lines = part.split('\n');
      lines.forEach((line, idx) => {
        if (line.startsWith('> ')) {
          const bq = document.createElement('blockquote');
          renderInlineFormatted(bq, line.slice(2));
          container.appendChild(bq);
        } else {
          renderInlineFormatted(container, line);
          if (idx < lines.length - 1) container.appendChild(document.createElement('br'));
        }
      });
    }
  });
  return container;
}

export function appendHighlightedText(parent, text, query) {
  const str = String(text || '');
  if (!query) {
    parent.appendChild(document.createTextNode(str));
    return;
  }
  const lowerStr = str.toLowerCase();
  const lowerQ = query.toLowerCase();
  let idx = 0;
  while (idx < str.length) {
    const hit = lowerStr.indexOf(lowerQ, idx);
    if (hit === -1) {
      parent.appendChild(document.createTextNode(str.slice(idx)));
      break;
    }
    if (hit > idx) parent.appendChild(document.createTextNode(str.slice(idx, hit)));
    const mark = document.createElement('mark');
    mark.className = 'search-hit';
    mark.textContent = str.slice(hit, hit + query.length);
    parent.appendChild(mark);
    idx = hit + query.length;
  }
}
