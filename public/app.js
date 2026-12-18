// @ts-nocheck
/**
 * LanBridge — Multi-User Offline-First Local Wi-Fi Chat & File Transfer
 *
 * Pure vanilla JavaScript (zero external CDNs, zero backend servers).
 * Uses serverless WebRTC (iceServers: []) in a Host-relayed star topology so
 * multiple iOS / desktop devices on the same local Wi-Fi can chat, share JSON,
 * and transfer files after a quick two-way QR handshake per guest.
 *
 * Local vendor libraries loaded before this script:
 *   - pako (zlib deflate/inflate compression)
 *   - qrcode (qrcode-generator for Canvas QR output)
 *   - jsQR (pure-JS decoder for <video> and uploaded QR images)
 */

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants & Connection States
  // ---------------------------------------------------------------------------
  const DATA_CHANNEL_NAME = 'local-sync';
  const PAYLOAD_PREFIX = 'LB1:';
  const NAME_STORAGE_KEY = 'lanbridge_display_name';
  const PREFS_STORAGE_KEY = 'lanbridge_prefs';
  const ICE_GATHER_TIMEOUT_MS = 4500;
  const FILE_CHUNK_SIZE = 16384; // 16 KB chunks stay safely within iOS Safari SCTP limits
  const FILE_BUFFER_HIGH_WATER = 262144; // 256 KB
  const FILE_BUFFER_LOW_WATER = 65536; // 64 KB

  const STATUS = {
    IDLE: 'Ready on local device',
    GATHERING: 'Gathering local network info...',
    WAITING_SCAN: 'Waiting for scan...',
    CONNECTING: 'Connecting over local Wi-Fi...',
    CONNECTED: 'Connected over local Wi-Fi',
    DISCONNECTED: 'Disconnected',
  };

  // ---------------------------------------------------------------------------
  // Application State
  // ---------------------------------------------------------------------------
  const state = {
    role: null, // 'host' | 'join' | null
    screen: 'home', // 'home' | 'join' | 'sync' | 'files' | 'settings'
    selfId: 'self',
    selfName: '',
    statusText: STATUS.IDLE,
    statusKind: 'neutral', // 'neutral' | 'working' | 'connected' | 'error'
    wakeLock: null,

    // Camera scanner
    cameraStream: null,
    scanRafId: null,

    // Host multi-peer management
    peers: new Map(), // peerId -> { id, name, pc, dc, connected, toneIndex, nextOutSeq, incomingFiles }
    pendingInvite: null, // { id, pc, dc, offerCode, toneIndex }
    nextPeerNum: 1,

    // Guest single uplink to Host
    guestPc: null,
    guestDc: null,
    guestIncomingFiles: new Map(), // seq -> { msg, chunks }
    guestNextOutSeq: 1,
    roster: [], // Synced list of room participants [{ id, name, role, connected, toneIndex }]

    // Chat & file workspace state
    activeTarget: 'all', // 'all' | peerId
    streamFilter: 'all', // 'all' | 'files'
    filesFilter: 'all', // 'all' | 'in' | 'out'
    composeMode: 'text', // 'text' | 'json'
    messages: [],
    nextMsgId: 1,
    outgoingFileQueue: [],
    isSendingFile: false,
    blobUrls: [],
    deferredInstallPrompt: null,
    prefs: {
      autoScroll: true,
      compactBubbles: false,
    },
  };

  // ---------------------------------------------------------------------------
  // DOM Cache
  // ---------------------------------------------------------------------------
  const el = {};

  function cacheDom() {
    const ids = [
      'brand-home-link',
      'app-status-dot',
      'app-status-text',
      'app-offline-badge',
      'app-wakelock-label',
      'btn-install-app',
      'btn-open-guide',
      'btn-close-guide',
      'guide-modal',
      'ios-install-modal',
      'btn-close-ios-install',
      'view-home',
      'view-join',
      'view-sync',
      'view-files',
      'view-settings',
      'home-status-dot',
      'home-status-label',
      'home-status-detail',
      'home-active-session-bar',
      'home-active-session-meta',
      'btn-home-return-room',
      'btn-home-add-user',
      'input-display-name',
      'home-avatar-preview',
      'btn-start-host',
      'btn-start-join',
      'btn-join-back',
      'join-stepper-1',
      'join-stepper-2',
      'join-step-scan',
      'join-step-qr',
      'join-scan-video',
      'join-scan-status',
      'btn-join-upload-qr',
      'join-qr-file-input',
      'join-offer-paste',
      'btn-join-apply-paste',
      'join-qr-canvas',
      'join-qr-meta',
      'join-answer-text',
      'btn-copy-answer',
      'btn-join-save-qr',
      'room-idle-gate',
      'workspace-shell',
      'btn-room-host',
      'btn-room-join',
      'roster-backdrop',
      'workspace-sidebar',
      'btn-close-roster',
      'btn-toggle-roster',
      'mobile-roster-count',
      'sidebar-peer-count',
      'host-add-user-wrap',
      'btn-open-add-user',
      'btn-header-add-user',
      'btn-channel-all',
      'roster-list',
      'sidebar-self-avatar',
      'sidebar-self-name',
      'sidebar-self-role',
      'btn-clear-messages',
      'btn-disconnect',
      'chat-target-title',
      'chat-target-sub',
      'btn-filter-all',
      'btn-filter-files',
      'sync-feed-wrap',
      'sync-empty-state',
      'sync-empty-title',
      'sync-empty-copy',
      'sync-messages',
      'drag-overlay',
      'dm-target-banner',
      'dm-banner-text',
      'btn-dm-switch-all',
      'btn-mode-text',
      'btn-mode-json',
      'btn-insert-sample-json',
      'btn-format-json',
      'btn-send-file',
      'sync-file-input',
      'sync-input',
      'sync-input-error',
      'btn-send-payload',
      'btn-files-send',
      'files-stat-total',
      'files-stat-completed',
      'files-stat-bytes',
      'btn-files-filter-all',
      'btn-files-filter-in',
      'btn-files-filter-out',
      'files-empty-state',
      'files-empty-title',
      'files-empty-copy',
      'btn-files-empty-action',
      'files-list',
      'settings-avatar-preview',
      'settings-display-name',
      'settings-role-summary',
      'settings-connection-summary',
      'settings-sw-status',
      'settings-network-status',
      'settings-wakelock-status',
      'settings-session-section',
      'btn-settings-install',
      'btn-settings-guide',
      'toggle-auto-scroll',
      'toggle-compact-bubbles',
      'btn-settings-clear',
      'btn-settings-leave',
      'invite-modal',
      'invite-slot-subtitle',
      'invite-stepper-1',
      'invite-stepper-2',
      'invite-stepper-3',
      'btn-close-invite',
      'invite-step-prep',
      'invite-step-qr',
      'invite-step-scan',
      'host-qr-canvas',
      'host-qr-meta',
      'host-ice-warning',
      'host-offer-text',
      'btn-copy-offer',
      'btn-host-open-scanner',
      'btn-host-close-scanner',
      'btn-host-upload-qr',
      'btn-host-save-qr',
      'host-qr-file-input',
      'btn-host-scan-upload-qr',
      'host-answer-paste',
      'btn-host-apply-paste',
      'host-scan-video',
      'host-scan-status',
      'toast-banner',
    ];
    ids.forEach((id) => {
      el[id] = document.getElementById(id);
    });
  }

  // ---------------------------------------------------------------------------
  // Identity & Formatting Helpers
  // ---------------------------------------------------------------------------
  function defaultDeviceName() {
    const ua = navigator.userAgent || '';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/Macintosh/i.test(ua)) return 'Mac';
    if (/Android/i.test(ua)) return 'Android';
    return 'Device';
  }

  function getInitials(name) {
    const clean = (name || '').trim();
    if (!clean) return 'ME';
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }

  function initDisplayName() {
    let saved = '';
    try {
      saved = localStorage.getItem(NAME_STORAGE_KEY) || '';
    } catch (_err) {
      saved = '';
    }
    state.selfName = saved.trim() || defaultDeviceName();
    el['input-display-name'].value = state.selfName;
    if (el['settings-display-name']) {
      el['settings-display-name'].value = state.selfName;
    }
    syncSelfIdentityUi();
  }

  function initPreferences() {
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.autoScroll === 'boolean') state.prefs.autoScroll = parsed.autoScroll;
        if (typeof parsed.compactBubbles === 'boolean') state.prefs.compactBubbles = parsed.compactBubbles;
      }
    } catch (_err) {
      // Ignore storage errors
    }
    if (el['toggle-auto-scroll']) el['toggle-auto-scroll'].checked = state.prefs.autoScroll;
    if (el['toggle-compact-bubbles']) el['toggle-compact-bubbles'].checked = state.prefs.compactBubbles;
    if (el['sync-messages']) {
      el['sync-messages'].classList.toggle('is-compact', state.prefs.compactBubbles);
    }
  }

  function savePreferences() {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(state.prefs));
    } catch (_err) {
      // Ignore
    }
  }

  function syncSelfIdentityUi() {
    const initials = getInitials(state.selfName);
    el['home-avatar-preview'].textContent = initials;
    el['sidebar-self-avatar'].textContent = initials;
    el['sidebar-self-name'].textContent = state.selfName;
    el['sidebar-self-role'].textContent =
      state.role === 'host' ? 'Host · Room hub' : state.role === 'join' ? 'Guest · Connected' : 'Local device';
    if (el['settings-avatar-preview']) el['settings-avatar-preview'].textContent = initials;
    if (el['settings-role-summary']) {
      el['settings-role-summary'].textContent =
        state.role === 'host'
          ? 'Host (Room Hub)'
          : state.role === 'join'
          ? 'Guest (Connected)'
          : 'Not connected';
    }
    if (el['settings-session-section']) {
      el['settings-session-section'].hidden = state.role === null;
    }
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const val = bytes / Math.pow(1024, i);
    return `${i === 0 ? val : val.toFixed(1)} ${units[i]}`;
  }

  function getFileBadge(name, mime) {
    const ext = (name || '').split('.').pop();
    if (ext && ext !== name && ext.length <= 4) {
      return ext.toUpperCase();
    }
    if (mime && mime.startsWith('image/')) return 'IMG';
    if (mime && mime.startsWith('video/')) return 'VID';
    if (mime && mime.startsWith('audio/')) return 'AUD';
    if (mime === 'application/pdf') return 'PDF';
    return 'FILE';
  }

  function createFileIconEl(name, mime) {
    const wrap = document.createElement('span');
    wrap.className = 'file-type-icon';
    wrap.setAttribute('aria-hidden', 'true');

    const ext = ((name || '').split('.').pop() || '').toLowerCase();
    let pathMarkup =
      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>';

    if (mime && mime.startsWith('image/')) {
      pathMarkup =
        '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>';
    } else if (mime && mime.startsWith('video/')) {
      pathMarkup =
        '<rect x="2" y="5" width="15" height="14" rx="2"/><path d="M22 7l-5 5 5 5V7z"/>';
    } else if (mime && mime.startsWith('audio/')) {
      pathMarkup =
        '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>';
    } else if (ext === 'json' || ext === 'js' || ext === 'ts' || ext === 'html' || ext === 'css') {
      pathMarkup =
        '<path d="M16 18l6-6-6-6"/><path d="M8 6l-6 6 6 6"/>';
    } else if (ext === 'zip' || ext === 'tar' || ext === 'gz' || ext === 'rar') {
      pathMarkup =
        '<path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/>';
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

  // ---------------------------------------------------------------------------
  // UI Navigation, Status & Mobile Roster Drawer
  // ---------------------------------------------------------------------------
  function syncNavButtons(activeScreen) {
    const navTarget = activeScreen === 'join' ? 'sync' : activeScreen;
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      const isMatch = btn.getAttribute('data-nav') === navTarget;
      btn.classList.toggle('is-active', isMatch);
      if (isMatch) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    });
  }

  function syncRoomGateAndBanner() {
    const hasSession = state.role !== null;
    if (el['room-idle-gate'] && el['workspace-shell']) {
      el['room-idle-gate'].hidden = hasSession;
      el['workspace-shell'].hidden = !hasSession;
    }
    if (el['home-active-session-bar']) {
      el['home-active-session-bar'].hidden = !hasSession;
      if (hasSession) {
        const count = getEffectiveRoster().length;
        el['home-active-session-meta'].textContent = `${count} device${count === 1 ? '' : 's'} online · ${
          state.role === 'host' ? 'Hosting room' : 'Joined as guest'
        }`;
        if (el['btn-home-add-user']) {
          el['btn-home-add-user'].hidden = state.role !== 'host';
        }
      }
    }
  }

  function showScreen(screenName) {
    state.screen = screenName;
    el['view-home'].hidden = screenName !== 'home';
    el['view-join'].hidden = screenName !== 'join';
    el['view-sync'].hidden = screenName !== 'sync';
    if (el['view-files']) el['view-files'].hidden = screenName !== 'files';
    if (el['view-settings']) el['view-settings'].hidden = screenName !== 'settings';

    syncNavButtons(screenName);
    syncRoomGateAndBanner();

    if (screenName === 'files') {
      renderFileTransfers();
    } else if (screenName === 'settings') {
      syncSettingsUi();
    }

    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function setStatus(text, kind = 'neutral') {
    state.statusText = text;
    state.statusKind = kind;
    el['app-status-text'].textContent = text;
    el['app-status-dot'].className = `status-indicator status-${kind}`;

    if (el['home-status-dot']) {
      el['home-status-dot'].className = `status-indicator status-${kind}`;
    }
    if (el['home-status-label']) {
      el['home-status-label'].textContent =
        kind === 'connected'
          ? 'Connected'
          : kind === 'working'
          ? 'Connecting'
          : kind === 'error'
          ? 'Attention'
          : 'Standby';
    }
    if (el['home-status-detail']) {
      el['home-status-detail'].textContent =
        kind === 'connected'
          ? text
          : kind === 'working'
          ? text
          : 'Devices discover each other directly on your Wi-Fi subnet via a two-way QR SDP exchange.';
    }
    if (el['settings-connection-summary']) {
      el['settings-connection-summary'].textContent = text;
    }
  }

  let toastTimer = null;
  function showToast(message) {
    el['toast-banner'].textContent = message;
    el['toast-banner'].hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el['toast-banner'].hidden = true;
    }, 2600);
  }

  function updateNetworkIndicator() {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    el['app-offline-badge'].textContent = offline
      ? 'Offline mode · Local Wi-Fi ready'
      : 'Cached · Zero-internet ready';
    if (el['settings-network-status']) {
      el['settings-network-status'].textContent = offline ? 'Offline (Local Wi-Fi)' : 'Online';
    }
  }

  function syncSettingsUi() {
    syncSelfIdentityUi();
    if (el['settings-display-name'] && el['settings-display-name'].value !== state.selfName) {
      el['settings-display-name'].value = state.selfName;
    }
    if (el['settings-connection-summary']) {
      el['settings-connection-summary'].textContent = state.statusText;
    }
    if (el['settings-wakelock-status']) {
      el['settings-wakelock-status'].textContent = el['app-wakelock-label'].textContent;
    }
    if (el['settings-sw-status']) {
      if (!('serviceWorker' in navigator)) {
        el['settings-sw-status'].textContent = 'Unavailable in this browser';
      } else if (navigator.serviceWorker.controller) {
        el['settings-sw-status'].textContent = 'Active · Assets pre-cached';
      } else {
        el['settings-sw-status'].textContent = 'Ready to cache';
      }
    }
    if (el['btn-settings-install'] && el['btn-install-app']) {
      el['btn-settings-install'].hidden = el['btn-install-app'].hidden;
      el['btn-settings-install'].textContent = el['btn-install-app'].textContent || 'Install App';
    }
  }

  function openMobileRoster() {
    el['workspace-sidebar'].classList.add('is-open');
    el['roster-backdrop'].hidden = false;
  }

  function closeMobileRoster() {
    el['workspace-sidebar'].classList.remove('is-open');
    el['roster-backdrop'].hidden = true;
  }

  // ---------------------------------------------------------------------------
  // iOS Safari Screen Wake Lock Safeguard
  // ---------------------------------------------------------------------------
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      el['app-wakelock-label'].textContent = 'Wake Lock unavailable';
      if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Unavailable';
      return;
    }
    try {
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      el['app-wakelock-label'].textContent = 'Screen kept awake';
      if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Active (Screen awake)';
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
        if (state.screen === 'home') {
          el['app-wakelock-label'].textContent = 'Wake Lock idle';
          if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Idle';
        }
      });
    } catch (_err) {
      el['app-wakelock-label'].textContent = 'Keep screen awake manually';
      if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Manual';
    }
  }

  async function releaseWakeLock() {
    if (state.wakeLock) {
      try {
        await state.wakeLock.release();
      } catch (_err) {
        // Ignore
      }
      state.wakeLock = null;
    }
    el['app-wakelock-label'].textContent = 'Wake Lock idle';
    if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Idle';
  }

  async function triggerForegroundRecovery() {
    if (state.role === 'host') {
      state.peers.forEach((slot) => {
        if (!slot.dc || slot.dc.readyState !== 'open') return;
        try {
          slot.dc.send(JSON.stringify({ kind: 'ping', ts: Date.now() }));
        } catch (_err) {
          // Ignore send errors
        }
        if (slot.pc && slot.pc.iceConnectionState === 'disconnected') {
          attemptHostIceRestart(slot);
        }
      });
    } else if (state.role === 'join' && state.guestDc && state.guestDc.readyState === 'open') {
      try {
        state.guestDc.send(JSON.stringify({ kind: 'ping', ts: Date.now() }));
        if (state.guestPc && state.guestPc.iceConnectionState === 'disconnected') {
          state.guestDc.send(JSON.stringify({ kind: 'request-ice-restart' }));
        }
      } catch (_err) {
        // Ignore send errors
      }
    }
  }

  function setupWakeLockVisibilityReacquire() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.role !== null) {
        requestWakeLock();
        triggerForegroundRecovery();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // SDP Minification, Compression (pako) & Base64 Encoding
  // ---------------------------------------------------------------------------
  function minifySDP(rawSdp) {
    const keepPrefixes = [
      'v=',
      'o=',
      's=',
      't=',
      'c=',
      'a=group:',
      'a=msid-semantic:',
      'm=application',
      'a=ice-ufrag:',
      'a=ice-pwd:',
      'a=fingerprint:',
      'a=setup:',
      'a=mid:',
      'a=sctp-port:',
      'a=max-message-size:',
      'a=candidate:',
      'a=end-of-candidates',
    ];

    const lines = rawSdp.replace(/\r\n/g, '\n').split('\n');
    const kept = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!keepPrefixes.some((prefix) => line.startsWith(prefix))) continue;
      if (line.startsWith('a=candidate:') && !line.includes(' typ host')) continue;
      kept.push(line);
    }

    return kept.join('\r\n') + '\r\n';
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToUint8(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function encodeSignalPayload(description) {
    const minified = minifySDP(description.sdp);
    const compactObj = {
      t: description.type === 'offer' ? 'O' : 'A',
      s: minified,
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(compactObj));
    const compressed = window.pako.deflate(jsonBytes, { level: 9 });
    return PAYLOAD_PREFIX + uint8ToBase64(compressed);
  }

  function decodeSignalPayload(rawText) {
    // Strip all whitespace/line-breaks in case copy/paste or QR formatting added spaces
    const cleaned = (rawText || '').replace(/\s+/g, '');
    if (!cleaned.startsWith(PAYLOAD_PREFIX)) {
      const preview = cleaned ? cleaned.slice(0, 24) : '(empty)';
      throw new Error(`Unrecognized QR or code format (read: "${preview}"). Expected LB1:...`);
    }
    const b64 = cleaned.slice(PAYLOAD_PREFIX.length);
    const compressed = base64ToUint8(b64);
    const inflatedBytes = window.pako.inflate(compressed);
    const jsonString = new TextDecoder().decode(inflatedBytes);
    const parsed = JSON.parse(jsonString);
    if (!parsed || (parsed.t !== 'O' && parsed.t !== 'A') || typeof parsed.s !== 'string') {
      throw new Error('Corrupted session payload.');
    }
    return {
      type: parsed.t === 'O' ? 'offer' : 'answer',
      sdp: parsed.s,
    };
  }

  function inspectLocalCandidates(sdp) {
    const lines = sdp.split(/\r?\n/);
    let hostCount = 0;
    let mdnsCount = 0;
    let ipv4Count = 0;

    lines.forEach((line) => {
      if (line.startsWith('a=candidate:')) {
        hostCount++;
        if (line.includes('.local')) {
          mdnsCount++;
        } else if (/\b\d{1,3}(\.\d{1,3}){3}\b/.test(line)) {
          ipv4Count++;
        }
      }
    });

    return { hostCount, mdnsCount, ipv4Count };
  }

  // ---------------------------------------------------------------------------
  // QR Code Rendering, Camera Scanning & Image File Decoding
  // ---------------------------------------------------------------------------
  function renderQrToCanvas(canvas, text) {
    const qr = window.qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();

    const moduleCount = qr.getModuleCount();
    const quietZone = 5;
    const totalModules = moduleCount + quietZone * 2;
    const targetPx = 600;
    const cellSize = Math.max(4, Math.floor(targetPx / totalModules));
    const canvasSize = totalModules * cellSize;

    canvas.width = canvasSize;
    canvas.height = canvasSize;

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasSize, canvasSize);

    ctx.fillStyle = '#000000';
    for (let row = 0; row < moduleCount; row++) {
      for (let col = 0; col < moduleCount; col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect(
            (col + quietZone) * cellSize,
            (row + quietZone) * cellSize,
            cellSize,
            cellSize
          );
        }
      }
    }

    return { moduleCount, byteLength: text.length };
  }

  function extractDecodedQrText(decoded) {
    if (!decoded) return '';
    if (decoded.data && decoded.data.length > 0) {
      return decoded.data;
    }
    if (decoded.binaryData && decoded.binaryData.length > 0) {
      try {
        return new TextDecoder().decode(new Uint8Array(decoded.binaryData));
      } catch (_err) {
        return String.fromCharCode.apply(null, decoded.binaryData);
      }
    }
    return '';
  }

  async function primeCameraPermissionForLocalIPs() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      stream.getTracks().forEach((track) => track.stop());
      return true;
    } catch (_err) {
      return false;
    }
  }

  function stopCameraScanner() {
    if (state.scanRafId !== null) {
      cancelAnimationFrame(state.scanRafId);
      state.scanRafId = null;
    }
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((track) => track.stop());
      state.cameraStream = null;
    }
    if (el['host-scan-video']) el['host-scan-video'].srcObject = null;
    if (el['join-scan-video']) el['join-scan-video'].srcObject = null;
  }

  async function startCameraScanner(videoEl, statusEl, onDecoded) {
    stopCameraScanner();

    videoEl.setAttribute('playsinline', '');
    videoEl.setAttribute('webkit-playsinline', '');
    videoEl.setAttribute('autoplay', '');
    videoEl.setAttribute('muted', '');
    videoEl.playsInline = true;
    videoEl.muted = true;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      statusEl.textContent = 'Camera unavailable. Use Upload QR or Paste Code.';
      return;
    }

    try {
      statusEl.textContent = 'Starting rear camera...';
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      state.cameraStream = stream;
      videoEl.srcObject = stream;
      await videoEl.play();
      statusEl.textContent = 'Point camera at the QR code...';

      const offscreenCanvas = document.createElement('canvas');
      const offscreenCtx = offscreenCanvas.getContext('2d', { willReadFrequently: true });
      let lastScanTs = 0;

      const scanFrame = (timestamp) => {
        if (!state.cameraStream) return;

        if (
          timestamp - lastScanTs >= 80 &&
          videoEl.readyState >= videoEl.HAVE_CURRENT_DATA &&
          videoEl.videoWidth > 0 &&
          videoEl.videoHeight > 0
        ) {
          lastScanTs = timestamp;
          const maxDim = 640;
          const scale = Math.min(1, maxDim / Math.max(videoEl.videoWidth, videoEl.videoHeight));
          const w = Math.floor(videoEl.videoWidth * scale);
          const h = Math.floor(videoEl.videoHeight * scale);

          if (offscreenCanvas.width !== w || offscreenCanvas.height !== h) {
            offscreenCanvas.width = w;
            offscreenCanvas.height = h;
          }

          offscreenCtx.drawImage(videoEl, 0, 0, w, h);
          const imageData = offscreenCtx.getImageData(0, 0, w, h);
          const code = window.jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' });
          const text = extractDecodedQrText(code).trim();

          if (text && text.startsWith(PAYLOAD_PREFIX)) {
            stopCameraScanner();
            onDecoded(text);
            return;
          }
        }

        state.scanRafId = requestAnimationFrame(scanFrame);
      };

      state.scanRafId = requestAnimationFrame(scanFrame);
    } catch (err) {
      statusEl.textContent = `Camera unavailable (${err.name || 'denied'}). Use Upload QR or Paste Code.`;
    }
  }

  function decodeQrFromImageFile(file) {
    return new Promise((resolve, reject) => {
      if (!file) {
        reject(new Error('No image selected.'));
        return;
      }

      const objectUrl = URL.createObjectURL(file);
      const img = new Image();

      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          const natW = img.naturalWidth || img.width;
          const natH = img.naturalHeight || img.height;
          const maxNative = Math.max(natW, natH);
          const candidateDims = [1000, 1600, maxNative].filter(
            (dim, idx, arr) => dim > 0 && arr.indexOf(dim) === idx
          );

          let firstNonPrefixText = '';

          for (let i = 0; i < candidateDims.length; i++) {
            const targetMax = candidateDims[i];
            const scale = Math.min(1, targetMax / maxNative);
            const w = Math.max(1, Math.round(natW * scale));
            const h = Math.max(1, Math.round(natH * scale));

            canvas.width = w;
            canvas.height = h;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);

            const imageData = ctx.getImageData(0, 0, w, h);
            const decoded = window.jsQR(imageData.data, w, h, {
              inversionAttempts: 'attemptBoth',
            });
            const text = extractDecodedQrText(decoded).replace(/\s+/g, '');

            if (text && text.startsWith(PAYLOAD_PREFIX)) {
              URL.revokeObjectURL(objectUrl);
              resolve(text);
              return;
            }
            if (text && !firstNonPrefixText) {
              firstNonPrefixText = text;
            }
          }

          URL.revokeObjectURL(objectUrl);
          if (firstNonPrefixText) {
            reject(
              new Error(
                `QR read "${firstNonPrefixText.slice(0, 24)}", which is not a LanBridge LB1 code.`
              )
            );
          } else {
            reject(new Error('No readable QR code found in the selected image.'));
          }
        } catch (err) {
          URL.revokeObjectURL(objectUrl);
          reject(err);
        }
      };

      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Could not load the selected image file.'));
      };

      img.src = objectUrl;
    });
  }

  function downloadCanvasAsPng(canvas, filename) {
    if (!canvas || !canvas.width) return;
    const link = document.createElement('a');
    link.href = canvas.toDataURL('image/png');
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('QR image saved');
  }

  // ---------------------------------------------------------------------------
  // WebRTC PeerConnection & ICE Helpers
  // ---------------------------------------------------------------------------
  function waitForIceGatheringComplete(pc) {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') {
        resolve();
        return;
      }

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onStateChange);
        pc.removeEventListener('icecandidate', onCandidate);
        resolve();
      };

      const onStateChange = () => {
        if (pc.iceGatheringState === 'complete') done();
      };

      const onCandidate = (evt) => {
        if (evt.candidate === null) done();
      };

      const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
      pc.addEventListener('icegatheringstatechange', onStateChange);
      pc.addEventListener('icecandidate', onCandidate);
    });
  }

  function configureDataChannelBuffers(channel) {
    channel.binaryType = 'arraybuffer';
    try {
      channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER;
    } catch (_err) {
      // Ignore if not supported before open
    }
  }

  function waitForBufferLow(channel) {
    return new Promise((resolve) => {
      if (channel.readyState !== 'open' || channel.bufferedAmount <= FILE_BUFFER_LOW_WATER) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        channel.removeEventListener('bufferedamountlow', onLow);
        resolve();
      };
      const onLow = () => done();
      channel.addEventListener('bufferedamountlow', onLow);
      const poll = setInterval(() => {
        if (channel.readyState !== 'open' || channel.bufferedAmount <= FILE_BUFFER_LOW_WATER) {
          done();
        }
      }, 25);
    });
  }

  // ---------------------------------------------------------------------------
  // Host Multi-User Hub Flow
  // ---------------------------------------------------------------------------
  async function startHostRoom() {
    resetSession({ keepScreen: true });
    state.role = 'host';
    state.selfId = 'host';
    syncSelfIdentityUi();

    el['host-add-user-wrap'].hidden = false;
    el['btn-header-add-user'].hidden = false;

    showScreen('sync');
    updateRosterUi();
    updateConversationHeader();
    renderMessages();

    setStatus(STATUS.GATHERING, 'working');
    await requestWakeLock();
    await openInviteModalForNewGuest();
  }

  function buildHostRosterArray() {
    const list = [
      {
        id: 'host',
        name: state.selfName,
        role: 'Host',
        connected: true,
        toneIndex: -1,
      },
    ];
    state.peers.forEach((peer) => {
      if (peer.connected) {
        list.push({
          id: peer.id,
          name: peer.name,
          role: 'Guest',
          connected: true,
          toneIndex: peer.toneIndex,
        });
      }
    });
    return list;
  }

  function broadcastHostRoster() {
    if (state.role !== 'host') return;
    const roster = buildHostRosterArray();
    state.roster = roster;
    const payload = JSON.stringify({ kind: 'roster', peers: roster });
    state.peers.forEach((peer) => {
      if (peer.connected && peer.dc && peer.dc.readyState === 'open') {
        peer.dc.send(payload);
      }
    });
    updateRosterUi();
    updateConversationHeader();
  }

  function discardPendingInvite() {
    stopCameraScanner();
    if (state.pendingInvite) {
      const slot = state.pendingInvite;
      state.pendingInvite = null;
      if (slot.dc) {
        try {
          slot.dc.close();
        } catch (_err) {
          // Ignore
        }
      }
      if (slot.pc) {
        try {
          slot.pc.close();
        } catch (_err) {
          // Ignore
        }
      }
    }
  }

  function closeInviteModal() {
    discardPendingInvite();
    el['invite-modal'].hidden = true;
    const connectedCount = buildHostRosterArray().length;
    setStatus(connectedCount > 1 ? STATUS.CONNECTED : STATUS.WAITING_SCAN, connectedCount > 1 ? 'connected' : 'working');
  }

  function updateInviteStepper(step) {
    const s1 = el['invite-stepper-1'];
    const s2 = el['invite-stepper-2'];
    const s3 = el['invite-stepper-3'];
    if (!s1 || !s2 || !s3) return;
    [s1, s2, s3].forEach((node) => node.classList.remove('is-active', 'is-done'));
    if (step === 1) {
      s1.classList.add('is-active');
    } else if (step === 2) {
      s1.classList.add('is-done');
      s2.classList.add('is-active');
    } else if (step === 3) {
      s1.classList.add('is-done');
      s2.classList.add('is-done');
      s3.classList.add('is-active');
    }
  }

  function updateJoinStepper(step) {
    const s1 = el['join-stepper-1'];
    const s2 = el['join-stepper-2'];
    if (!s1 || !s2) return;
    [s1, s2].forEach((node) => node.classList.remove('is-active', 'is-done'));
    if (step === 1) {
      s1.classList.add('is-active');
    } else if (step === 2) {
      s1.classList.add('is-done');
      s2.classList.add('is-active');
    }
  }

  async function openInviteModalForNewGuest() {
    if (state.role !== 'host') return;
    discardPendingInvite();

    const guestNum = state.nextPeerNum++;
    const slotId = `peer-${guestNum}`;
    const slot = {
      id: slotId,
      name: `Guest ${guestNum}`,
      toneIndex: (guestNum - 1) % 5,
      pc: null,
      dc: null,
      connected: false,
      nextOutSeq: 1,
      incomingFiles: new Map(),
      offerCode: '',
    };
    state.pendingInvite = slot;

    el['invite-slot-subtitle'].textContent = `Inviting Guest #${guestNum} to join this room`;
    updateInviteStepper(1);
    el['invite-step-prep'].hidden = false;
    el['invite-step-qr'].hidden = true;
    el['invite-step-scan'].hidden = true;
    el['host-ice-warning'].hidden = true;
    el['host-answer-paste'].value = '';
    el['invite-modal'].hidden = false;

    setStatus(STATUS.GATHERING, 'working');

    try {
      const cameraGranted = await primeCameraPermissionForLocalIPs();
      if (state.pendingInvite !== slot) return; // User cancelled modal while waiting

      const pc = new RTCPeerConnection({ iceServers: [] });
      slot.pc = pc;

      const dc = pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true });
      slot.dc = dc;
      wireHostPeerSlot(slot, pc, dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc);
      if (state.pendingInvite !== slot) return;

      const localDesc = pc.localDescription;
      const candStats = inspectLocalCandidates(localDesc.sdp);
      const encodedOffer = encodeSignalPayload(localDesc);
      slot.offerCode = encodedOffer;

      const qrInfo = renderQrToCanvas(el['host-qr-canvas'], encodedOffer);
      el['host-offer-text'].value = encodedOffer;
      el['host-qr-meta'].textContent = `${encodedOffer.length} chars · ${candStats.hostCount} local candidate${candStats.hostCount === 1 ? '' : 's'} · QR v${Math.ceil((qrInfo.moduleCount - 17) / 4)}`;

      if (!cameraGranted || (candStats.ipv4Count === 0 && candStats.mdnsCount > 0)) {
        el['host-ice-warning'].hidden = false;
      }

      el['invite-step-prep'].hidden = true;
      el['invite-step-qr'].hidden = false;
      updateInviteStepper(2);
      setStatus(STATUS.WAITING_SCAN, 'working');
    } catch (err) {
      showToast(`Could not create invite: ${err.message}`);
      closeInviteModal();
    }
  }

  async function attemptHostIceRestart(slot) {
    if (!slot || !slot.pc || !slot.dc || slot.dc.readyState !== 'open') return;
    try {
      const offer = await slot.pc.createOffer({ iceRestart: true });
      await slot.pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(slot.pc);
      if (slot.dc.readyState === 'open' && slot.pc.localDescription) {
        slot.dc.send(
          JSON.stringify({
            kind: 'ice-offer',
            sdp: slot.pc.localDescription.sdp,
          })
        );
      }
    } catch (_err) {
      // Ignore transient ICE restart errors
    }
  }

  function wireHostPeerSlot(slot, pc, dc) {
    configureDataChannelBuffers(dc);

    const handleDisconnect = () => {
      if (!slot.connected) return;
      slot.connected = false;
      state.peers.delete(slot.id);
      if (state.activeTarget === slot.id) {
        state.activeTarget = 'all';
      }
      broadcastHostRoster();
      appendSystemNotice(`${slot.name} left the room.`);
      if (buildHostRosterArray().length <= 1) {
        setStatus(STATUS.WAITING_SCAN, 'working');
      }
    };

    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      if (state.pendingInvite === slot) {
        const msg =
          iceState === 'checking'
            ? 'Checking local Wi-Fi route...'
            : iceState === 'failed'
            ? 'ICE failed — ensure both devices are on the same Wi-Fi without AP isolation and Camera permission is allowed.'
            : `ICE state: ${iceState}`;
        el['host-scan-status'].textContent = msg;
        el['invite-slot-subtitle'].textContent = msg;
      }

      if (iceState === 'connected' || iceState === 'completed') {
        if (slot.connected) {
          setStatus(STATUS.CONNECTED, 'connected');
        }
      } else if (iceState === 'disconnected') {
        // Transient on iOS app-switch; keep slot alive so foreground recovery can resume
        if (slot.connected) {
          setStatus(STATUS.CONNECTING, 'working');
        }
      } else if (iceState === 'failed' || iceState === 'closed') {
        handleDisconnect();
      }
    };

    dc.onopen = () => {
      configureDataChannelBuffers(dc);
      slot.connected = true;
      state.peers.set(slot.id, slot);

      if (state.pendingInvite === slot) {
        state.pendingInvite = null;
        stopCameraScanner();
        el['invite-modal'].hidden = true;
      }

      // Assign ID and share Host identity immediately
      dc.send(
        JSON.stringify({
          kind: 'welcome',
          assignedId: slot.id,
          hostId: 'host',
          hostName: state.selfName,
        })
      );

      setStatus(STATUS.CONNECTED, 'connected');
      broadcastHostRoster();
      showToast(`${slot.name} connected`);
    };

    dc.onmessage = (evt) => {
      if (evt.data instanceof ArrayBuffer || ArrayBuffer.isView(evt.data)) {
        const buffer = evt.data instanceof ArrayBuffer ? evt.data : evt.data.buffer;
        if (buffer.byteLength < 4) return;
        const seq = new DataView(buffer).getUint32(0, false);
        const payload = new Uint8Array(buffer, 4);
        hostHandleIncomingFileChunk(slot, seq, payload);
        return;
      }

      let packet;
      try {
        packet = JSON.parse(evt.data);
      } catch (_err) {
        return;
      }

      if (packet.kind === 'ping') {
        try {
          dc.send(JSON.stringify({ kind: 'pong', ts: packet.ts || Date.now() }));
        } catch (_err) {
          // Ignore
        }
        return;
      }

      if (packet.kind === 'pong') {
        if (slot.connected) setStatus(STATUS.CONNECTED, 'connected');
        return;
      }

      if (packet.kind === 'request-ice-restart') {
        attemptHostIceRestart(slot);
        return;
      }

      if (packet.kind === 'ice-answer' && packet.sdp) {
        slot.pc
          .setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: packet.sdp }))
          .catch(() => {});
        return;
      }

      if (packet.kind === 'hello') {
        const cleanName = (packet.fromName || '').trim();
        if (cleanName) slot.name = cleanName;
        broadcastHostRoster();
        appendSystemNotice(`${slot.name} joined the room.`);
        return;
      }

      if (packet.kind === 'file-start') {
        hostHandleIncomingFileStart(slot, packet);
        return;
      }

      if (packet.kind === 'file-end') {
        hostHandleIncomingFileEnd(slot, packet);
        return;
      }

      if (packet.kind === 'text' || packet.kind === 'json') {
        const msg = {
          direction: 'in',
          kind: packet.kind,
          fromId: slot.id,
          fromName: slot.name,
          toneIndex: slot.toneIndex,
          targetId: packet.targetId || 'all',
          body: packet.body,
          timestamp: packet.ts || Date.now(),
          bytes: evt.data.length,
        };

        // Display locally on Host if addressed to Everyone or Host
        if (msg.targetId === 'all' || msg.targetId === 'host') {
          addMessage(msg);
        }

        // Relay to intended remote guest(s)
        const relayPayload = JSON.stringify({
          kind: msg.kind,
          fromId: slot.id,
          fromName: slot.name,
          toneIndex: slot.toneIndex,
          targetId: msg.targetId,
          body: msg.body,
          ts: msg.timestamp,
        });

        state.peers.forEach((other) => {
          if (!other.connected || !other.dc || other.dc.readyState !== 'open') return;
          if (other.id === slot.id) return;
          if (msg.targetId === 'all' || msg.targetId === other.id) {
            other.dc.send(relayPayload);
          }
        });
      }
    };

    dc.onclose = handleDisconnect;
  }

  function hostHandleIncomingFileStart(fromSlot, packet) {
    const targetId = packet.targetId || 'all';
    const ts = packet.ts || Date.now();
    const shouldHostKeep = targetId === 'all' || targetId === 'host';

    let localMsg = null;
    if (shouldHostKeep) {
      localMsg = addMessage({
        direction: 'in',
        kind: 'file',
        fromId: fromSlot.id,
        fromName: fromSlot.name,
        toneIndex: fromSlot.toneIndex,
        targetId,
        name: packet.name || 'received-file',
        mime: packet.mime || 'application/octet-stream',
        size: Number(packet.size) || 0,
        transferred: 0,
        complete: false,
        blobUrl: null,
        timestamp: ts,
        bytes: Number(packet.size) || 0,
      });
    }

    const relays = [];
    state.peers.forEach((other) => {
      if (!other.connected || !other.dc || other.dc.readyState !== 'open') return;
      if (other.id === fromSlot.id) return;
      if (targetId === 'all' || targetId === other.id) {
        const relaySeq = other.nextOutSeq++;
        other.dc.send(
          JSON.stringify({
            kind: 'file-start',
            seq: relaySeq,
            fromId: fromSlot.id,
            fromName: fromSlot.name,
            toneIndex: fromSlot.toneIndex,
            targetId,
            name: packet.name || 'received-file',
            mime: packet.mime || 'application/octet-stream',
            size: Number(packet.size) || 0,
            ts,
          })
        );
        relays.push({ peer: other, relaySeq });
      }
    });

    fromSlot.incomingFiles.set(packet.seq, {
      localMsg,
      chunks: [],
      relays,
    });
  }

  function hostHandleIncomingFileChunk(fromSlot, seq, payload) {
    const rec = fromSlot.incomingFiles.get(seq);
    if (!rec) return;

    if (rec.localMsg) {
      rec.chunks.push(payload.slice());
      rec.localMsg.transferred += payload.byteLength;
      updateFileProgressInDom(rec.localMsg);
    }

    if (rec.relays.length > 0) {
      rec.relays.forEach((target) => {
        if (target.peer.dc && target.peer.dc.readyState === 'open') {
          const outBuf = new ArrayBuffer(4 + payload.byteLength);
          new DataView(outBuf).setUint32(0, target.relaySeq, false);
          new Uint8Array(outBuf, 4).set(payload);
          target.peer.dc.send(outBuf);
        }
      });
    }
  }

  function hostHandleIncomingFileEnd(fromSlot, packet) {
    const rec = fromSlot.incomingFiles.get(packet.seq);
    if (!rec) return;

    if (rec.localMsg) {
      const blob = new Blob(rec.chunks, {
        type: rec.localMsg.mime || 'application/octet-stream',
      });
      const url = URL.createObjectURL(blob);
      state.blobUrls.push(url);
      rec.localMsg.blobUrl = url;
      rec.localMsg.transferred = rec.localMsg.size || rec.localMsg.transferred;
      rec.localMsg.complete = true;
      rec.chunks = [];
      showToast(`Received ${rec.localMsg.name} from ${fromSlot.name}`);
    }

    rec.relays.forEach((target) => {
      if (target.peer.dc && target.peer.dc.readyState === 'open') {
        target.peer.dc.send(
          JSON.stringify({
            kind: 'file-end',
            seq: target.relaySeq,
            ts: packet.ts || Date.now(),
          })
        );
      }
    });

    fromSlot.incomingFiles.delete(packet.seq);
    if (rec.localMsg) renderMessages();
  }

  function openHostAnswerScanner() {
    el['invite-step-qr'].hidden = true;
    el['invite-step-scan'].hidden = false;
    updateInviteStepper(3);
    startCameraScanner(el['host-scan-video'], el['host-scan-status'], applyHostAnswerCode);
  }

  function closeHostAnswerScanner() {
    stopCameraScanner();
    el['invite-step-scan'].hidden = true;
    el['invite-step-qr'].hidden = false;
    updateInviteStepper(2);
  }

  async function applyHostAnswerCode(rawCode) {
    const slot = state.pendingInvite;
    if (!slot || !slot.pc) return;

    try {
      setStatus(STATUS.CONNECTING, 'working');
      const answerDesc = decodeSignalPayload(rawCode);
      if (answerDesc.type !== 'answer') {
        throw new Error('Expected an Answer QR from the guest, but scanned an Offer.');
      }

      const remoteStats = inspectLocalCandidates(answerDesc.sdp);
      await slot.pc.setRemoteDescription(new RTCSessionDescription(answerDesc));

      const statusMsg = `Handshake applied (${remoteStats.ipv4Count} IPv4 / ${remoteStats.mdnsCount} mDNS). Checking local route...`;
      el['host-scan-status'].textContent = statusMsg;
      el['invite-slot-subtitle'].textContent = statusMsg;

      setTimeout(() => {
        if (state.pendingInvite === slot && !slot.connected) {
          const hint =
            remoteStats.ipv4Count === 0
              ? 'Still connecting (no IPv4 in Guest Answer — enable Camera permission on Guest or verify same Wi-Fi).'
              : 'Still connecting — verify both devices are on the same Wi-Fi network without client/AP isolation.';
          el['host-scan-status'].textContent = hint;
          el['invite-slot-subtitle'].textContent = hint;
          showToast('Connection taking longer than usual — check Wi-Fi / permissions');
        }
      }, 9000);
    } catch (err) {
      setStatus(STATUS.WAITING_SCAN, 'error');
      showToast(err.message);
      el['host-scan-status'].textContent = err.message;
      el['invite-slot-subtitle'].textContent = err.message;
    }
  }

  // ---------------------------------------------------------------------------
  // Guest Join Flow
  // ---------------------------------------------------------------------------
  async function startJoinFlow() {
    resetSession({ keepScreen: true });
    state.role = 'join';
    syncSelfIdentityUi();
    showScreen('join');

    el['join-step-scan'].hidden = false;
    el['join-step-qr'].hidden = true;
    el['join-offer-paste'].value = '';
    updateJoinStepper(1);

    setStatus(STATUS.WAITING_SCAN, 'working');
    await requestWakeLock();

    startCameraScanner(el['join-scan-video'], el['join-scan-status'], handleJoinOfferCode);
  }

  async function handleJoinOfferCode(rawCode) {
    try {
      setStatus(STATUS.GATHERING, 'working');
      const offerDesc = decodeSignalPayload(rawCode);
      if (offerDesc.type !== 'offer') {
        throw new Error('Expected an Offer QR from the Host, but scanned an Answer.');
      }

      // Prime camera permission if user uploaded/pasted without opening camera so iOS exposes IPv4 LAN candidates
      if (!state.cameraStream) {
        await primeCameraPermissionForLocalIPs();
      }

      const pc = new RTCPeerConnection({ iceServers: [] });
      state.guestPc = pc;

      pc.oniceconnectionstatechange = () => {
        const s = pc.iceConnectionState;
        if (state.screen === 'join') {
          if (s === 'checking') {
            el['join-qr-meta'].textContent = 'Host scanned Answer · Checking local Wi-Fi route...';
            setStatus(STATUS.CONNECTING, 'working');
          } else if (s === 'failed') {
            el['join-qr-meta'].textContent =
              'ICE failed — check that both devices are on the same Wi-Fi without AP isolation.';
            setStatus(STATUS.DISCONNECTED, 'error');
          }
        }
        if (state.screen === 'sync') {
          if (s === 'connected' || s === 'completed') {
            setStatus(STATUS.CONNECTED, 'connected');
          } else if (s === 'disconnected') {
            setStatus(STATUS.CONNECTING, 'working');
          } else if (s === 'failed' || s === 'closed') {
            setStatus(STATUS.DISCONNECTED, 'error');
            appendSystemNotice('Host disconnected from the room.');
          }
        }
      };

      pc.ondatachannel = (event) => {
        if (event.channel) {
          wireGuestDataChannel(event.channel);
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(offerDesc));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(pc);

      const localDesc = pc.localDescription;
      const candStats = inspectLocalCandidates(localDesc.sdp);
      const encodedAnswer = encodeSignalPayload(localDesc);

      const qrInfo = renderQrToCanvas(el['join-qr-canvas'], encodedAnswer);
      el['join-answer-text'].value = encodedAnswer;
      el['join-qr-meta'].textContent = `${encodedAnswer.length} chars · ${candStats.ipv4Count} IPv4 / ${candStats.mdnsCount} mDNS · QR v${Math.ceil((qrInfo.moduleCount - 17) / 4)}`;

      el['join-step-scan'].hidden = true;
      el['join-step-qr'].hidden = false;
      updateJoinStepper(2);
      setStatus(STATUS.WAITING_SCAN, 'working');
    } catch (err) {
      setStatus(STATUS.WAITING_SCAN, 'error');
      showToast(err.message);
      el['join-scan-status'].textContent = err.message;
    }
  }

  function wireGuestDataChannel(channel) {
    state.guestDc = channel;
    configureDataChannelBuffers(channel);

    channel.onopen = () => {
      configureDataChannelBuffers(channel);
      stopCameraScanner();
      el['host-add-user-wrap'].hidden = true;
      el['btn-header-add-user'].hidden = true;
      setStatus(STATUS.CONNECTED, 'connected');
      showScreen('sync');
      updateRosterUi();
      updateConversationHeader();
      renderMessages();
      showToast('Joined local Wi-Fi room');
    };

    channel.onmessage = (evt) => {
      if (evt.data instanceof ArrayBuffer || ArrayBuffer.isView(evt.data)) {
        const buffer = evt.data instanceof ArrayBuffer ? evt.data : evt.data.buffer;
        if (buffer.byteLength < 4) return;
        const seq = new DataView(buffer).getUint32(0, false);
        const payload = new Uint8Array(buffer, 4);
        guestHandleIncomingFileChunk(seq, payload);
        return;
      }

      let packet;
      try {
        packet = JSON.parse(evt.data);
      } catch (_err) {
        return;
      }

      if (packet.kind === 'ping') {
        try {
          channel.send(JSON.stringify({ kind: 'pong', ts: packet.ts || Date.now() }));
        } catch (_err) {
          // Ignore
        }
        return;
      }

      if (packet.kind === 'pong') {
        setStatus(STATUS.CONNECTED, 'connected');
        return;
      }

      if (packet.kind === 'ice-offer' && packet.sdp && state.guestPc) {
        (async () => {
          try {
            await state.guestPc.setRemoteDescription(
              new RTCSessionDescription({ type: 'offer', sdp: packet.sdp })
            );
            const answer = await state.guestPc.createAnswer();
            await state.guestPc.setLocalDescription(answer);
            await waitForIceGatheringComplete(state.guestPc);
            channel.send(
              JSON.stringify({
                kind: 'ice-answer',
                sdp: state.guestPc.localDescription.sdp,
              })
            );
          } catch (_err) {
            // Ignore transient renegotiation errors
          }
        })();
        return;
      }

      if (packet.kind === 'welcome') {
        state.selfId = packet.assignedId;
        syncSelfIdentityUi();
        channel.send(
          JSON.stringify({
            kind: 'hello',
            fromId: state.selfId,
            fromName: state.selfName,
          })
        );
        return;
      }

      if (packet.kind === 'roster') {
        state.roster = Array.isArray(packet.peers) ? packet.peers : [];
        if (
          state.activeTarget !== 'all' &&
          !state.roster.some((p) => p.id === state.activeTarget)
        ) {
          state.activeTarget = 'all';
        }
        updateRosterUi();
        updateConversationHeader();
        return;
      }

      if (packet.kind === 'file-start') {
        guestHandleIncomingFileStart(packet);
        return;
      }

      if (packet.kind === 'file-end') {
        guestHandleIncomingFileEnd(packet);
        return;
      }

      if (packet.kind === 'text' || packet.kind === 'json') {
        addMessage({
          direction: 'in',
          kind: packet.kind,
          fromId: packet.fromId || 'host',
          fromName: packet.fromName || 'Peer',
          toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : 0,
          targetId: packet.targetId || 'all',
          body: packet.body,
          timestamp: packet.ts || Date.now(),
          bytes: evt.data.length,
        });
      }
    };

    channel.onclose = () => {
      if (state.screen === 'sync') {
        setStatus(STATUS.DISCONNECTED, 'error');
        appendSystemNotice('Disconnected from Host.');
      }
    };
  }

  function guestHandleIncomingFileStart(packet) {
    const msg = addMessage({
      direction: 'in',
      kind: 'file',
      fromId: packet.fromId || 'host',
      fromName: packet.fromName || 'Peer',
      toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : 0,
      targetId: packet.targetId || 'all',
      name: packet.name || 'received-file',
      mime: packet.mime || 'application/octet-stream',
      size: Number(packet.size) || 0,
      transferred: 0,
      complete: false,
      blobUrl: null,
      timestamp: packet.ts || Date.now(),
      bytes: Number(packet.size) || 0,
    });

    state.guestIncomingFiles.set(packet.seq, { msg, chunks: [] });
  }

  function guestHandleIncomingFileChunk(seq, payload) {
    const rec = state.guestIncomingFiles.get(seq);
    if (!rec) return;
    rec.chunks.push(payload.slice());
    rec.msg.transferred += payload.byteLength;
    updateFileProgressInDom(rec.msg);
  }

  function guestHandleIncomingFileEnd(packet) {
    const rec = state.guestIncomingFiles.get(packet.seq);
    if (!rec) return;
    const blob = new Blob(rec.chunks, {
      type: rec.msg.mime || 'application/octet-stream',
    });
    const url = URL.createObjectURL(blob);
    state.blobUrls.push(url);
    rec.msg.blobUrl = url;
    rec.msg.transferred = rec.msg.size || rec.msg.transferred;
    rec.msg.complete = true;
    rec.chunks = [];
    state.guestIncomingFiles.delete(packet.seq);
    renderMessages();
    showToast(`Received ${rec.msg.name} from ${rec.msg.fromName}`);
  }

  // ---------------------------------------------------------------------------
  // Roster & Conversation Filtering UI
  // ---------------------------------------------------------------------------
  function getEffectiveRoster() {
    if (state.role === 'host') return buildHostRosterArray();
    return state.roster.length > 0
      ? state.roster
      : [{ id: state.selfId, name: state.selfName, role: 'Guest', connected: true, toneIndex: 0 }];
  }

  function updateRosterUi() {
    const roster = getEffectiveRoster();
    const totalCount = roster.length;
    el['sidebar-peer-count'].textContent = `${totalCount} device${totalCount === 1 ? '' : 's'} online`;
    el['mobile-roster-count'].textContent = String(totalCount);
    syncRoomGateAndBanner();

    el['btn-channel-all'].classList.toggle('is-selected', state.activeTarget === 'all');

    const listEl = el['roster-list'];
    listEl.innerHTML = '';

    const others = roster.filter((p) => p.id !== state.selfId);
    if (others.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'meta-line';
      empty.style.padding = '6px';
      empty.textContent =
        state.role === 'host'
          ? 'No guests yet. Tap "+ Add User via QR" above.'
          : 'Waiting for roster...';
      listEl.appendChild(empty);
      return;
    }

    others.forEach((peer) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `roster-row ${state.activeTarget === peer.id ? 'is-selected' : ''}`;
      btn.addEventListener('click', () => {
        state.activeTarget = peer.id;
        updateRosterUi();
        updateConversationHeader();
        renderMessages();
        closeMobileRoster();
      });

      const avatarWrap = document.createElement('span');
      avatarWrap.className = 'roster-avatar-wrap';

      const avatar = document.createElement('span');
      const toneClass = peer.toneIndex >= 0 ? `avatar-tone-${peer.toneIndex % 5}` : 'avatar-room';
      avatar.className = `avatar-circle ${toneClass}`;
      avatar.textContent = getInitials(peer.name);

      const onlineDot = document.createElement('span');
      onlineDot.className = 'roster-online-dot';
      onlineDot.setAttribute('aria-hidden', 'true');

      avatarWrap.appendChild(avatar);
      if (peer.connected) {
        avatarWrap.appendChild(onlineDot);
      }

      const info = document.createElement('span');
      info.className = 'roster-info';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'roster-name';
      nameSpan.textContent = peer.name;
      const subSpan = document.createElement('span');
      subSpan.className = 'roster-sub';
      subSpan.textContent = `${peer.role} · Direct message`;

      info.appendChild(nameSpan);
      info.appendChild(subSpan);
      btn.appendChild(avatarWrap);
      btn.appendChild(info);
      listEl.appendChild(btn);
    });
  }

  function updateConversationHeader() {
    const roster = getEffectiveRoster();
    if (state.activeTarget === 'all') {
      el['chat-target-title'].textContent = '# Everyone';
      el['chat-target-sub'].textContent = `${roster.length} connected · Local Wi-Fi room`;
      el['dm-target-banner'].hidden = true;
      el['sync-input'].placeholder =
        state.composeMode === 'json'
          ? '{"event": "sync", "items": [1, 2, 3]}'
          : 'Message #Everyone...';
      return;
    }

    const peer = roster.find((p) => p.id === state.activeTarget);
    const peerName = peer ? peer.name : 'Participant';
    el['chat-target-title'].textContent = `@ ${peerName}`;
    el['chat-target-sub'].textContent = 'Direct private channel · Local Wi-Fi';
    el['dm-banner-text'].textContent = `Sending privately to ${peerName}`;
    el['dm-target-banner'].hidden = false;
    el['sync-input'].placeholder =
      state.composeMode === 'json'
        ? '{"event": "dm", "ok": true}'
        : `Message ${peerName} privately...`;
  }

  // ---------------------------------------------------------------------------
  // Messaging, JSON & File Sending
  // ---------------------------------------------------------------------------
  function addMessage(msg) {
    if (!msg.id) msg.id = state.nextMsgId++;
    state.messages.push(msg);
    renderMessages();
    return msg;
  }

  function appendSystemNotice(text) {
    addMessage({
      direction: 'system',
      kind: 'system',
      targetId: 'all',
      body: text,
      timestamp: Date.now(),
      bytes: 0,
    });
  }

  function updateFileProgressInDom(msg) {
    const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
    const statusText = msg.complete
      ? `${formatBytes(msg.size)} · Ready`
      : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;

    document.querySelectorAll(`[data-file-bar="${msg.id}"]`).forEach((bar) => {
      bar.style.width = `${pct}%`;
    });
    document.querySelectorAll(`[data-file-status="${msg.id}"]`).forEach((label) => {
      label.textContent = statusText;
    });
    document.querySelectorAll(`[data-file-state="${msg.id}"]`).forEach((badge) => {
      badge.textContent = msg.complete
        ? 'Completed'
        : msg.direction === 'out'
        ? `Uploading ${pct}%`
        : `Receiving ${pct}%`;
    });
  }

  function renderFileTransfers() {
    if (!el['files-list']) return;
    const allFiles = state.messages.filter((m) => m.kind === 'file');
    const completedFiles = allFiles.filter((m) => m.complete);
    const totalBytes = allFiles.reduce((acc, m) => acc + (Number(m.size) || 0), 0);

    el['files-stat-total'].textContent = String(allFiles.length);
    el['files-stat-completed'].textContent = String(completedFiles.length);
    el['files-stat-bytes'].textContent = formatBytes(totalBytes);

    const filtered = allFiles.filter((m) => {
      if (state.filesFilter === 'in') return m.direction === 'in';
      if (state.filesFilter === 'out') return m.direction === 'out';
      return true;
    });

    const listEl = el['files-list'];
    listEl.innerHTML = '';

    if (filtered.length === 0) {
      listEl.hidden = true;
      el['files-empty-state'].hidden = false;
      const connected = hasAnyOpenConnection();
      el['files-empty-title'].textContent =
        allFiles.length > 0 ? 'No transfers in this filter' : 'No file transfers yet';
      el['files-empty-copy'].textContent = connected
        ? 'Select files to stream directly over local Wi-Fi in 16 KB backpressure-controlled chunks.'
        : 'Host or join a local Wi-Fi room first, then attach files from the room or right here.';
      el['btn-files-empty-action'].textContent = connected ? 'Select Files to Send' : 'Go to Home';
      return;
    }

    el['files-empty-state'].hidden = true;
    listEl.hidden = false;

    filtered
      .slice()
      .reverse()
      .forEach((msg) => {
        const card = document.createElement('article');
        card.className = 'surface-card transfer-card';

        const head = document.createElement('div');
        head.className = 'transfer-card-head';
        head.appendChild(createFileIconEl(msg.name, msg.mime));

        const info = document.createElement('div');
        info.className = 'transfer-info';

        const nameEl = document.createElement('h3');
        nameEl.className = 'transfer-name';
        nameEl.textContent = msg.name;

        const targetLabel =
          msg.targetId && msg.targetId !== 'all' ? 'Direct message' : '#Everyone';
        const peerLabel =
          msg.direction === 'out' ? `Sent to ${targetLabel}` : `From ${msg.fromName || 'Peer'}`;

        const metaEl = document.createElement('div');
        metaEl.className = 'transfer-meta tabular-nums';
        metaEl.setAttribute('data-file-status', String(msg.id));
        const pct =
          msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
        metaEl.textContent = msg.complete
          ? `${formatBytes(msg.size)} · Ready`
          : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;

        const subMetaEl = document.createElement('div');
        subMetaEl.className = 'transfer-meta tabular-nums';
        subMetaEl.textContent = `${peerLabel} · ${formatTime(msg.timestamp)}`;

        info.appendChild(nameEl);
        info.appendChild(metaEl);
        info.appendChild(subMetaEl);

        const stateEl = document.createElement('span');
        stateEl.className = `transfer-state ${msg.complete ? 'is-complete' : 'is-active'}`;
        stateEl.setAttribute('data-file-state', String(msg.id));
        stateEl.textContent = msg.complete
          ? 'Completed'
          : msg.direction === 'out'
          ? `Uploading ${pct}%`
          : `Receiving ${pct}%`;

        head.appendChild(info);
        head.appendChild(stateEl);
        card.appendChild(head);

        if (!msg.complete) {
          const progWrap = document.createElement('div');
          progWrap.className = 'msg-file-progress';
          const progBar = document.createElement('div');
          progBar.className = 'msg-file-progress-bar';
          progBar.setAttribute('data-file-bar', String(msg.id));
          progBar.style.width = `${pct}%`;
          progWrap.appendChild(progBar);
          card.appendChild(progWrap);
        } else if (msg.blobUrl) {
          if (msg.mime && msg.mime.startsWith('image/')) {
            const previewWrap = document.createElement('div');
            previewWrap.className = 'transfer-preview-wrap';
            const img = document.createElement('img');
            img.className = 'transfer-preview-img';
            img.src = msg.blobUrl;
            img.alt = msg.name;
            previewWrap.appendChild(img);
            card.appendChild(previewWrap);
          }

          const footer = document.createElement('div');
          footer.className = 'transfer-footer';
          const dlLink = document.createElement('a');
          dlLink.className = 'msg-file-download';
          dlLink.href = msg.blobUrl;
          dlLink.download = msg.name;
          dlLink.textContent = msg.direction === 'in' ? 'Save File' : 'Download Copy';
          footer.appendChild(dlLink);
          card.appendChild(footer);
        }

        listEl.appendChild(card);
      });
  }

  function getVisibleMessages() {
    return state.messages.filter((msg) => {
      if (state.streamFilter === 'files' && msg.kind !== 'file') return false;
      if (msg.direction === 'system') return state.activeTarget === 'all';

      if (state.activeTarget === 'all') {
        return !msg.targetId || msg.targetId === 'all';
      }

      // Direct conversation between selfId and activeTarget
      const isOutToTarget = msg.direction === 'out' && msg.targetId === state.activeTarget;
      const isInFromTarget =
        msg.direction === 'in' &&
        msg.fromId === state.activeTarget &&
        msg.targetId === state.selfId;
      return isOutToTarget || isInFromTarget;
    });
  }

  function renderMessages() {
    const container = el['sync-messages'];
    container.innerHTML = '';
    container.classList.toggle('is-compact', state.prefs.compactBubbles);

    const visible = getVisibleMessages();
    if (visible.length === 0) {
      el['sync-empty-state'].hidden = false;
      el['sync-empty-title'].textContent =
        state.streamFilter === 'files' ? 'No files shared here yet' : 'Start the conversation';
      el['sync-empty-copy'].textContent =
        state.role === 'host' && buildHostRosterArray().length === 1
          ? 'Tap "+ Add User via QR" to invite one or multiple devices into this room.'
          : 'Send messages, structured JSON payloads, or attach files over local Wi-Fi.';
      renderFileTransfers();
      return;
    }

    el['sync-empty-state'].hidden = true;

    visible.forEach((msg) => {
      if (msg.direction === 'system') {
        const notice = document.createElement('div');
        notice.className = 'msg-system';
        notice.textContent = `${formatTime(msg.timestamp)} · ${msg.body}`;
        container.appendChild(notice);
        return;
      }

      const row = document.createElement('div');
      row.className = `msg-row msg-row-${msg.direction}`;

      const avatar = document.createElement('span');
      const avatarTone =
        msg.direction === 'out'
          ? 'avatar-self'
          : msg.toneIndex >= 0
          ? `avatar-tone-${msg.toneIndex % 5}`
          : 'avatar-room';
      avatar.className = `avatar-circle ${avatarTone}`;
      avatar.textContent = getInitials(msg.direction === 'out' ? state.selfName : msg.fromName);
      row.appendChild(avatar);

      const item = document.createElement('article');
      item.className = `msg-item msg-${msg.direction}`;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';

      const senderLabel = msg.direction === 'out' ? 'You' : msg.fromName || 'Peer';
      const typeLabel = msg.kind === 'json' ? 'JSON' : msg.kind === 'file' ? 'File' : 'Text';
      const sizeLabel = msg.kind === 'file' ? formatBytes(msg.size) : `${msg.bytes} B`;

      const metaLeft = document.createElement('span');
      const nameStrong = document.createElement('span');
      nameStrong.className = 'msg-sender-name';
      nameStrong.textContent = senderLabel;
      metaLeft.appendChild(nameStrong);
      metaLeft.appendChild(
        document.createTextNode(` · ${typeLabel} · ${formatTime(msg.timestamp)} · ${sizeLabel}`)
      );
      meta.appendChild(metaLeft);

      if (msg.kind !== 'file') {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'msg-copy-btn';
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => {
          const content =
            msg.kind === 'json' ? JSON.stringify(msg.body, null, 2) : String(msg.body);
          copyText(content, 'Payload copied');
        });
        meta.appendChild(copyBtn);
      }

      item.appendChild(meta);

      if (msg.kind === 'file') {
        const fileBox = document.createElement('div');
        fileBox.className = 'msg-file-box';

        const fileTop = document.createElement('div');
        fileTop.className = 'msg-file-top';

        const fileHeader = document.createElement('div');
        fileHeader.className = 'msg-file-header';

        const fileName = document.createElement('div');
        fileName.className = 'msg-file-name';
        fileName.textContent = msg.name;

        const fileSub = document.createElement('div');
        fileSub.className = 'msg-file-sub';
        fileSub.setAttribute('data-file-status', String(msg.id));
        const pct =
          msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
        fileSub.textContent = msg.complete
          ? `${formatBytes(msg.size)} · Ready`
          : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;

        fileHeader.appendChild(fileName);
        fileHeader.appendChild(fileSub);
        fileTop.appendChild(createFileIconEl(msg.name, msg.mime));
        fileTop.appendChild(fileHeader);
        fileBox.appendChild(fileTop);

        if (!msg.complete) {
          const progWrap = document.createElement('div');
          progWrap.className = 'msg-file-progress';
          const progBar = document.createElement('div');
          progBar.className = 'msg-file-progress-bar';
          progBar.setAttribute('data-file-bar', String(msg.id));
          progBar.style.width = `${pct}%`;
          progWrap.appendChild(progBar);
          fileBox.appendChild(progWrap);
        } else if (msg.blobUrl) {
          if (msg.mime && msg.mime.startsWith('image/')) {
            const img = document.createElement('img');
            img.className = 'msg-file-preview';
            img.src = msg.blobUrl;
            img.alt = msg.name;
            fileBox.appendChild(img);
          }

          const dlLink = document.createElement('a');
          dlLink.className = 'msg-file-download';
          dlLink.href = msg.blobUrl;
          dlLink.download = msg.name;
          dlLink.textContent = msg.direction === 'in' ? 'Save File' : 'Download Copy';
          fileBox.appendChild(dlLink);
        }

        item.appendChild(fileBox);
      } else if (msg.kind === 'json') {
        const pre = document.createElement('pre');
        pre.className = 'msg-json-body';
        pre.textContent = JSON.stringify(msg.body, null, 2);
        item.appendChild(pre);
      } else {
        const p = document.createElement('p');
        p.className = 'msg-text-body';
        p.textContent = String(msg.body);
        item.appendChild(p);
      }

      row.appendChild(item);
      container.appendChild(row);
    });

    if (state.prefs.autoScroll) {
      el['sync-feed-wrap'].scrollTop = el['sync-feed-wrap'].scrollHeight;
    }
    renderFileTransfers();
  }

  function hasAnyOpenConnection() {
    if (state.role === 'host') {
      let anyOpen = false;
      state.peers.forEach((p) => {
        if (p.connected && p.dc && p.dc.readyState === 'open') anyOpen = true;
      });
      return anyOpen;
    }
    return !!(state.guestDc && state.guestDc.readyState === 'open');
  }

  function setComposeMode(mode) {
    state.composeMode = mode;
    el['btn-mode-text'].classList.toggle('is-active', mode === 'text');
    el['btn-mode-json'].classList.toggle('is-active', mode === 'json');
    el['btn-insert-sample-json'].hidden = mode !== 'json';
    el['btn-format-json'].hidden = mode !== 'json';
    el['sync-input-error'].hidden = true;
    updateConversationHeader();
  }

  function sendPayload() {
    if (!hasAnyOpenConnection()) {
      showToast('No connected participants yet. Add or join a device first.');
      return;
    }

    const raw = el['sync-input'].value;
    if (!raw.trim()) return;

    let bodyToSend = raw;
    if (state.composeMode === 'json') {
      try {
        bodyToSend = JSON.parse(raw);
        el['sync-input-error'].hidden = true;
      } catch (err) {
        el['sync-input-error'].textContent = `Invalid JSON: ${err.message}`;
        el['sync-input-error'].hidden = false;
        return;
      }
    }

    const ts = Date.now();
    const targetId = state.activeTarget;
    const packet = {
      kind: state.composeMode,
      fromId: state.selfId,
      fromName: state.selfName,
      toneIndex: -1,
      targetId,
      body: bodyToSend,
      ts,
    };
    const serialized = JSON.stringify(packet);

    if (state.role === 'host') {
      state.peers.forEach((peer) => {
        if (!peer.connected || !peer.dc || peer.dc.readyState !== 'open') return;
        if (targetId === 'all' || targetId === peer.id) {
          peer.dc.send(serialized);
        }
      });
    } else if (state.guestDc && state.guestDc.readyState === 'open') {
      state.guestDc.send(serialized);
    }

    addMessage({
      direction: 'out',
      kind: state.composeMode,
      fromId: state.selfId,
      fromName: state.selfName,
      targetId,
      body: bodyToSend,
      timestamp: ts,
      bytes: serialized.length,
    });

    el['sync-input'].value = '';
    el['sync-input-error'].hidden = true;
  }

  function enqueueFilesToSend(fileList) {
    if (!hasAnyOpenConnection()) {
      showToast('Connect at least one participant before sending files.');
      return;
    }
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    files.forEach((file) => state.outgoingFileQueue.push(file));
    if (!state.isSendingFile) {
      processOutgoingFileQueue();
    }
  }

  async function processOutgoingFileQueue() {
    if (state.isSendingFile) return;
    state.isSendingFile = true;

    try {
      while (state.outgoingFileQueue.length > 0) {
        if (!hasAnyOpenConnection()) {
          state.outgoingFileQueue = [];
          break;
        }
        const file = state.outgoingFileQueue.shift();
        await sendSingleFile(file);
      }
    } finally {
      state.isSendingFile = false;
    }
  }

  async function sendSingleFile(file) {
    const targetId = state.activeTarget;
    const ts = Date.now();
    const mime = file.type || 'application/octet-stream';
    const localUrl = URL.createObjectURL(file);
    state.blobUrls.push(localUrl);

    const msg = addMessage({
      direction: 'out',
      kind: 'file',
      fromId: state.selfId,
      fromName: state.selfName,
      targetId,
      name: file.name || 'file',
      mime,
      size: file.size,
      transferred: 0,
      complete: false,
      blobUrl: localUrl,
      timestamp: ts,
      bytes: file.size,
    });

    // Determine target DataChannels + per-channel sequence numbers
    const targets = [];
    if (state.role === 'host') {
      state.peers.forEach((peer) => {
        if (!peer.connected || !peer.dc || peer.dc.readyState !== 'open') return;
        if (targetId === 'all' || targetId === peer.id) {
          targets.push({ dc: peer.dc, seq: peer.nextOutSeq++ });
        }
      });
    } else if (state.guestDc && state.guestDc.readyState === 'open') {
      targets.push({ dc: state.guestDc, seq: state.guestNextOutSeq++ });
    }

    if (targets.length === 0) return;

    targets.forEach((t) => {
      t.dc.send(
        JSON.stringify({
          kind: 'file-start',
          seq: t.seq,
          fromId: state.selfId,
          fromName: state.selfName,
          targetId,
          name: msg.name,
          mime,
          size: file.size,
          ts,
        })
      );
    });

    let offset = 0;
    while (offset < file.size) {
      // Backpressure across all target channels
      for (let i = 0; i < targets.length; i++) {
        if (targets[i].dc.readyState === 'open' && targets[i].dc.bufferedAmount > FILE_BUFFER_HIGH_WATER) {
          await waitForBufferLow(targets[i].dc);
        }
      }

      const end = Math.min(offset + FILE_CHUNK_SIZE, file.size);
      const chunkBuffer = await file.slice(offset, end).arrayBuffer();
      const chunkBytes = new Uint8Array(chunkBuffer);

      targets.forEach((t) => {
        if (t.dc.readyState !== 'open') return;
        const packetBuffer = new ArrayBuffer(4 + chunkBytes.byteLength);
        new DataView(packetBuffer).setUint32(0, t.seq, false);
        new Uint8Array(packetBuffer, 4).set(chunkBytes);
        t.dc.send(packetBuffer);
      });

      offset = end;
      msg.transferred = offset;
      updateFileProgressInDom(msg);
    }

    targets.forEach((t) => {
      if (t.dc.readyState === 'open') {
        t.dc.send(
          JSON.stringify({
            kind: 'file-end',
            seq: t.seq,
            ts: Date.now(),
          })
        );
      }
    });

    msg.complete = true;
    renderMessages();
  }

  // ---------------------------------------------------------------------------
  // Clipboard Helper & Session Reset
  // ---------------------------------------------------------------------------
  async function copyText(text, successMsg) {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(successMsg);
        return;
      }
    } catch (_err) {
      // Fallback below
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(successMsg);
  }

  function revokeSessionBlobUrls() {
    state.blobUrls.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch (_err) {
        // Ignore
      }
    });
    state.blobUrls = [];
  }

  function resetSession(options = {}) {
    stopCameraScanner();
    closeMobileRoster();
    discardPendingInvite();
    el['invite-modal'].hidden = true;

    state.peers.forEach((peer) => {
      if (peer.dc) {
        try {
          peer.dc.close();
        } catch (_err) {
          // Ignore
        }
      }
      if (peer.pc) {
        try {
          peer.pc.close();
        } catch (_err) {
          // Ignore
        }
      }
    });
    state.peers.clear();

    if (state.guestDc) {
      try {
        state.guestDc.close();
      } catch (_err) {
        // Ignore
      }
      state.guestDc = null;
    }
    if (state.guestPc) {
      try {
        state.guestPc.close();
      } catch (_err) {
        // Ignore
      }
      state.guestPc = null;
    }

    state.roster = [];
    state.activeTarget = 'all';
    state.streamFilter = 'all';
    state.nextPeerNum = 1;
    state.messages = [];
    state.outgoingFileQueue = [];
    state.isSendingFile = false;
    state.guestIncomingFiles.clear();
    revokeSessionBlobUrls();

    if (!options.keepScreen) {
      state.role = null;
      syncSelfIdentityUi();
      syncRoomGateAndBanner();
      releaseWakeLock();
      setStatus(STATUS.IDLE, 'neutral');
      showScreen('home');
      renderMessages();
    }
  }

  // ---------------------------------------------------------------------------
  // PWA Install Prompt & Service Worker Registration
  // ---------------------------------------------------------------------------
  function setupPwaInstall() {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    const isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);

    if (isStandalone) {
      el['btn-install-app'].hidden = true;
      if (el['btn-settings-install']) el['btn-settings-install'].hidden = true;
      return;
    }

    if (isIOS) {
      el['btn-install-app'].hidden = false;
      el['btn-install-app'].textContent = 'Install on iOS';
      if (el['btn-settings-install']) {
        el['btn-settings-install'].hidden = false;
        el['btn-settings-install'].textContent = 'Install on iOS';
      }
    }

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      state.deferredInstallPrompt = event;
      el['btn-install-app'].hidden = false;
      el['btn-install-app'].textContent = 'Install App';
      if (el['btn-settings-install']) {
        el['btn-settings-install'].hidden = false;
        el['btn-settings-install'].textContent = 'Install App';
      }
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      el['btn-install-app'].hidden = true;
      if (el['btn-settings-install']) el['btn-settings-install'].hidden = true;
      showToast('App installed for offline launch');
    });

    const triggerInstall = async () => {
      if (state.deferredInstallPrompt) {
        await state.deferredInstallPrompt.prompt();
        const choice = await state.deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          el['btn-install-app'].hidden = true;
          if (el['btn-settings-install']) el['btn-settings-install'].hidden = true;
        }
        state.deferredInstallPrompt = null;
        return;
      }
      if (isIOS) {
        el['ios-install-modal'].hidden = false;
      }
    };

    el['btn-install-app'].addEventListener('click', triggerInstall);
    if (el['btn-settings-install']) {
      el['btn-settings-install'].addEventListener('click', triggerInstall);
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!refreshing && state.screen === 'home' && state.role === null) {
        refreshing = true;
        window.location.reload();
      }
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
        // Non-fatal in private browsing
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Event Binding & Boot
  // ---------------------------------------------------------------------------
  function bindEvents() {
    const handleNameChange = (rawVal) => {
      state.selfName = rawVal.trim() || defaultDeviceName();
      if (el['input-display-name'].value !== rawVal) el['input-display-name'].value = rawVal;
      if (el['settings-display-name'] && el['settings-display-name'].value !== rawVal) {
        el['settings-display-name'].value = rawVal;
      }
      syncSelfIdentityUi();
      try {
        localStorage.setItem(NAME_STORAGE_KEY, rawVal);
      } catch (_err) {
        // Ignore
      }
    };

    el['input-display-name'].addEventListener('input', (e) => handleNameChange(e.target.value));
    if (el['settings-display-name']) {
      el['settings-display-name'].addEventListener('input', (e) => handleNameChange(e.target.value));
    }

    // Primary Navigation (Desktop Top Nav & Mobile Bottom Tabs)
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-nav');
        if (target) showScreen(target);
      });
    });

    if (el['brand-home-link']) {
      el['brand-home-link'].addEventListener('click', (e) => {
        e.preventDefault();
        showScreen('home');
      });
    }

    el['btn-start-host'].addEventListener('click', startHostRoom);
    el['btn-start-join'].addEventListener('click', startJoinFlow);
    if (el['btn-room-host']) el['btn-room-host'].addEventListener('click', startHostRoom);
    if (el['btn-room-join']) el['btn-room-join'].addEventListener('click', startJoinFlow);
    if (el['btn-home-return-room']) {
      el['btn-home-return-room'].addEventListener('click', () => showScreen('sync'));
    }
    if (el['btn-home-add-user']) {
      el['btn-home-add-user'].addEventListener('click', () => {
        showScreen('sync');
        openInviteModalForNewGuest();
      });
    }
    el['btn-join-back'].addEventListener('click', () => resetSession());

    // Mobile roster drawer
    el['btn-toggle-roster'].addEventListener('click', openMobileRoster);
    el['btn-close-roster'].addEventListener('click', closeMobileRoster);
    el['roster-backdrop'].addEventListener('click', closeMobileRoster);

    // Channel & filter switching
    el['btn-channel-all'].addEventListener('click', () => {
      state.activeTarget = 'all';
      updateRosterUi();
      updateConversationHeader();
      renderMessages();
      closeMobileRoster();
    });
    el['btn-dm-switch-all'].addEventListener('click', () => {
      state.activeTarget = 'all';
      updateRosterUi();
      updateConversationHeader();
      renderMessages();
    });

    el['btn-filter-all'].addEventListener('click', () => {
      state.streamFilter = 'all';
      el['btn-filter-all'].classList.add('is-active');
      el['btn-filter-files'].classList.remove('is-active');
      renderMessages();
    });
    el['btn-filter-files'].addEventListener('click', () => {
      state.streamFilter = 'files';
      el['btn-filter-files'].classList.add('is-active');
      el['btn-filter-all'].classList.remove('is-active');
      renderMessages();
    });

    // Dedicated File Transfers view filters & actions
    const setFilesFilter = (filter) => {
      state.filesFilter = filter;
      el['btn-files-filter-all'].classList.toggle('is-active', filter === 'all');
      el['btn-files-filter-in'].classList.toggle('is-active', filter === 'in');
      el['btn-files-filter-out'].classList.toggle('is-active', filter === 'out');
      renderFileTransfers();
    };
    if (el['btn-files-filter-all']) {
      el['btn-files-filter-all'].addEventListener('click', () => setFilesFilter('all'));
    }
    if (el['btn-files-filter-in']) {
      el['btn-files-filter-in'].addEventListener('click', () => setFilesFilter('in'));
    }
    if (el['btn-files-filter-out']) {
      el['btn-files-filter-out'].addEventListener('click', () => setFilesFilter('out'));
    }
    if (el['btn-files-send']) {
      el['btn-files-send'].addEventListener('click', () => {
        if (!hasAnyOpenConnection()) {
          showToast('Connect to a room first to send files.');
          showScreen('home');
          return;
        }
        el['sync-file-input'].click();
      });
    }
    if (el['btn-files-empty-action']) {
      el['btn-files-empty-action'].addEventListener('click', () => {
        if (hasAnyOpenConnection()) {
          el['sync-file-input'].click();
        } else {
          showScreen('home');
        }
      });
    }

    // Host Invite Modal (+ Add User anytime)
    el['btn-open-add-user'].addEventListener('click', () => {
      closeMobileRoster();
      openInviteModalForNewGuest();
    });
    el['btn-header-add-user'].addEventListener('click', openInviteModalForNewGuest);
    el['btn-close-invite'].addEventListener('click', closeInviteModal);
    el['invite-modal'].addEventListener('click', (e) => {
      if (e.target === el['invite-modal']) closeInviteModal();
    });

    el['btn-copy-offer'].addEventListener('click', () =>
      copyText(el['host-offer-text'].value, 'Offer code copied')
    );
    el['btn-host-open-scanner'].addEventListener('click', openHostAnswerScanner);
    el['btn-host-close-scanner'].addEventListener('click', closeHostAnswerScanner);
    el['btn-host-save-qr'].addEventListener('click', () => {
      downloadCanvasAsPng(el['host-qr-canvas'], 'lanbridge-offer-qr.png');
    });
    el['btn-host-upload-qr'].addEventListener('click', () => {
      el['host-qr-file-input'].click();
    });
    el['btn-host-scan-upload-qr'].addEventListener('click', () => {
      el['host-qr-file-input'].click();
    });
    el['host-qr-file-input'].addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        stopCameraScanner();
        const qrText = await decodeQrFromImageFile(file);
        await applyHostAnswerCode(qrText);
      } catch (err) {
        showToast(err.message);
      }
    });
    el['btn-host-apply-paste'].addEventListener('click', () => {
      applyHostAnswerCode(el['host-answer-paste'].value);
    });

    // Guest Join QR upload / save / paste
    el['btn-join-upload-qr'].addEventListener('click', () => {
      el['join-qr-file-input'].click();
    });
    el['join-qr-file-input'].addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        stopCameraScanner();
        const qrText = await decodeQrFromImageFile(file);
        await handleJoinOfferCode(qrText);
      } catch (err) {
        showToast(err.message);
      }
    });
    el['btn-join-apply-paste'].addEventListener('click', () => {
      stopCameraScanner();
      handleJoinOfferCode(el['join-offer-paste'].value);
    });
    el['btn-copy-answer'].addEventListener('click', () =>
      copyText(el['join-answer-text'].value, 'Answer code copied')
    );
    el['btn-join-save-qr'].addEventListener('click', () => {
      downloadCanvasAsPng(el['join-qr-canvas'], 'lanbridge-answer-qr.png');
    });

    // Composer & File Transfer
    el['btn-mode-text'].addEventListener('click', () => setComposeMode('text'));
    el['btn-mode-json'].addEventListener('click', () => setComposeMode('json'));
    el['btn-insert-sample-json'].addEventListener('click', () => {
      el['sync-input'].value = JSON.stringify(
        {
          type: 'device-sync',
          timestamp: new Date().toISOString(),
          payload: { items: ['note-1', 'note-2'], verified: true },
        },
        null,
        2
      );
      el['sync-input-error'].hidden = true;
    });
    el['btn-format-json'].addEventListener('click', () => {
      try {
        const parsed = JSON.parse(el['sync-input'].value);
        el['sync-input'].value = JSON.stringify(parsed, null, 2);
        el['sync-input-error'].hidden = true;
      } catch (err) {
        el['sync-input-error'].textContent = `Invalid JSON: ${err.message}`;
        el['sync-input-error'].hidden = false;
      }
    });

    el['btn-send-file'].addEventListener('click', () => {
      el['sync-file-input'].click();
    });
    el['sync-file-input'].addEventListener('change', (e) => {
      const files = e.target.files;
      if (files && files.length > 0) {
        enqueueFilesToSend(files);
      }
      e.target.value = '';
    });

    el['sync-feed-wrap'].addEventListener('dragover', (e) => {
      e.preventDefault();
      el['drag-overlay'].hidden = false;
    });
    el['sync-feed-wrap'].addEventListener('dragleave', (e) => {
      if (!el['sync-feed-wrap'].contains(e.relatedTarget)) {
        el['drag-overlay'].hidden = true;
      }
    });
    el['sync-feed-wrap'].addEventListener('drop', (e) => {
      e.preventDefault();
      el['drag-overlay'].hidden = true;
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        enqueueFilesToSend(e.dataTransfer.files);
      }
    });

    el['btn-send-payload'].addEventListener('click', sendPayload);
    el['sync-input'].addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        sendPayload();
      }
    });

    const clearChatMessages = () => {
      state.messages = [];
      revokeSessionBlobUrls();
      renderMessages();
      showToast('Room messages cleared');
    };

    el['btn-clear-messages'].addEventListener('click', clearChatMessages);
    el['btn-disconnect'].addEventListener('click', () => resetSession());

    // Settings controls
    if (el['btn-settings-clear']) {
      el['btn-settings-clear'].addEventListener('click', clearChatMessages);
    }
    if (el['btn-settings-leave']) {
      el['btn-settings-leave'].addEventListener('click', () => resetSession());
    }
    if (el['btn-settings-guide']) {
      el['btn-settings-guide'].addEventListener('click', () => {
        el['guide-modal'].hidden = false;
      });
    }
    if (el['toggle-auto-scroll']) {
      el['toggle-auto-scroll'].addEventListener('change', (e) => {
        state.prefs.autoScroll = !!e.target.checked;
        savePreferences();
      });
    }
    if (el['toggle-compact-bubbles']) {
      el['toggle-compact-bubbles'].addEventListener('change', (e) => {
        state.prefs.compactBubbles = !!e.target.checked;
        savePreferences();
        renderMessages();
      });
    }

    // Guide & Install Modals
    el['btn-open-guide'].addEventListener('click', () => {
      el['guide-modal'].hidden = false;
    });
    el['btn-close-guide'].addEventListener('click', () => {
      el['guide-modal'].hidden = true;
    });
    el['guide-modal'].addEventListener('click', (e) => {
      if (e.target === el['guide-modal']) el['guide-modal'].hidden = true;
    });

    el['btn-close-ios-install'].addEventListener('click', () => {
      el['ios-install-modal'].hidden = true;
    });
    el['ios-install-modal'].addEventListener('click', (e) => {
      if (e.target === el['ios-install-modal']) el['ios-install-modal'].hidden = true;
    });

    window.addEventListener('online', updateNetworkIndicator);
    window.addEventListener('offline', updateNetworkIndicator);
  }

  function init() {
    cacheDom();
    initDisplayName();
    initPreferences();
    bindEvents();
    setupPwaInstall();
    setupWakeLockVisibilityReacquire();
    updateNetworkIndicator();
    setStatus(STATUS.IDLE, 'neutral');
    showScreen('home');
    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
