// @ts-nocheck
/**
 * LanBridge — Equal-Peer Mesh Local Wi-Fi Chat & File Transfer
 *
 * Key architecture:
 *   - No Host / Equal Peer Mesh: every participant is an equal peer who can share
 *     the static Room QR, invite others, message #Everyone or @Peer, and leave
 *     without tearing down the room for others.
 *   - Saved Room Chat & Files (IndexedDB): messages, rooms, and downloaded/sent files
 *     persist locally across app close & reopen.
 *   - Permanent Static Room QR (LBR1:<roomId>) + Auto-Reconnect: closing and reopening
 *     restores the saved room and automatically re-establishes WebRTC P2P channels via
 *     lightweight signaling (/api/signal/* & BroadcastChannel), with offline 2-way QR
 *     (LB1:...) as zero-server fallback.
 *   - Disk-Backed Large File Streaming: incoming binary chunks flush to IndexedDB in
 *     512 KB batches so huge transfers never blow up Safari/browser memory or crash.
 */

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  const DATA_CHANNEL_NAME = 'local-sync';
  const PAYLOAD_PREFIX = 'LB1:';
  const ROOM_PREFIX = 'LBR1:';

  const STORAGE_KEYS = {
    NAME: 'lanbridge_display_name',
    PREFS: 'lanbridge_prefs',
    PEER_ID: 'lanbridge_peer_id',
    TONE_INDEX: 'lanbridge_tone_index',
    ACTIVE_ROOM: 'lanbridge_active_room',
  };

  const IDB_NAME = 'lanbridge_db';
  const IDB_VERSION = 2;

  const ICE_GATHER_TIMEOUT_MS = 4000;
  const FILE_CHUNK_SIZE = 16384; // 16 KB safely under WebRTC SCTP limits
  const FILE_BUFFER_HIGH_WATER = 131072; // 128 KB backpressure threshold
  const FILE_BUFFER_LOW_WATER = 32768; // 32 KB resume threshold
  const CHUNK_FLUSH_BATCH = 32; // Flush every ~512 KB to IndexedDB
  const MAX_INLINE_PREVIEW_BYTES = 12 * 1024 * 1024; // 12 MB cap on inline <img> preview
  const SIGNAL_POLL_FAST_MS = 2000;
  const SIGNAL_POLL_IDLE_MS = 5000;

  const PRECACHE_URLS = [
    '/',
    '/index.html',
    '/styles.css',
    '/app.js',
    '/manifest.json',
    '/icon.svg',
    '/apple-touch-icon.png',
    '/pwa-192x192.png',
    '/pwa-512x512.png',
    '/pwa-maskable-512x512.png',
    '/vendor/pako.min.js',
    '/vendor/qrcode.js',
    '/vendor/jsQR.js',
  ];

  const STATUS = {
    IDLE: 'Ready on local device',
    GATHERING: 'Preparing local link...',
    WAITING_SCAN: 'Waiting for peer...',
    CONNECTING: 'Connecting peers...',
    CONNECTED: 'Connected over local Wi-Fi',
    SAVED_OFFLINE: 'Saved locally · Reconnecting...',
  };

  // ---------------------------------------------------------------------------
  // Application State
  // ---------------------------------------------------------------------------
  const state = {
    screen: 'home', // 'home' | 'join' | 'sync' | 'files' | 'settings'
    roomId: null, // Active/saved room ID e.g. 'RM-XXXX-XXXX'
    selfId: '',
    selfName: '',
    selfToneIndex: 0,
    statusText: STATUS.IDLE,
    statusKind: 'neutral',
    wakeLock: null,

    // Camera scanner
    cameraStream: null,
    scanRafId: null,

    // Equal-peer WebRTC mesh (Map<peerId, PeerSlot>)
    peers: new Map(),
    knownPeers: new Map(), // Map<peerId, { id, name, toneIndex, connected }>
    pendingDirectInvite: null, // { tempId, pc, dc, offerCode }
    pendingDirectJoin: null, // { pc, dc }
    inviteMode: 'room', // 'room' | 'direct'

    // Signaling & auto-reconnect
    signalPollTimer: null,
    signalPollBusy: false,
    signalBroadcastChannel: null,
    serverSignalingAvailable: null,

    // Chat & file workspace state
    activeTarget: 'all', // 'all' | peerId
    streamFilter: 'all', // 'all' | 'files'
    filesFilter: 'all', // 'all' | 'in' | 'out'
    composeMode: 'text', // 'text' | 'json'
    messages: [],
    messageUids: new Set(),
    nextMsgId: 1,
    nextLocalSeq: 1,
    outgoingFileQueue: [],
    isSendingFile: false,
    previewUrls: new Map(), // uid -> small image objectUrl (capped)
    progressThrottleTimers: new Map(),

    // Floating Keep-Alive Miniplayer & iPadOS Picture-in-Picture
    miniplayerOpen: false,
    pipActive: false,
    pipStream: null,
    pipDrawTimer: null,
    keepAliveTimer: null,
    keepAliveAudioEl: null,
    keepAliveAudioUrl: null,

    // PWA & Preferences
    deferredInstallPrompt: null,
    offlineCachedCount: 0,
    prefs: {
      autoScroll: true,
      compactBubbles: false,
      keepAliveAudio: true,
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
      'btn-offline-pwa',
      'btn-offline-pwa-label',
      'btn-install-app',
      'ios-install-modal',
      'btn-close-ios-install',
      'view-home',
      'view-join',
      'view-sync',
      'view-files',
      'view-settings',
      'home-status-dot',
      'home-status-label',
      'home-active-session-bar',
      'home-active-session-title',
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
      'sidebar-room-title',
      'btn-close-roster',
      'btn-toggle-roster',
      'mobile-roster-count',
      'sidebar-peer-count',
      'host-add-user-wrap',
      'btn-open-add-user',
      'btn-header-add-user',
      'btn-header-pip',
      'btn-header-pip-label',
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
      'btn-settings-offline',
      'btn-settings-install',
      'toggle-auto-scroll',
      'toggle-compact-bubbles',
      'toggle-keepalive-audio',
      'btn-settings-pip',
      'btn-settings-clear',
      'btn-settings-leave',
      'invite-modal',
      'invite-slot-subtitle',
      'btn-invite-mode-room',
      'btn-invite-mode-direct',
      'invite-mode-room',
      'invite-mode-direct',
      'room-qr-canvas',
      'room-qr-meta',
      'btn-save-room-qr',
      'room-code-text',
      'btn-copy-room-code',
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
      'keepalive-miniplayer',
      'pip-canvas',
      'pip-video',
      'miniplayer-room-label',
      'miniplayer-status-label',
      'btn-pip-toggle',
      'btn-miniplayer-close',
      'toast-banner',
    ];
    ids.forEach((id) => {
      el[id] = document.getElementById(id);
    });
  }

  // ---------------------------------------------------------------------------
  // IndexedDB Persistence Layer (Rooms, Deduplicated Messages, Files, Chunks)
  // ---------------------------------------------------------------------------
  let dbPromise = null;

  function openDatabase() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('rooms')) {
          db.createObjectStore('rooms', { keyPath: 'roomId' });
        }
        if (!db.objectStoreNames.contains('messages')) {
          const msgStore = db.createObjectStore('messages', { keyPath: 'uid' });
          msgStore.createIndex('by_room', 'roomId', { unique: false });
        }
        if (!db.objectStoreNames.contains('files')) {
          db.createObjectStore('files', { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains('chunks')) {
          const chunkStore = db.createObjectStore('chunks', { keyPath: 'id' });
          chunkStore.createIndex('by_transfer', 'transferKey', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
    return dbPromise;
  }

  async function idbPut(storeName, value) {
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_err) {
      return false;
    }
  }

  async function idbPutBatch(storeName, items) {
    if (!items || items.length === 0) return true;
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        for (let i = 0; i < items.length; i++) {
          store.put(items[i]);
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_err) {
      return false;
    }
  }

  async function idbGet(storeName, key) {
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_err) {
      return null;
    }
  }

  async function idbGetAllByIndex(storeName, indexName, key) {
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).index(indexName).getAll(key);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } catch (_err) {
      return [];
    }
  }

  async function idbDelete(storeName, key) {
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_err) {
      return false;
    }
  }

  async function idbDeleteByIndex(storeName, indexName, key) {
    try {
      const db = await openDatabase();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const index = store.index(indexName);
        const cursorReq = index.openCursor(IDBKeyRange.only(key));
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_err) {
      return false;
    }
  }

  async function persistRoomState() {
    if (!state.roomId) return;
    try {
      localStorage.setItem(STORAGE_KEYS.ACTIVE_ROOM, state.roomId);
    } catch (_err) {
      // Ignore
    }
    const knownPeersArr = Array.from(state.knownPeers.values()).map((p) => ({
      id: p.id,
      name: p.name,
      toneIndex: p.toneIndex,
    }));
    await idbPut('rooms', {
      roomId: state.roomId,
      updatedAt: Date.now(),
      knownPeers: knownPeersArr,
    });
  }

  async function persistMessageRecord(msg) {
    if (!state.roomId || !msg || !msg.uid || msg.direction === 'system') return;
    const record = {
      uid: msg.uid,
      roomId: state.roomId,
      direction: msg.direction,
      kind: msg.kind,
      fromId: msg.fromId,
      fromName: msg.fromName,
      toneIndex: msg.toneIndex,
      targetId: msg.targetId || 'all',
      body: msg.body,
      name: msg.name,
      mime: msg.mime,
      size: msg.size,
      transferred: msg.transferred,
      complete: !!msg.complete,
      failed: !!msg.failed,
      timestamp: msg.timestamp,
      bytes: msg.bytes,
    };
    await idbPut('messages', record);
  }

  async function persistFileBlob(uid, blob, meta) {
    if (!uid || !blob) return;
    await idbPut('files', {
      uid,
      roomId: state.roomId,
      blob,
      name: meta.name || 'file',
      mime: meta.mime || 'application/octet-stream',
      size: blob.size,
      updatedAt: Date.now(),
    });
  }

  async function clearRoomStorage(roomId) {
    if (!roomId) return;
    const msgs = await idbGetAllByIndex('messages', 'by_room', roomId);
    await idbDeleteByIndex('messages', 'by_room', roomId);
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].kind === 'file') {
        await idbDelete('files', msgs[i].uid);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Identity, Room Codes & Formatting Helpers
  // ---------------------------------------------------------------------------
  function randomCode(len) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    const arr = new Uint8Array(len);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < len; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    for (let i = 0; i < len; i++) {
      out += chars[arr[i] % chars.length];
    }
    return out;
  }

  function generateRoomId() {
    return `RM-${randomCode(4)}-${randomCode(4)}`;
  }

  function ensurePersistentPeerIdentity() {
    let peerId = '';
    let tone = 0;
    try {
      peerId = localStorage.getItem(STORAGE_KEYS.PEER_ID) || '';
      const savedTone = localStorage.getItem(STORAGE_KEYS.TONE_INDEX);
      if (savedTone !== null) tone = Number(savedTone) || 0;
      else tone = Math.floor(Math.random() * 5);
    } catch (_err) {
      peerId = '';
      tone = Math.floor(Math.random() * 5);
    }

    if (!peerId) {
      peerId = `P-${randomCode(10)}`;
      try {
        localStorage.setItem(STORAGE_KEYS.PEER_ID, peerId);
        localStorage.setItem(STORAGE_KEYS.TONE_INDEX, String(tone));
      } catch (_err) {
        // Ignore
      }
    }

    state.selfId = peerId;
    state.selfToneIndex = tone;
  }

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
      saved = localStorage.getItem(STORAGE_KEYS.NAME) || '';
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
      const raw = localStorage.getItem(STORAGE_KEYS.PREFS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.autoScroll === 'boolean') state.prefs.autoScroll = parsed.autoScroll;
        if (typeof parsed.compactBubbles === 'boolean') state.prefs.compactBubbles = parsed.compactBubbles;
        if (typeof parsed.keepAliveAudio === 'boolean') state.prefs.keepAliveAudio = parsed.keepAliveAudio;
      }
    } catch (_err) {
      // Ignore
    }
    if (el['toggle-auto-scroll']) el['toggle-auto-scroll'].checked = state.prefs.autoScroll;
    if (el['toggle-compact-bubbles']) el['toggle-compact-bubbles'].checked = state.prefs.compactBubbles;
    if (el['toggle-keepalive-audio']) el['toggle-keepalive-audio'].checked = state.prefs.keepAliveAudio;
    if (el['sync-messages']) {
      el['sync-messages'].classList.toggle('is-compact', state.prefs.compactBubbles);
    }
  }

  function savePreferences() {
    try {
      localStorage.setItem(STORAGE_KEYS.PREFS, JSON.stringify(state.prefs));
    } catch (_err) {
      // Ignore
    }
  }

  function syncSelfIdentityUi() {
    const initials = getInitials(state.selfName);
    el['home-avatar-preview'].textContent = initials;
    el['sidebar-self-avatar'].textContent = initials;
    el['sidebar-self-name'].textContent = state.selfName;
    el['sidebar-self-role'].textContent = state.roomId ? `Peer · ${state.roomId}` : 'Equal peer';

    if (el['sidebar-room-title']) {
      el['sidebar-room-title'].textContent = state.roomId ? state.roomId : 'Mesh Room';
    }
    if (el['settings-avatar-preview']) el['settings-avatar-preview'].textContent = initials;
    if (el['settings-role-summary']) {
      el['settings-role-summary'].textContent = state.roomId ? `${state.roomId} (Equal Peer)` : 'None';
    }
    if (el['settings-session-section']) {
      el['settings-session-section'].hidden = !state.roomId;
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
    if (ext && ext !== name && ext.length <= 4) return ext.toUpperCase();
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
      pathMarkup = '<rect x="2" y="5" width="15" height="14" rx="2"/><path d="M22 7l-5 5 5 5V7z"/>';
    } else if (mime && mime.startsWith('audio/')) {
      pathMarkup =
        '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>';
    } else if (ext === 'json' || ext === 'js' || ext === 'ts' || ext === 'html' || ext === 'css') {
      pathMarkup = '<path d="M16 18l6-6-6-6"/><path d="M8 6l-6 6 6 6"/>';
    } else if (ext === 'zip' || ext === 'tar' || ext === 'gz' || ext === 'rar') {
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

  // ---------------------------------------------------------------------------
  // Navigation, Status & Roster Views
  // ---------------------------------------------------------------------------
  function syncNavButtons(activeScreen) {
    const navTarget = activeScreen === 'join' ? 'sync' : activeScreen;
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      const isMatch = btn.getAttribute('data-nav') === navTarget;
      btn.classList.toggle('is-active', isMatch);
      if (isMatch) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
  }

  function syncRoomGateAndBanner() {
    const hasRoom = !!state.roomId;
    if (el['room-idle-gate'] && el['workspace-shell']) {
      el['room-idle-gate'].hidden = hasRoom;
      el['workspace-shell'].hidden = !hasRoom;
    }
    if (el['host-add-user-wrap']) el['host-add-user-wrap'].hidden = !hasRoom;
    if (el['btn-header-add-user']) el['btn-header-add-user'].hidden = !hasRoom;
    if (el['btn-header-pip']) el['btn-header-pip'].hidden = !hasRoom;

    if (el['home-active-session-bar']) {
      el['home-active-session-bar'].hidden = !hasRoom;
      if (hasRoom) {
        const onlineCount = getOnlinePeerCount() + 1;
        const savedCount = state.messages.filter((m) => m.direction !== 'system').length;
        el['home-active-session-title'].textContent = `Room ${state.roomId}`;
        el['home-active-session-meta'].textContent = `${onlineCount} peer${onlineCount === 1 ? '' : 's'} live · ${savedCount} saved item${savedCount === 1 ? '' : 's'}`;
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
    if (el['settings-connection-summary']) {
      el['settings-connection-summary'].textContent = text;
    }
    syncMiniplayerUi();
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
    if (state.offlineCachedCount > 0) {
      el['app-offline-badge'].textContent = offline
        ? `Offline mode (${state.offlineCachedCount} cached)`
        : `Ready offline (${state.offlineCachedCount}/${PRECACHE_URLS.length})`;
    } else {
      el['app-offline-badge'].textContent = offline ? 'Offline mode' : 'Tap Load Offline PWA';
    }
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
      } else if (state.offlineCachedCount >= PRECACHE_URLS.length) {
        el['settings-sw-status'].textContent = `Ready · ${state.offlineCachedCount}/${PRECACHE_URLS.length} assets cached`;
      } else if (navigator.serviceWorker.controller) {
        el['settings-sw-status'].textContent = 'Active · Click below to verify';
      } else {
        el['settings-sw-status'].textContent = 'Not yet pre-cached';
      }
    }
    if (el['btn-settings-install'] && el['btn-install-app']) {
      el['btn-settings-install'].hidden = el['btn-install-app'].hidden;
      el['btn-settings-install'].textContent = el['btn-install-app'].textContent || 'Install App';
    }
    syncMiniplayerUi();
  }

  // ---------------------------------------------------------------------------
  // Floating Keep-Alive Miniplayer & iPadOS Picture-in-Picture (PiP)
  // ---------------------------------------------------------------------------
  function createSilentWavUrl() {
    const sampleRate = 8000;
    const numSamples = sampleRate; // 1 second of silence
    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // Byte rate
    view.setUint16(32, 2, true); // Block align
    view.setUint16(34, 16, true); // Bits per sample
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);
    // Remaining bytes are already zeroed (true silence)

    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
  }

  function startKeepAliveAudio() {
    if (!state.prefs.keepAliveAudio) return;
    try {
      if (!state.keepAliveAudioEl) {
        state.keepAliveAudioUrl = createSilentWavUrl();
        const audio = new Audio(state.keepAliveAudioUrl);
        audio.loop = true;
        audio.volume = 1.0;
        audio.muted = false;
        audio.preload = 'auto';
        audio.setAttribute('playsinline', '');
        audio.setAttribute('webkit-playsinline', '');
        state.keepAliveAudioEl = audio;
      }
      if (state.keepAliveAudioEl.paused) {
        state.keepAliveAudioEl.play().catch(() => {});
      }
    } catch (_err) {
      // Ignore audio autoplay denials
    }
  }

  function stopKeepAliveAudio() {
    if (state.keepAliveAudioEl) {
      try {
        state.keepAliveAudioEl.pause();
        state.keepAliveAudioEl.currentTime = 0;
      } catch (_err) {
        // Ignore
      }
    }
  }

  function startKeepAliveHeartbeat() {
    if (state.keepAliveTimer) return;
    state.keepAliveTimer = setInterval(() => {
      if (!state.roomId) return;
      const now = Date.now();
      let openCount = 0;
      state.peers.forEach((slot) => {
        if (slot.connected && slot.dc && slot.dc.readyState === 'open') {
          openCount++;
          safeSendJson(slot.dc, { kind: 'ping', ts: now });
        }
      });
      if (openCount === 0) {
        pollSignalOnce();
      }
    }, 5000);
  }

  function stopKeepAliveHeartbeat() {
    if (state.keepAliveTimer) {
      clearInterval(state.keepAliveTimer);
      state.keepAliveTimer = null;
    }
  }

  function isSystemPipSupported() {
    const video = el['pip-video'];
    if (!video) return false;
    const safariPip =
      typeof video.webkitSupportsPresentationMode === 'function' &&
      video.webkitSupportsPresentationMode('picture-in-picture');
    const stdPip =
      Boolean(document.pictureInPictureEnabled) &&
      typeof video.requestPictureInPicture === 'function';
    return safariPip || stdPip;
  }

  function isInSystemPip() {
    const video = el['pip-video'];
    if (!video) return false;
    if (document.pictureInPictureElement === video) return true;
    if (video.webkitPresentationMode === 'picture-in-picture') return true;
    return false;
  }

  function drawPipRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function drawPipCanvasFrame() {
    const canvas = el['pip-canvas'];
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const online = getOnlinePeerCount();
    const totalPeers = state.roomId ? online + 1 : 0;
    const activeFile = state.messages.find(
      (m) => m.kind === 'file' && !m.complete && !m.failed
    );

    const statusColor =
      state.statusKind === 'connected'
        ? '#9EE822'
        : state.statusKind === 'working'
        ? '#F59E0B'
        : state.statusKind === 'error'
        ? '#EF4444'
        : '#71717A';

    const statusBadge =
      state.statusKind === 'connected'
        ? 'LIVE'
        : state.statusKind === 'working'
        ? 'SYNCING'
        : state.statusKind === 'error'
        ? 'ALERT'
        : 'STANDBY';

    // Pitch-black background
    ctx.fillStyle = '#070709';
    ctx.fillRect(0, 0, w, h);

    // Subtle elevated card frame
    drawPipRoundedRect(ctx, 10, 10, w - 20, h - 20, 14);
    ctx.fillStyle = '#111116';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Top row: Brand + Status pill
    ctx.fillStyle = '#9EE822';
    ctx.beginPath();
    ctx.arc(28, 34, 4.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 13px system-ui, -apple-system, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText('LANBRIDGE', 40, 34);

    // Status pill
    ctx.font = '700 10px system-ui, -apple-system, sans-serif';
    const badgeW = Math.max(58, ctx.measureText(statusBadge).width + 22);
    drawPipRoundedRect(ctx, w - 24 - badgeW, 23, badgeW, 22, 11);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.fill();
    ctx.fillStyle = statusColor;
    ctx.beginPath();
    ctx.arc(w - 24 - badgeW + 10, 34, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#E4E4E7';
    ctx.textAlign = 'right';
    ctx.fillText(statusBadge, w - 32, 34);

    // Center: Room ID & Peer Count
    ctx.textAlign = 'left';
    ctx.fillStyle = '#F4F4F5';
    ctx.font = '700 20px system-ui, -apple-system, sans-serif';
    const roomLabel = state.roomId || 'No Active Room';
    ctx.fillText(roomLabel.length > 18 ? `${roomLabel.slice(0, 17)}…` : roomLabel, 24, 78);

    ctx.fillStyle = '#A1A1AA';
    ctx.font = '500 13px system-ui, -apple-system, sans-serif';
    const peerLabel = state.roomId
      ? `${totalPeers} peer${totalPeers === 1 ? '' : 's'} online · Wi-Fi mesh`
      : 'Open or join a room to connect';
    ctx.fillText(peerLabel, 24, 102);

    // Optional file progress bar
    if (activeFile) {
      const pct = Math.max(0, Math.min(1, (activeFile.receivedBytes || activeFile.sentBytes || 0) / Math.max(1, activeFile.size || 1)));
      drawPipRoundedRect(ctx, 24, 118, w - 48, 8, 4);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.1)';
      ctx.fill();
      if (pct > 0) {
        drawPipRoundedRect(ctx, 24, 118, Math.max(8, (w - 48) * pct), 8, 4);
        ctx.fillStyle = '#9EE822';
        ctx.fill();
      }
      ctx.fillStyle = '#9EE822';
      ctx.font = '600 10px system-ui, -apple-system, sans-serif';
      ctx.fillText(`${Math.round(pct * 100)}% transferring`, 24, 136);
    }

    // Footer: Clock + Keep-alive indicator (ensures changing frames every tick)
    const nowStr = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    ctx.fillStyle = '#71717A';
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(nowStr, 24, h - 26);

    ctx.textAlign = 'right';
    ctx.fillStyle = state.prefs.keepAliveAudio && state.keepAliveAudioEl && !state.keepAliveAudioEl.paused
      ? '#9EE822'
      : '#A1A1AA';
    ctx.fillText(
      state.prefs.keepAliveAudio ? 'KEEP-ALIVE ON' : 'HUD ACTIVE',
      w - 24,
      h - 26
    );
  }

  function startPipDrawLoop() {
    drawPipCanvasFrame();
    if (state.pipDrawTimer) return;
    state.pipDrawTimer = setInterval(drawPipCanvasFrame, 1000);
  }

  function stopPipDrawLoop() {
    if (state.pipDrawTimer) {
      clearInterval(state.pipDrawTimer);
      state.pipDrawTimer = null;
    }
  }

  function ensurePipStreamReady() {
    const canvas = el['pip-canvas'];
    const video = el['pip-video'];
    if (!canvas || !video) return false;

    startPipDrawLoop();

    if (!state.pipStream && typeof canvas.captureStream === 'function') {
      try {
        state.pipStream = canvas.captureStream(4);
        video.srcObject = state.pipStream;
      } catch (_err) {
        return false;
      }
    }

    if (video.paused && video.srcObject) {
      video.play().catch(() => {});
    }
    return Boolean(video.srcObject);
  }

  function syncMiniplayerUi() {
    const pipActive = isInSystemPip();
    state.pipActive = pipActive;

    const dock = el['keepalive-miniplayer'];
    if (dock) {
      dock.hidden = !state.miniplayerOpen;
      dock.classList.toggle('is-pip-active', pipActive);
    }

    if (el['miniplayer-room-label']) {
      el['miniplayer-room-label'].textContent = state.roomId || 'LanBridge';
    }
    if (el['miniplayer-status-label']) {
      const online = getOnlinePeerCount();
      if (!state.roomId) {
        el['miniplayer-status-label'].textContent = 'Standby';
      } else if (online > 0) {
        el['miniplayer-status-label'].textContent = `${online + 1} live · ${pipActive ? 'PiP on' : 'Ready'}`;
      } else {
        el['miniplayer-status-label'].textContent = pipActive ? 'Syncing · PiP on' : 'Syncing…';
      }
    }

    if (el['btn-pip-toggle']) {
      el['btn-pip-toggle'].textContent = pipActive ? 'Exit PiP' : 'Float';
    }
    if (el['btn-header-pip']) {
      el['btn-header-pip'].classList.toggle('is-active', pipActive || state.miniplayerOpen);
    }
    if (el['btn-header-pip-label']) {
      el['btn-header-pip-label'].textContent = pipActive ? 'PiP On' : 'PiP';
    }
    if (el['btn-settings-pip']) {
      el['btn-settings-pip'].textContent = state.miniplayerOpen
        ? 'Hide Floating Miniplayer'
        : 'Open Floating Miniplayer';
    }
  }

  function showMiniplayer({ withKeepAlive = true } = {}) {
    state.miniplayerOpen = true;
    syncMiniplayerUi();
    ensurePipStreamReady();
    if (withKeepAlive) {
      startKeepAliveHeartbeat();
      startKeepAliveAudio();
    }
    syncMiniplayerUi();
  }

  async function exitSystemPipIfActive() {
    const video = el['pip-video'];
    try {
      if (document.pictureInPictureElement && typeof document.exitPictureInPicture === 'function') {
        await document.exitPictureInPicture();
      } else if (
        video &&
        video.webkitPresentationMode === 'picture-in-picture' &&
        typeof video.webkitSetPresentationMode === 'function'
      ) {
        video.webkitSetPresentationMode('inline');
      }
    } catch (_err) {
      // Ignore
    }
    state.pipActive = false;
  }

  async function hideMiniplayer({ forceExitPip = true } = {}) {
    if (forceExitPip && isInSystemPip()) {
      await exitSystemPipIfActive();
    }
    state.miniplayerOpen = false;
    if (!isInSystemPip()) {
      stopKeepAliveAudio();
      stopKeepAliveHeartbeat();
      if (!state.roomId) stopPipDrawLoop();
    }
    syncMiniplayerUi();
  }

  async function toggleSystemPip() {
    const video = el['pip-video'];
    if (!video) return;

    if (isInSystemPip()) {
      await exitSystemPipIfActive();
      syncMiniplayerUi();
      showToast('Picture-in-Picture closed');
      return;
    }

    showMiniplayer({ withKeepAlive: true });

    if (!isSystemPipSupported()) {
      showToast('Floating miniplayer active (system PiP unavailable in this browser)');
      return;
    }

    try {
      if (video.paused && video.srcObject) {
        video.play().catch(() => {});
      }
      if (
        typeof video.webkitSetPresentationMode === 'function' &&
        video.webkitSupportsPresentationMode('picture-in-picture')
      ) {
        video.webkitSetPresentationMode('picture-in-picture');
        state.pipActive = true;
        syncMiniplayerUi();
        showToast('Miniplayer floating over apps');
        return;
      }
      if (typeof video.requestPictureInPicture === 'function') {
        if (video.readyState < 2 && video.srcObject) {
          await video.play().catch(() => {});
        }
        await video.requestPictureInPicture();
        state.pipActive = true;
        syncMiniplayerUi();
        showToast('Miniplayer floating over apps');
      }
    } catch (_err) {
      showToast('Tap Float again once preview starts, or keep miniplayer docked');
      syncMiniplayerUi();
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
  // Wake Lock & Visibility Auto-Recovery
  // ---------------------------------------------------------------------------
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      el['app-wakelock-label'].textContent = 'Unavailable';
      if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Unavailable';
      return;
    }
    try {
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      el['app-wakelock-label'].textContent = 'Screen awake';
      if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Active';
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
        el['app-wakelock-label'].textContent = 'Idle';
        if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Idle';
      });
    } catch (_err) {
      el['app-wakelock-label'].textContent = 'Manual';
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
    el['app-wakelock-label'].textContent = 'Idle';
    if (el['settings-wakelock-status']) el['settings-wakelock-status'].textContent = 'Idle';
  }

  function triggerForegroundRecovery() {
    if (!state.roomId) return;
    state.peers.forEach((slot) => {
      if (slot.dc && slot.dc.readyState === 'open') {
        try {
          slot.dc.send(JSON.stringify({ kind: 'ping', ts: Date.now() }));
        } catch (_err) {
          // Ignore
        }
      } else if (!slot.dc || slot.dc.readyState === 'closed') {
        // Drop dead socket so signaling immediately reconnects
        closePeerSlot(slot.id, true);
      }
    });
    pollSignalOnce();
  }

  function setupWakeLockVisibilityReacquire() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.roomId) {
        requestWakeLock();
        triggerForegroundRecovery();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // SDP Minification & QR Codecs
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
      r: state.roomId || '',
      p: state.selfId,
      n: state.selfName,
      i: state.selfToneIndex,
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(compactObj));
    const compressed = window.pako.deflate(jsonBytes, { level: 9 });
    return PAYLOAD_PREFIX + uint8ToBase64(compressed);
  }

  function decodeSignalPayload(rawText) {
    const cleaned = (rawText || '').replace(/\s+/g, '');
    if (!cleaned.startsWith(PAYLOAD_PREFIX)) {
      const preview = cleaned ? cleaned.slice(0, 24) : '(empty)';
      throw new Error(`Unrecognized code ("${preview}"). Expected LBR1:... or LB1:...`);
    }
    const b64 = cleaned.slice(PAYLOAD_PREFIX.length);
    const compressed = base64ToUint8(b64);
    const inflatedBytes = window.pako.inflate(compressed);
    const parsed = JSON.parse(new TextDecoder().decode(inflatedBytes));
    if (!parsed || (parsed.t !== 'O' && parsed.t !== 'A') || typeof parsed.s !== 'string') {
      throw new Error('Corrupted direct QR payload.');
    }
    return {
      type: parsed.t === 'O' ? 'offer' : 'answer',
      sdp: parsed.s,
      roomId: parsed.r || '',
      peerId: parsed.p || '',
      peerName: parsed.n || 'Peer',
      toneIndex: typeof parsed.i === 'number' ? parsed.i : 0,
    };
  }

  function parseRoomCodeInput(rawText) {
    const cleaned = (rawText || '').trim();
    if (!cleaned) return null;
    if (cleaned.startsWith(ROOM_PREFIX)) {
      const roomId = cleaned.slice(ROOM_PREFIX.length).trim().toUpperCase();
      return /^RM-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(roomId) ? roomId : roomId || null;
    }
    if (/^RM-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(cleaned)) {
      return cleaned.toUpperCase();
    }
    return null;
  }

  function inspectLocalCandidates(sdp) {
    const lines = sdp.split(/\r?\n/);
    let hostCount = 0;
    let mdnsCount = 0;
    let ipv4Count = 0;
    lines.forEach((line) => {
      if (line.startsWith('a=candidate:')) {
        hostCount++;
        if (line.includes('.local')) mdnsCount++;
        else if (/\b\d{1,3}(\.\d{1,3}){3}\b/.test(line)) ipv4Count++;
      }
    });
    return { hostCount, mdnsCount, ipv4Count };
  }

  // ---------------------------------------------------------------------------
  // QR Rendering, Camera Scanning & Image File Decoding
  // ---------------------------------------------------------------------------
  function renderQrToCanvas(canvas, text) {
    const qr = window.qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();

    const moduleCount = qr.getModuleCount();
    const quietZone = 5;
    const totalModules = moduleCount + quietZone * 2;
    const targetPx = 560;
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
    if (decoded.data && decoded.data.length > 0) return decoded.data;
    if (decoded.binaryData && decoded.binaryData.length > 0) {
      try {
        return new TextDecoder().decode(new Uint8Array(decoded.binaryData));
      } catch (_err) {
        return String.fromCharCode.apply(null, decoded.binaryData);
      }
    }
    return '';
  }

  function isSupportedQrText(text) {
    return (
      typeof text === 'string' &&
      (text.startsWith(ROOM_PREFIX) || text.startsWith(PAYLOAD_PREFIX))
    );
  }

  async function primeCameraPermissionForLocalIPs() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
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
      statusEl.textContent = 'Camera unavailable. Use Upload QR or Enter Code.';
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
      statusEl.textContent = 'Point camera at QR code...';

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

          if (isSupportedQrText(text)) {
            stopCameraScanner();
            onDecoded(text);
            return;
          }
        }

        state.scanRafId = requestAnimationFrame(scanFrame);
      };

      state.scanRafId = requestAnimationFrame(scanFrame);
    } catch (err) {
      statusEl.textContent = `Camera unavailable (${err.name || 'denied'}). Upload QR or Enter Code.`;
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

            if (isSupportedQrText(text)) {
              URL.revokeObjectURL(objectUrl);
              resolve(text);
              return;
            }
          }

          URL.revokeObjectURL(objectUrl);
          reject(new Error('No LanBridge QR code found in that image.'));
        } catch (err) {
          URL.revokeObjectURL(objectUrl);
          reject(err);
        }
      };

      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Could not load selected image.'));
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
  // WebRTC Helpers & Crash-Proof Buffer Handling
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
      // Ignore if unsupported prior to open
    }
  }

  function waitForBufferLow(channel, targetBytes = FILE_BUFFER_LOW_WATER) {
    return new Promise((resolve) => {
      if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= targetBytes) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(safety);
        channel.removeEventListener('bufferedamountlow', onLow);
        resolve();
      };
      const onLow = () => {
        if (channel.bufferedAmount <= targetBytes) done();
      };
      channel.addEventListener('bufferedamountlow', onLow);
      const poll = setInterval(() => {
        if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= targetBytes) {
          done();
        }
      }, 25);
      // Safety unblock in case close event fires cleanly
      const safety = setTimeout(done, 15000);
    });
  }

  async function safeSendBinary(channel, packetBuffer) {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (!channel || channel.readyState !== 'open') {
        throw new Error('DataChannel closed');
      }
      if (channel.bufferedAmount > FILE_BUFFER_HIGH_WATER) {
        await waitForBufferLow(channel, FILE_BUFFER_LOW_WATER);
      }
      if (channel.readyState !== 'open') {
        throw new Error('DataChannel closed');
      }
      try {
        channel.send(packetBuffer);
        return;
      } catch (_err) {
        // Safari throws OperationError when send queue spikes; yield and retry
        await waitForBufferLow(channel, FILE_BUFFER_LOW_WATER);
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
    throw new Error('Send buffer saturated');
  }

  function safeSendJson(channel, obj) {
    if (!channel || channel.readyState !== 'open') return false;
    try {
      channel.send(JSON.stringify(obj));
      return true;
    } catch (_err) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Signaling Layer (/api/signal/* + BroadcastChannel) for Auto-Reconnect Mesh
  // ---------------------------------------------------------------------------
  function stopSignalingLoops() {
    if (state.signalPollTimer) {
      clearTimeout(state.signalPollTimer);
      state.signalPollTimer = null;
    }
    if (state.signalBroadcastChannel) {
      try {
        state.signalBroadcastChannel.close();
      } catch (_err) {
        // Ignore
      }
      state.signalBroadcastChannel = null;
    }
  }

  function sendSignalToPeer(toId, payload) {
    if (!state.roomId || !toId) return;
    if (state.signalBroadcastChannel) {
      try {
        state.signalBroadcastChannel.postMessage({
          type: 'signal',
          roomId: state.roomId,
          fromId: state.selfId,
          fromName: state.selfName,
          toId,
          payload,
        });
      } catch (_err) {
        // Ignore
      }
    }

    // Relay over HTTP signaling if reachable
    fetch('/api/signal/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: state.roomId,
        fromId: state.selfId,
        fromName: state.selfName,
        toId,
        payload,
      }),
    }).catch(() => {});

    // Also relay via any connected peer's DataChannel if present (mesh bridge)
    state.peers.forEach((viaSlot) => {
      if (viaSlot.connected && viaSlot.dc && viaSlot.dc.readyState === 'open' && viaSlot.id !== toId) {
        safeSendJson(viaSlot.dc, {
          kind: 'mesh-signal',
          toId,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
          payload,
        });
      }
    });
  }

  function startSignalingForRoom(roomId) {
    stopSignalingLoops();
    if (!roomId) return;

    // 1) Local same-device multi-tab discovery
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel(`lanbridge-mesh-${roomId}`);
        state.signalBroadcastChannel = bc;
        bc.onmessage = (evt) => {
          const msg = evt.data || {};
          if (!msg || msg.roomId !== state.roomId || msg.fromId === state.selfId) return;
          if (msg.type === 'presence') {
            ensureKnownPeer(msg.fromId, msg.fromName, msg.toneIndex);
            maybeConnectToMeshPeer(msg.fromId, msg.fromName, msg.toneIndex);
          } else if (msg.type === 'signal' && msg.toId === state.selfId) {
            handleIncomingMeshSignal(msg.fromId, msg.fromName, msg.toneIndex, msg.payload);
          }
        };
        bc.postMessage({
          type: 'presence',
          roomId,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
        });
      } catch (_err) {
        // Ignore
      }
    }

    // 2) HTTP /api/signal polling (resilient when offline)
    joinHttpRoomSignal(roomId);
    scheduleNextSignalPoll(SIGNAL_POLL_FAST_MS);
  }

  async function joinHttpRoomSignal(roomId) {
    try {
      const res = await fetch('/api/signal/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId,
          peerId: state.selfId,
          name: state.selfName,
          toneIndex: state.selfToneIndex,
        }),
      });
      if (!res.ok) return;
      state.serverSignalingAvailable = true;
      const data = await res.json();
      if (Array.isArray(data.peers)) {
        reconcileDiscoveredPeers(data.peers);
      }
    } catch (_err) {
      state.serverSignalingAvailable = false;
    }
  }

  function scheduleNextSignalPoll(delayMs) {
    if (state.signalPollTimer) clearTimeout(state.signalPollTimer);
    if (!state.roomId) return;
    state.signalPollTimer = setTimeout(() => {
      pollSignalOnce();
    }, delayMs);
  }

  async function pollSignalOnce() {
    if (!state.roomId || state.signalPollBusy) return;
    state.signalPollBusy = true;

    if (state.signalBroadcastChannel) {
      try {
        state.signalBroadcastChannel.postMessage({
          type: 'presence',
          roomId: state.roomId,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
        });
      } catch (_err) {
        // Ignore
      }
    }

    try {
      const qs = new URLSearchParams({
        roomId: state.roomId,
        peerId: state.selfId,
        name: state.selfName,
      });
      const res = await fetch(`/api/signal/poll?${qs.toString()}`);
      if (res.ok) {
        state.serverSignalingAvailable = true;
        const data = await res.json();
        if (Array.isArray(data.messages)) {
          for (let i = 0; i < data.messages.length; i++) {
            const m = data.messages[i];
            if (m.fromId && m.fromId !== state.selfId) {
              await handleIncomingMeshSignal(m.fromId, m.fromName, 0, m.payload);
            }
          }
        }
        if (Array.isArray(data.peers)) {
          reconcileDiscoveredPeers(data.peers);
        }
      }
    } catch (_err) {
      state.serverSignalingAvailable = false;
    } finally {
      state.signalPollBusy = false;
      const online = getOnlinePeerCount();
      const nextDelay = online === 0 ? SIGNAL_POLL_FAST_MS : SIGNAL_POLL_IDLE_MS;
      scheduleNextSignalPoll(nextDelay);
    }
  }

  function reconcileDiscoveredPeers(peersList) {
    for (let i = 0; i < peersList.length; i++) {
      const p = peersList[i];
      const pid = p.peerId || p.id;
      if (!pid || pid === state.selfId) continue;
      ensureKnownPeer(pid, p.name || 'Peer', typeof p.toneIndex === 'number' ? p.toneIndex : 0);
      maybeConnectToMeshPeer(pid, p.name || 'Peer', typeof p.toneIndex === 'number' ? p.toneIndex : 0);
    }
  }

  // ---------------------------------------------------------------------------
  // Equal-Peer WebRTC Mesh Management
  // ---------------------------------------------------------------------------
  function ensureKnownPeer(peerId, name, toneIndex) {
    if (!peerId || peerId === state.selfId) return null;
    let info = state.knownPeers.get(peerId);
    if (!info) {
      info = {
        id: peerId,
        name: name || 'Peer',
        toneIndex: typeof toneIndex === 'number' ? toneIndex : 0,
        connected: false,
      };
      state.knownPeers.set(peerId, info);
      persistRoomState();
    } else {
      if (name && name !== 'Peer') info.name = name;
      if (typeof toneIndex === 'number') info.toneIndex = toneIndex;
    }
    return info;
  }

  function getOnlinePeerCount() {
    let count = 0;
    state.peers.forEach((slot) => {
      if (slot.connected && slot.dc && slot.dc.readyState === 'open') count++;
    });
    return count;
  }

  function refreshConnectionStatus() {
    if (!state.roomId) {
      setStatus(STATUS.IDLE, 'neutral');
      return;
    }
    const online = getOnlinePeerCount();
    if (online > 0) {
      setStatus(`${online + 1} peers connected · Wi-Fi Mesh`, 'connected');
    } else if (state.messages.length > 0) {
      setStatus(STATUS.SAVED_OFFLINE, 'working');
    } else {
      setStatus(STATUS.WAITING_SCAN, 'working');
    }
  }

  function closePeerSlot(peerId, suppressNotice = false) {
    const slot = state.peers.get(peerId);
    if (!slot) return;
    const wasConnected = slot.connected;
    slot.connected = false;
    state.peers.delete(peerId);

    // Fail any partial incoming file transfers cleanly instead of hanging
    slot.incomingFiles.forEach((rec) => {
      if (rec.msg && !rec.msg.complete) {
        rec.msg.failed = true;
        persistMessageRecord(rec.msg);
      }
      idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
    });
    slot.incomingFiles.clear();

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

    const kp = state.knownPeers.get(peerId);
    if (kp) kp.connected = false;

    updateRosterUi();
    updateConversationHeader();
    refreshConnectionStatus();

    if (wasConnected && !suppressNotice) {
      appendSystemNotice(`${slot.name} went offline.`);
      renderMessages();
    }
  }

  function createMeshPeerSlot(peerId, name, toneIndex) {
    const existing = state.peers.get(peerId);
    if (existing) {
      if (name) existing.name = name;
      return existing;
    }

    const kp = ensureKnownPeer(peerId, name, toneIndex);
    const pc = new RTCPeerConnection({ iceServers: [] });
    const polite = state.selfId > peerId;

    const slot = {
      id: peerId,
      name: (kp && kp.name) || name || 'Peer',
      toneIndex: (kp && kp.toneIndex) || toneIndex || 0,
      pc,
      dc: null,
      connected: false,
      makingOffer: false,
      ignoreOffer: false,
      polite,
      nextOutSeq: 1,
      incomingFiles: new Map(),
      createdAt: Date.now(),
    };

    state.peers.set(peerId, slot);

    pc.onicecandidate = (evt) => {
      if (evt.candidate) {
        sendSignalToPeer(peerId, { kind: 'ice', candidate: evt.candidate.toJSON() });
      }
    };

    pc.onnegotiationneeded = async () => {
      if (slot.polite) return; // Non-polite peer leads offer creation to avoid glare
      try {
        slot.makingOffer = true;
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendSignalToPeer(peerId, {
          kind: 'sdp',
          description: pc.localDescription.toJSON(),
          name: state.selfName,
          toneIndex: state.selfToneIndex,
        });
      } catch (_err) {
        // Ignore transient negotiation errors
      } finally {
        slot.makingOffer = false;
      }
    };

    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === 'connected' || s === 'completed') {
        refreshConnectionStatus();
      } else if (s === 'failed' || s === 'closed') {
        closePeerSlot(peerId, false);
      }
    };

    pc.ondatachannel = (evt) => {
      if (evt.channel) {
        wireMeshDataChannel(slot, evt.channel);
      }
    };

    return slot;
  }

  function maybeConnectToMeshPeer(peerId, name, toneIndex) {
    if (!state.roomId || !peerId || peerId === state.selfId) return;
    const existing = state.peers.get(peerId);
    if (existing) {
      if (existing.connected) return;
      // Expire stuck connecting slots after 14s so reconnect retries cleanly
      if (Date.now() - existing.createdAt < 14000) return;
      closePeerSlot(peerId, true);
    }

    const slot = createMeshPeerSlot(peerId, name, toneIndex);
    // Deterministic initiator creates the DataChannel
    if (state.selfId < peerId && !slot.dc) {
      const dc = slot.pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true });
      wireMeshDataChannel(slot, dc);
    }
  }

  async function handleIncomingMeshSignal(fromId, fromName, toneIndex, payload) {
    if (!state.roomId || !fromId || fromId === state.selfId || !payload) return;

    let slot = state.peers.get(fromId);
    if (!slot || slot.pc.signalingState === 'closed') {
      slot = createMeshPeerSlot(fromId, fromName, toneIndex);
    }
    if (payload.name) slot.name = payload.name;
    ensureKnownPeer(fromId, slot.name, typeof payload.toneIndex === 'number' ? payload.toneIndex : slot.toneIndex);

    const pc = slot.pc;

    try {
      if (payload.kind === 'sdp' && payload.description) {
        const desc = payload.description;
        const offerCollision =
          desc.type === 'offer' && (slot.makingOffer || pc.signalingState !== 'stable');
        slot.ignoreOffer = !slot.polite && offerCollision;
        if (slot.ignoreOffer) return;

        if (offerCollision) {
          await Promise.all([
            pc.setLocalDescription({ type: 'rollback' }).catch(() => {}),
            pc.setRemoteDescription(new RTCSessionDescription(desc)),
          ]);
        } else {
          await pc.setRemoteDescription(new RTCSessionDescription(desc));
        }

        if (desc.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendSignalToPeer(fromId, {
            kind: 'sdp',
            description: pc.localDescription.toJSON(),
            name: state.selfName,
            toneIndex: state.selfToneIndex,
          });
        }
      } else if (payload.kind === 'ice' && payload.candidate) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } catch (err) {
          if (!slot.ignoreOffer) {
            // Ignore benign out-of-order candidate before remote description
          }
        }
      }
    } catch (_err) {
      // If peer connection became invalid, allow cleanup on next poll
    }
  }

  function buildActivePeerList() {
    const list = [
      {
        id: state.selfId,
        name: state.selfName,
        toneIndex: state.selfToneIndex,
      },
    ];
    state.peers.forEach((slot) => {
      if (slot.connected) {
        list.push({ id: slot.id, name: slot.name, toneIndex: slot.toneIndex });
      }
    });
    return list;
  }

  function wireMeshDataChannel(slot, dc) {
    slot.dc = dc;
    configureDataChannelBuffers(dc);

    dc.onopen = () => {
      configureDataChannelBuffers(dc);
      const wasConnected = slot.connected;
      slot.connected = true;
      state.peers.set(slot.id, slot);
      const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
      if (kp) kp.connected = true;

      // Send peer identity, mesh peer list, and recent message UIDs for catch-up
      safeSendJson(dc, {
        kind: 'peer-hello',
        peerId: state.selfId,
        name: state.selfName,
        toneIndex: state.selfToneIndex,
        roomId: state.roomId,
      });

      safeSendJson(dc, {
        kind: 'peer-list',
        peers: buildActivePeerList(),
      });

      const recentUids = state.messages
        .filter((m) => m.direction !== 'system' && m.kind !== 'file' && m.uid)
        .slice(-200)
        .map((m) => m.uid);
      safeSendJson(dc, {
        kind: 'history-digest',
        uids: recentUids,
      });

      refreshConnectionStatus();
      updateRosterUi();
      updateConversationHeader();

      if (!wasConnected) {
        showToast(`${slot.name} connected`);
      }
    };

    dc.onmessage = (evt) => {
      if (evt.data instanceof ArrayBuffer || ArrayBuffer.isView(evt.data)) {
        const buffer = evt.data instanceof ArrayBuffer ? evt.data : evt.data.buffer;
        if (buffer.byteLength < 4) return;
        const seq = new DataView(buffer).getUint32(0, false);
        const payload = new Uint8Array(buffer, 4);
        handleIncomingFileChunk(slot, seq, payload);
        return;
      }

      let packet;
      try {
        packet = JSON.parse(evt.data);
      } catch (_err) {
        return;
      }

      if (packet.kind === 'ping') {
        safeSendJson(dc, { kind: 'pong', ts: packet.ts || Date.now() });
        return;
      }

      if (packet.kind === 'pong') {
        refreshConnectionStatus();
        return;
      }

      if (packet.kind === 'peer-hello') {
        if (packet.name) slot.name = packet.name;
        if (typeof packet.toneIndex === 'number') slot.toneIndex = packet.toneIndex;
        ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
        updateRosterUi();
        updateConversationHeader();
        return;
      }

      if (packet.kind === 'peer-list' && Array.isArray(packet.peers)) {
        reconcileDiscoveredPeers(packet.peers);
        return;
      }

      if (packet.kind === 'mesh-signal') {
        if (packet.toId === state.selfId && packet.fromId) {
          handleIncomingMeshSignal(
            packet.fromId,
            packet.fromName || 'Peer',
            packet.toneIndex || 0,
            packet.payload
          );
        } else if (packet.toId) {
          const targetSlot = state.peers.get(packet.toId);
          if (targetSlot && targetSlot.connected && targetSlot.dc && targetSlot.dc.readyState === 'open') {
            safeSendJson(targetSlot.dc, packet);
          }
        }
        return;
      }

      if (packet.kind === 'history-digest' && Array.isArray(packet.uids)) {
        const peerHas = new Set(packet.uids);
        const missing = state.messages
          .filter(
            (m) =>
              m.direction !== 'system' &&
              m.kind !== 'file' &&
              m.uid &&
              !peerHas.has(m.uid) &&
              (m.targetId === 'all' || !m.targetId || m.targetId === slot.id || m.fromId === slot.id)
          )
          .slice(-80)
          .map((m) => ({
            uid: m.uid,
            kind: m.kind,
            fromId: m.fromId,
            fromName: m.fromName,
            toneIndex: m.toneIndex,
            targetId: m.targetId || 'all',
            body: m.body,
            ts: m.timestamp,
            bytes: m.bytes,
          }));
        if (missing.length > 0) {
          safeSendJson(dc, { kind: 'history-patch', items: missing });
        }
        return;
      }

      if (packet.kind === 'history-patch' && Array.isArray(packet.items)) {
        let added = 0;
        packet.items.forEach((item) => {
          if (!item || !item.uid || state.messageUids.has(item.uid)) return;
          if (item.targetId && item.targetId !== 'all' && item.targetId !== state.selfId && item.fromId !== state.selfId) {
            return;
          }
          const dir = item.fromId === state.selfId ? 'out' : 'in';
          insertMessageObject(
            {
              uid: item.uid,
              direction: dir,
              kind: item.kind === 'json' ? 'json' : 'text',
              fromId: item.fromId || slot.id,
              fromName: item.fromName || slot.name,
              toneIndex: typeof item.toneIndex === 'number' ? item.toneIndex : slot.toneIndex,
              targetId: item.targetId || 'all',
              body: item.body,
              timestamp: item.ts || Date.now(),
              bytes: item.bytes || 0,
            },
            { skipRender: true, persist: true }
          );
          added++;
        });
        if (added > 0) {
          state.messages.sort((a, b) => a.timestamp - b.timestamp);
          renderMessages();
        }
        return;
      }

      if (packet.kind === 'file-start') {
        handleIncomingFileStart(slot, packet);
        return;
      }

      if (packet.kind === 'file-end') {
        handleIncomingFileEnd(slot, packet);
        return;
      }

      if (packet.kind === 'text' || packet.kind === 'json') {
        addMessage({
          uid: packet.uid || `${slot.id}-${packet.ts || Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          direction: 'in',
          kind: packet.kind,
          fromId: packet.fromId || slot.id,
          fromName: packet.fromName || slot.name,
          toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : slot.toneIndex,
          targetId: packet.targetId || 'all',
          body: packet.body,
          timestamp: packet.ts || Date.now(),
          bytes: evt.data.length,
        });
      }
    };

    dc.onclose = () => {
      closePeerSlot(slot.id, false);
    };

    dc.onerror = () => {
      closePeerSlot(slot.id, false);
    };
  }

  // ---------------------------------------------------------------------------
  // Room Lifecycle (Create, Join Static Room, Auto-Restore on Open)
  // ---------------------------------------------------------------------------
  async function enterRoom(roomId, options = {}) {
    if (!roomId) return;

    // Close existing transient connections without wiping room if switching
    if (state.roomId && state.roomId !== roomId) {
      closeAllPeerConnections();
    }

    state.roomId = roomId;
    state.activeTarget = 'all';
    state.streamFilter = 'all';
    state.messages = [];
    state.messageUids.clear();
    state.knownPeers.clear();
    revokePreviewUrls();

    // Load saved room state & messages from IndexedDB
    const savedRoom = await idbGet('rooms', roomId);
    if (savedRoom && Array.isArray(savedRoom.knownPeers)) {
      savedRoom.knownPeers.forEach((p) => {
        if (p && p.id && p.id !== state.selfId) {
          state.knownPeers.set(p.id, {
            id: p.id,
            name: p.name || 'Peer',
            toneIndex: typeof p.toneIndex === 'number' ? p.toneIndex : 0,
            connected: false,
          });
        }
      });
    }

    const savedMsgs = await idbGetAllByIndex('messages', 'by_room', roomId);
    savedMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    for (let i = 0; i < savedMsgs.length; i++) {
      const m = savedMsgs[i];
      if (!m || !m.uid) continue;
      // If a file transfer was interrupted when app closed previously, mark failed
      if (m.kind === 'file' && !m.complete && !m.failed) {
        m.failed = true;
        await idbPut('messages', m);
      }
      insertMessageObject(m, { skipRender: true, persist: false });

      // Generate lightweight preview URLs only for modest saved images
      if (m.kind === 'file' && m.complete && m.mime && m.mime.startsWith('image/') && (m.size || 0) <= MAX_INLINE_PREVIEW_BYTES) {
        const fileRec = await idbGet('files', m.uid);
        if (fileRec && fileRec.blob) {
          const url = URL.createObjectURL(fileRec.blob);
          state.previewUrls.set(m.uid, url);
          m.blobUrl = url;
        }
      }
    }

    await persistRoomState();
    syncSelfIdentityUi();
    syncRoomGateAndBanner();
    updateRosterUi();
    updateConversationHeader();
    renderMessages();
    refreshConnectionStatus();

    await requestWakeLock();
    startSignalingForRoom(roomId);
    ensurePipStreamReady();
    syncMiniplayerUi();

    if (options.showRoomScreen !== false) {
      showScreen('sync');
    }

    if (options.openQrModal) {
      openRoomInviteModal('room');
    }
  }

  async function createNewRoom() {
    const newRoomId = generateRoomId();
    await enterRoom(newRoomId, { showRoomScreen: true, openQrModal: true });
    showToast(`Created room ${newRoomId}`);
  }

  async function restoreSavedRoomOnBoot() {
    let savedRoomId = '';
    try {
      savedRoomId = localStorage.getItem(STORAGE_KEYS.ACTIVE_ROOM) || '';
    } catch (_err) {
      savedRoomId = '';
    }
    if (!savedRoomId) return;

    await enterRoom(savedRoomId, { showRoomScreen: true, openQrModal: false });
  }

  function closeAllPeerConnections() {
    stopSignalingLoops();
    Array.from(state.peers.keys()).forEach((peerId) => {
      closePeerSlot(peerId, true);
    });
    state.peers.clear();

    if (state.pendingDirectInvite) {
      try {
        if (state.pendingDirectInvite.dc) state.pendingDirectInvite.dc.close();
        if (state.pendingDirectInvite.pc) state.pendingDirectInvite.pc.close();
      } catch (_err) {
        // Ignore
      }
      state.pendingDirectInvite = null;
    }

    if (state.pendingDirectJoin) {
      try {
        if (state.pendingDirectJoin.dc) state.pendingDirectJoin.dc.close();
        if (state.pendingDirectJoin.pc) state.pendingDirectJoin.pc.close();
      } catch (_err) {
        // Ignore
      }
      state.pendingDirectJoin = null;
    }
  }

  async function leaveAndForgetRoom() {
    const oldRoom = state.roomId;
    stopCameraScanner();
    closeMobileRoster();
    el['invite-modal'].hidden = true;

    if (oldRoom) {
      fetch('/api/signal/leave', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: oldRoom, peerId: state.selfId }),
      }).catch(() => {});
    }

    closeAllPeerConnections();
    state.roomId = null;
    state.knownPeers.clear();
    state.activeTarget = 'all';
    state.streamFilter = 'all';
    state.messages = [];
    state.messageUids.clear();
    state.outgoingFileQueue = [];
    state.isSendingFile = false;
    revokePreviewUrls();

    try {
      localStorage.removeItem(STORAGE_KEYS.ACTIVE_ROOM);
    } catch (_err) {
      // Ignore
    }

    await hideMiniplayer({ forceExitPip: true });
    stopPipDrawLoop();
    syncSelfIdentityUi();
    syncRoomGateAndBanner();
    releaseWakeLock();
    setStatus(STATUS.IDLE, 'neutral');
    showScreen('home');
    renderMessages();
  }

  // ---------------------------------------------------------------------------
  // Room Invite Modal: Permanent Static Room QR + Offline Direct QR Fallback
  // ---------------------------------------------------------------------------
  function setInviteMode(mode) {
    state.inviteMode = mode;
    el['btn-invite-mode-room'].classList.toggle('is-active', mode === 'room');
    el['btn-invite-mode-direct'].classList.toggle('is-active', mode === 'direct');
    el['invite-mode-room'].hidden = mode !== 'room';
    el['invite-mode-direct'].hidden = mode !== 'direct';

    if (mode === 'room') {
      stopCameraScanner();
      renderStaticRoomQr();
    } else {
      startDirectOfferPreparation();
    }
  }

  function renderStaticRoomQr() {
    if (!state.roomId) return;
    const roomPayload = `${ROOM_PREFIX}${state.roomId}`;
    renderQrToCanvas(el['room-qr-canvas'], roomPayload);
    el['room-code-text'].value = state.roomId;
    el['room-qr-meta'].textContent = `${roomPayload} · Same QR anytime`;
  }

  function openRoomInviteModal(defaultMode = 'room') {
    if (!state.roomId) {
      createNewRoom();
      return;
    }
    el['invite-modal'].hidden = false;
    setInviteMode(defaultMode);
  }

  function closeInviteModal() {
    stopCameraScanner();
    if (state.pendingDirectInvite) {
      const p = state.pendingDirectInvite;
      state.pendingDirectInvite = null;
      try {
        if (p.dc) p.dc.close();
        if (p.pc) p.pc.close();
      } catch (_err) {
        // Ignore
      }
    }
    el['invite-modal'].hidden = true;
    refreshConnectionStatus();
  }

  function updateInviteStepper(step) {
    const s1 = el['invite-stepper-1'];
    const s2 = el['invite-stepper-2'];
    const s3 = el['invite-stepper-3'];
    if (!s1 || !s2 || !s3) return;
    [s1, s2, s3].forEach((node) => node.classList.remove('is-active', 'is-done'));
    if (step === 1) s1.classList.add('is-active');
    else if (step === 2) {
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
    if (step === 1) s1.classList.add('is-active');
    else if (step === 2) {
      s1.classList.add('is-done');
      s2.classList.add('is-active');
    }
  }

  async function startDirectOfferPreparation() {
    if (state.pendingDirectInvite) {
      try {
        if (state.pendingDirectInvite.dc) state.pendingDirectInvite.dc.close();
        if (state.pendingDirectInvite.pc) state.pendingDirectInvite.pc.close();
      } catch (_err) {
        // Ignore
      }
    }

    const tempSlot = {
      tempId: `direct-${Date.now()}`,
      pc: null,
      dc: null,
      offerCode: '',
    };
    state.pendingDirectInvite = tempSlot;

    updateInviteStepper(1);
    el['invite-step-prep'].hidden = false;
    el['invite-step-qr'].hidden = true;
    el['invite-step-scan'].hidden = true;
    el['host-ice-warning'].hidden = true;
    el['host-answer-paste'].value = '';

    try {
      const cameraGranted = await primeCameraPermissionForLocalIPs();
      if (state.pendingDirectInvite !== tempSlot) return;

      const pc = new RTCPeerConnection({ iceServers: [] });
      tempSlot.pc = pc;
      const dc = pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true });
      tempSlot.dc = dc;

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc);
      if (state.pendingDirectInvite !== tempSlot) return;

      const localDesc = pc.localDescription;
      const candStats = inspectLocalCandidates(localDesc.sdp);
      const encodedOffer = encodeSignalPayload(localDesc);
      tempSlot.offerCode = encodedOffer;

      const qrInfo = renderQrToCanvas(el['host-qr-canvas'], encodedOffer);
      el['host-offer-text'].value = encodedOffer;
      el['host-qr-meta'].textContent = `${encodedOffer.length} chars · ${candStats.hostCount} candidate${candStats.hostCount === 1 ? '' : 's'} · QR v${Math.ceil((qrInfo.moduleCount - 17) / 4)}`;
      if (!cameraGranted || (candStats.ipv4Count === 0 && candStats.mdnsCount > 0)) {
        el['host-ice-warning'].hidden = false;
      }

      el['invite-step-prep'].hidden = true;
      el['invite-step-qr'].hidden = false;
      updateInviteStepper(2);
    } catch (err) {
      showToast(`Direct QR error: ${err.message}`);
      setInviteMode('room');
    }
  }

  function openHostAnswerScanner() {
    el['invite-step-qr'].hidden = true;
    el['invite-step-scan'].hidden = false;
    updateInviteStepper(3);
    startCameraScanner(el['host-scan-video'], el['host-scan-status'], applyDirectAnswerCode);
  }

  function closeHostAnswerScanner() {
    stopCameraScanner();
    el['invite-step-scan'].hidden = true;
    el['invite-step-qr'].hidden = false;
    updateInviteStepper(2);
  }

  async function applyDirectAnswerCode(rawCode) {
    const temp = state.pendingDirectInvite;
    if (!temp || !temp.pc) return;
    try {
      const answerDesc = decodeSignalPayload(rawCode);
      if (answerDesc.type !== 'answer') {
        throw new Error('Expected an Answer QR code.');
      }

      const peerId = answerDesc.peerId || `P-${randomCode(8)}`;
      const peerName = answerDesc.peerName || 'Peer';
      const toneIndex = answerDesc.toneIndex || 0;

      // Promote pending direct PC/DC into real Mesh PeerSlot
      const pc = temp.pc;
      const dc = temp.dc;
      state.pendingDirectInvite = null;

      closePeerSlot(peerId, true);
      const kp = ensureKnownPeer(peerId, peerName, toneIndex);
      const slot = {
        id: peerId,
        name: (kp && kp.name) || peerName,
        toneIndex,
        pc,
        dc,
        connected: false,
        makingOffer: false,
        ignoreOffer: false,
        polite: state.selfId > peerId,
        nextOutSeq: 1,
        incomingFiles: new Map(),
        createdAt: Date.now(),
      };
      state.peers.set(peerId, slot);
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
          closePeerSlot(peerId, false);
        }
      };
      wireMeshDataChannel(slot, dc);

      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: answerDesc.sdp }));
      el['host-scan-status'].textContent = 'Connecting directly over local Wi-Fi...';
      stopCameraScanner();
      el['invite-modal'].hidden = true;
      showToast(`Connecting to ${peerName}...`);
    } catch (err) {
      showToast(err.message);
      el['host-scan-status'].textContent = err.message;
    }
  }

  // ---------------------------------------------------------------------------
  // Join Room Flow (Supports BOTH Static Room Code LBR1:/RM- AND Offline LB1:)
  // ---------------------------------------------------------------------------
  async function startJoinFlow() {
    stopCameraScanner();
    showScreen('join');

    el['join-step-scan'].hidden = false;
    el['join-step-qr'].hidden = true;
    el['join-offer-paste'].value = '';
    updateJoinStepper(1);

    setStatus(STATUS.WAITING_SCAN, 'working');
    startCameraScanner(el['join-scan-video'], el['join-scan-status'], handleScannedOrPastedJoinInput);
  }

  async function handleScannedOrPastedJoinInput(rawInput) {
    const cleaned = (rawInput || '').trim();
    if (!cleaned) {
      showToast('Enter a Room Code or paste a QR payload.');
      return;
    }

    // Case A: Permanent Static Room QR or Room ID (LBR1:RM-XXXX-XXXX or RM-XXXX-XXXX)
    const staticRoomId = parseRoomCodeInput(cleaned);
    if (staticRoomId) {
      stopCameraScanner();
      await enterRoom(staticRoomId, { showRoomScreen: true, openQrModal: false });
      showToast(`Joined room ${staticRoomId}`);
      return;
    }

    // Case B: Direct Offline Two-Way Offer QR (LB1:...)
    try {
      setStatus(STATUS.GATHERING, 'working');
      const offerDesc = decodeSignalPayload(cleaned);
      if (offerDesc.type !== 'offer') {
        throw new Error('Expected a Room Code (LBR1:) or Direct Offer (LB1:).');
      }

      if (!state.cameraStream) {
        await primeCameraPermissionForLocalIPs();
      }

      const targetRoomId = offerDesc.roomId || generateRoomId();
      if (state.roomId !== targetRoomId) {
        await enterRoom(targetRoomId, { showRoomScreen: false, openQrModal: false });
      }

      const peerId = offerDesc.peerId || `P-${randomCode(8)}`;
      const peerName = offerDesc.peerName || 'Peer';
      const toneIndex = offerDesc.toneIndex || 0;

      const pc = new RTCPeerConnection({ iceServers: [] });
      state.pendingDirectJoin = { pc, dc: null };

      const kp = ensureKnownPeer(peerId, peerName, toneIndex);
      closePeerSlot(peerId, true);
      const slot = {
        id: peerId,
        name: (kp && kp.name) || peerName,
        toneIndex,
        pc,
        dc: null,
        connected: false,
        makingOffer: false,
        ignoreOffer: false,
        polite: state.selfId > peerId,
        nextOutSeq: 1,
        incomingFiles: new Map(),
        createdAt: Date.now(),
      };
      state.peers.set(peerId, slot);

      pc.oniceconnectionstatechange = () => {
        const s = pc.iceConnectionState;
        if (state.screen === 'join' && s === 'checking') {
          el['join-qr-meta'].textContent = 'Checking local Wi-Fi link...';
          setStatus(STATUS.CONNECTING, 'working');
        } else if (s === 'failed' || s === 'closed') {
          closePeerSlot(peerId, false);
        }
      };

      pc.ondatachannel = (evt) => {
        if (evt.channel) {
          state.pendingDirectJoin = null;
          wireMeshDataChannel(slot, evt.channel);
          const origOnOpen = evt.channel.onopen;
          evt.channel.onopen = () => {
            if (origOnOpen) origOnOpen();
            showScreen('sync');
          };
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: offerDesc.sdp }));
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

  // ---------------------------------------------------------------------------
  // Incoming & Outgoing Disk-Backed File Transfers (Large File Crash Fix)
  // ---------------------------------------------------------------------------
  function scheduleFileProgressUpdate(msg) {
    if (!msg || !msg.id) return;
    if (state.progressThrottleTimers.has(msg.id)) return;
    const timer = setTimeout(() => {
      state.progressThrottleTimers.delete(msg.id);
      updateFileProgressInDom(msg);
    }, 120);
    state.progressThrottleTimers.set(msg.id, timer);
  }

  function handleIncomingFileStart(fromSlot, packet) {
    const ts = packet.ts || Date.now();
    const uid = packet.uid || `file-${fromSlot.id}-${packet.seq}-${ts}`;
    if (state.messageUids.has(uid)) return;

    const msg = addMessage({
      uid,
      direction: 'in',
      kind: 'file',
      fromId: packet.fromId || fromSlot.id,
      fromName: packet.fromName || fromSlot.name,
      toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : fromSlot.toneIndex,
      targetId: packet.targetId || 'all',
      name: packet.name || 'received-file',
      mime: packet.mime || 'application/octet-stream',
      size: Number(packet.size) || 0,
      transferred: 0,
      complete: false,
      failed: false,
      blobUrl: null,
      timestamp: ts,
      bytes: Number(packet.size) || 0,
    });

    const transferKey = `${fromSlot.id}:${packet.seq}:${ts}`;
    fromSlot.incomingFiles.set(packet.seq, {
      msg,
      transferKey,
      chunkIndex: 0,
      bufferBatch: [],
      flushPromise: Promise.resolve(),
    });
  }

  function handleIncomingFileChunk(fromSlot, seq, payload) {
    const rec = fromSlot.incomingFiles.get(seq);
    if (!rec || rec.msg.failed) return;

    // Copy slice out of shared WebRTC receive buffer so batch stays detached cleanly
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    const idx = rec.chunkIndex++;
    rec.bufferBatch.push({
      id: `${rec.transferKey}:${idx}`,
      transferKey: rec.transferKey,
      idx,
      data: copy.buffer,
    });

    rec.msg.transferred += payload.byteLength;
    scheduleFileProgressUpdate(rec.msg);

    if (rec.bufferBatch.length >= CHUNK_FLUSH_BATCH) {
      const batchToWrite = rec.bufferBatch.splice(0, rec.bufferBatch.length);
      rec.flushPromise = rec.flushPromise.then(() => idbPutBatch('chunks', batchToWrite));
    }
  }

  async function handleIncomingFileEnd(fromSlot, packet) {
    const rec = fromSlot.incomingFiles.get(packet.seq);
    if (!rec) return;
    fromSlot.incomingFiles.delete(packet.seq);

    try {
      // Wait for queued disk flushes + write tail batch
      await rec.flushPromise;
      if (rec.bufferBatch.length > 0) {
        const remaining = rec.bufferBatch.splice(0, rec.bufferBatch.length);
        await idbPutBatch('chunks', remaining);
      }

      // Assemble Blob sequentially from IndexedDB chunks, then free chunks immediately
      const storedChunks = await idbGetAllByIndex('chunks', 'by_transfer', rec.transferKey);
      storedChunks.sort((a, b) => a.idx - b.idx);

      const parts = new Array(storedChunks.length);
      for (let i = 0; i < storedChunks.length; i++) {
        parts[i] = storedChunks[i].data;
      }

      const blob = new Blob(parts, {
        type: rec.msg.mime || 'application/octet-stream',
      });
      parts.length = 0; // Drop array refs promptly

      await persistFileBlob(rec.msg.uid, blob, {
        name: rec.msg.name,
        mime: rec.msg.mime,
      });
      await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);

      rec.msg.transferred = rec.msg.size || blob.size || rec.msg.transferred;
      rec.msg.complete = true;
      rec.msg.failed = false;

      if (rec.msg.mime && rec.msg.mime.startsWith('image/') && blob.size <= MAX_INLINE_PREVIEW_BYTES) {
        const previewUrl = URL.createObjectURL(blob);
        state.previewUrls.set(rec.msg.uid, previewUrl);
        rec.msg.blobUrl = previewUrl;
      }

      await persistMessageRecord(rec.msg);
      renderMessages();
      showToast(`Saved ${rec.msg.name} from ${rec.msg.fromName}`);
    } catch (_err) {
      rec.msg.failed = true;
      await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
      await persistMessageRecord(rec.msg);
      renderMessages();
      showToast(`Failed saving ${rec.msg.name}`);
    }
  }

  async function downloadSavedFile(msg) {
    if (!msg) return;
    let url = msg.blobUrl || state.previewUrls.get(msg.uid) || '';
    let tempCreated = false;

    if (!url) {
      const rec = await idbGet('files', msg.uid);
      if (!rec || !rec.blob) {
        showToast('File data not available locally');
        return;
      }
      url = URL.createObjectURL(rec.blob);
      tempCreated = true;
    }

    const link = document.createElement('a');
    link.href = url;
    link.download = msg.name || 'download';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    // Revoke temporary huge download URLs cleanly so Safari memory doesn't climb
    if (tempCreated) {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch (_err) {
          // Ignore
        }
      }, 60000);
    }
  }

  // ---------------------------------------------------------------------------
  // Roster & Conversation Filtering UI
  // ---------------------------------------------------------------------------
  function getEffectiveRoster() {
    const map = new Map();
    state.knownPeers.forEach((kp) => {
      const activeSlot = state.peers.get(kp.id);
      const isOnline = !!(activeSlot && activeSlot.connected && activeSlot.dc && activeSlot.dc.readyState === 'open');
      map.set(kp.id, {
        id: kp.id,
        name: (activeSlot && activeSlot.name) || kp.name || 'Peer',
        toneIndex: typeof kp.toneIndex === 'number' ? kp.toneIndex : 0,
        connected: isOnline,
      });
    });
    state.peers.forEach((slot) => {
      const existing = map.get(slot.id);
      const isOnline = !!(slot.connected && slot.dc && slot.dc.readyState === 'open');
      map.set(slot.id, {
        id: slot.id,
        name: slot.name || (existing && existing.name) || 'Peer',
        toneIndex: slot.toneIndex,
        connected: isOnline,
      });
    });
    return Array.from(map.values());
  }

  function updateRosterUi() {
    const others = getEffectiveRoster();
    const onlinePeers = others.filter((p) => p.connected).length + 1;
    el['sidebar-peer-count'].textContent = `${onlinePeers} peer${onlinePeers === 1 ? '' : 's'} online`;
    el['mobile-roster-count'].textContent = String(onlinePeers);
    syncRoomGateAndBanner();
    syncMiniplayerUi();

    el['btn-channel-all'].classList.toggle('is-selected', state.activeTarget === 'all');

    const listEl = el['roster-list'];
    listEl.innerHTML = '';

    if (others.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'meta-line';
      empty.style.padding = '6px';
      empty.textContent = 'Share the Room QR to invite peers.';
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
      avatar.className = `avatar-circle avatar-tone-${Math.abs(peer.toneIndex) % 5}`;
      avatar.textContent = getInitials(peer.name);

      avatarWrap.appendChild(avatar);
      if (peer.connected) {
        const onlineDot = document.createElement('span');
        onlineDot.className = 'roster-online-dot';
        onlineDot.setAttribute('aria-hidden', 'true');
        avatarWrap.appendChild(onlineDot);
      }

      const info = document.createElement('span');
      info.className = 'roster-info';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'roster-name';
      nameSpan.textContent = peer.name;
      const subSpan = document.createElement('span');
      subSpan.className = 'roster-sub';
      subSpan.textContent = peer.connected ? 'Online · Direct' : 'Saved · Offline';

      info.appendChild(nameSpan);
      info.appendChild(subSpan);
      btn.appendChild(avatarWrap);
      btn.appendChild(info);
      listEl.appendChild(btn);
    });
  }

  function updateConversationHeader() {
    if (state.activeTarget === 'all') {
      const online = getOnlinePeerCount() + 1;
      el['chat-target-title'].textContent = '# Everyone';
      el['chat-target-sub'].textContent = `${state.roomId || 'Mesh'} · ${online} online`;
      el['dm-target-banner'].hidden = true;
      el['sync-input'].placeholder = 'Message #Everyone...';
      return;
    }

    const peer = getEffectiveRoster().find((p) => p.id === state.activeTarget);
    const peerName = peer ? peer.name : 'Peer';
    el['chat-target-title'].textContent = `@ ${peerName}`;
    el['chat-target-sub'].textContent = peer && peer.connected ? 'Direct P2P · Online' : 'Direct P2P · Offline';
    el['dm-banner-text'].textContent = `Private message to ${peerName}`;
    el['dm-target-banner'].hidden = false;
    el['sync-input'].placeholder = `Message ${peerName} privately...`;
  }

  // ---------------------------------------------------------------------------
  // Messaging, JSON & Crash-Proof File Sending
  // ---------------------------------------------------------------------------
  function insertMessageObject(msg, opts = {}) {
    if (!msg.id) msg.id = state.nextMsgId++;
    if (!msg.uid) {
      msg.uid = `${msg.fromId || state.selfId}-${msg.timestamp || Date.now()}-${state.nextLocalSeq++}`;
    }
    if (msg.direction !== 'system' && state.messageUids.has(msg.uid)) {
      return null;
    }
    if (msg.direction !== 'system') {
      state.messageUids.add(msg.uid);
    }
    state.messages.push(msg);

    if (opts.persist !== false) {
      persistMessageRecord(msg);
    }
    if (!opts.skipRender) {
      renderMessages();
    }
    return msg;
  }

  function addMessage(msg) {
    return insertMessageObject(msg, { skipRender: false, persist: true });
  }

  function appendSystemNotice(text) {
    insertMessageObject(
      {
        direction: 'system',
        kind: 'system',
        targetId: 'all',
        body: text,
        timestamp: Date.now(),
        bytes: 0,
      },
      { skipRender: false, persist: false }
    );
  }

  function updateFileProgressInDom(msg) {
    const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
    const statusText = msg.failed
      ? `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} · Interrupted`
      : msg.complete
      ? `${formatBytes(msg.size)} · Ready`
      : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;

    document.querySelectorAll(`[data-file-bar="${msg.id}"]`).forEach((bar) => {
      bar.style.width = `${pct}%`;
    });
    document.querySelectorAll(`[data-file-status="${msg.id}"]`).forEach((label) => {
      label.textContent = statusText;
    });
    document.querySelectorAll(`[data-file-state="${msg.id}"]`).forEach((badge) => {
      badge.textContent = msg.failed
        ? 'Interrupted'
        : msg.complete
        ? 'Completed'
        : msg.direction === 'out'
        ? `Sending ${pct}%`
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
      el['files-empty-title'].textContent = allFiles.length > 0 ? 'No files in filter' : 'No files yet';
      el['files-empty-copy'].textContent = connected
        ? 'Attach files here or inside the room to stream over local Wi-Fi.'
        : 'Files sent and received stay saved locally across restarts.';
      el['btn-files-empty-action'].textContent = connected ? 'Select Files' : 'Go to Home';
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

        const targetLabel = msg.targetId && msg.targetId !== 'all' ? 'Direct' : '#Everyone';
        const peerLabel = msg.direction === 'out' ? `To ${targetLabel}` : `From ${msg.fromName || 'Peer'}`;

        const metaEl = document.createElement('div');
        metaEl.className = 'transfer-meta tabular-nums';
        metaEl.setAttribute('data-file-status', String(msg.id));
        const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
        metaEl.textContent = msg.failed
          ? `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} · Interrupted`
          : msg.complete
          ? `${formatBytes(msg.size)} · Ready`
          : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;

        const subMetaEl = document.createElement('div');
        subMetaEl.className = 'transfer-meta tabular-nums';
        subMetaEl.textContent = `${peerLabel} · ${formatTime(msg.timestamp)}`;

        info.appendChild(nameEl);
        info.appendChild(metaEl);
        info.appendChild(subMetaEl);

        const stateEl = document.createElement('span');
        stateEl.className = `transfer-state ${msg.failed ? 'is-failed' : msg.complete ? 'is-complete' : 'is-active'}`;
        stateEl.setAttribute('data-file-state', String(msg.id));
        stateEl.textContent = msg.failed
          ? 'Interrupted'
          : msg.complete
          ? 'Completed'
          : msg.direction === 'out'
          ? `Sending ${pct}%`
          : `Receiving ${pct}%`;

        head.appendChild(info);
        head.appendChild(stateEl);
        card.appendChild(head);

        if (!msg.complete && !msg.failed) {
          const progWrap = document.createElement('div');
          progWrap.className = 'msg-file-progress';
          const progBar = document.createElement('div');
          progBar.className = 'msg-file-progress-bar';
          progBar.setAttribute('data-file-bar', String(msg.id));
          progBar.style.width = `${pct}%`;
          progWrap.appendChild(progBar);
          card.appendChild(progWrap);
        } else if (msg.complete) {
          const previewUrl = msg.blobUrl || state.previewUrls.get(msg.uid);
          if (previewUrl && msg.mime && msg.mime.startsWith('image/')) {
            const previewWrap = document.createElement('div');
            previewWrap.className = 'transfer-preview-wrap';
            const img = document.createElement('img');
            img.className = 'transfer-preview-img';
            img.src = previewUrl;
            img.alt = msg.name;
            previewWrap.appendChild(img);
            card.appendChild(previewWrap);
          }

          const footer = document.createElement('div');
          footer.className = 'transfer-footer';
          const dlBtn = document.createElement('button');
          dlBtn.type = 'button';
          dlBtn.className = 'msg-file-download';
          dlBtn.textContent = msg.direction === 'in' ? 'Save File' : 'Download Copy';
          dlBtn.addEventListener('click', () => downloadSavedFile(msg));
          footer.appendChild(dlBtn);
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
        state.streamFilter === 'files' ? 'No files here yet' : 'Room ready';
      el['sync-empty-copy'].textContent =
        getOnlinePeerCount() === 0
          ? 'Share your static Room QR. Reconnecting devices sync automatically.'
          : 'Send text, JSON, or drag and drop files over local Wi-Fi.';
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
          : `avatar-tone-${Math.abs(msg.toneIndex || 0) % 5}`;
      avatar.className = `avatar-circle ${avatarTone}`;
      avatar.textContent = getInitials(msg.direction === 'out' ? state.selfName : msg.fromName);
      row.appendChild(avatar);

      const item = document.createElement('article');
      item.className = `msg-item msg-${msg.direction}`;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';

      const senderLabel = msg.direction === 'out' ? 'You' : msg.fromName || 'Peer';
      const typeLabel = msg.kind === 'json' ? 'JSON' : msg.kind === 'file' ? 'File' : 'Text';
      const sizeLabel = msg.kind === 'file' ? formatBytes(msg.size) : `${msg.bytes || 0} B`;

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
          copyText(content, 'Copied');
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
        const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
        fileSub.textContent = msg.failed
          ? `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} · Interrupted`
          : msg.complete
          ? `${formatBytes(msg.size)} · Ready`
          : `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)`;

        fileHeader.appendChild(fileName);
        fileHeader.appendChild(fileSub);
        fileTop.appendChild(createFileIconEl(msg.name, msg.mime));
        fileTop.appendChild(fileHeader);
        fileBox.appendChild(fileTop);

        if (!msg.complete && !msg.failed) {
          const progWrap = document.createElement('div');
          progWrap.className = 'msg-file-progress';
          const progBar = document.createElement('div');
          progBar.className = 'msg-file-progress-bar';
          progBar.setAttribute('data-file-bar', String(msg.id));
          progBar.style.width = `${pct}%`;
          progWrap.appendChild(progBar);
          fileBox.appendChild(progWrap);
        } else if (msg.complete) {
          const previewUrl = msg.blobUrl || state.previewUrls.get(msg.uid);
          if (previewUrl && msg.mime && msg.mime.startsWith('image/')) {
            const img = document.createElement('img');
            img.className = 'msg-file-preview';
            img.src = previewUrl;
            img.alt = msg.name;
            fileBox.appendChild(img);
          }

          const dlBtn = document.createElement('button');
          dlBtn.type = 'button';
          dlBtn.className = 'msg-file-download';
          dlBtn.textContent = msg.direction === 'in' ? 'Save File' : 'Download Copy';
          dlBtn.addEventListener('click', () => downloadSavedFile(msg));
          fileBox.appendChild(dlBtn);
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
    syncRoomGateAndBanner();
    renderFileTransfers();
  }

  function hasAnyOpenConnection() {
    return getOnlinePeerCount() > 0;
  }

  function sendPayload() {
    if (!state.roomId) {
      showToast('Create or join a room first.');
      return;
    }

    const raw = el['sync-input'].value;
    if (!raw.trim()) return;

    const bodyToSend = raw;

    const ts = Date.now();
    const uid = `${state.selfId}-${ts}-${state.nextLocalSeq++}`;
    const targetId = state.activeTarget;
    const packet = {
      uid,
      kind: 'text',
      fromId: state.selfId,
      fromName: state.selfName,
      toneIndex: state.selfToneIndex,
      targetId,
      body: bodyToSend,
      ts,
    };
    const serialized = JSON.stringify(packet);

    state.peers.forEach((peer) => {
      if (!peer.connected || !peer.dc || peer.dc.readyState !== 'open') return;
      if (targetId === 'all' || targetId === peer.id) {
        safeSendJson(peer.dc, packet);
      }
    });

    addMessage({
      uid,
      direction: 'out',
      kind: 'text',
      fromId: state.selfId,
      fromName: state.selfName,
      toneIndex: state.selfToneIndex,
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
      showToast('Wait for at least one peer to come online before sending files.');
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
    const uid = `${state.selfId}-file-${ts}-${state.nextLocalSeq++}`;
    const mime = file.type || 'application/octet-stream';

    let previewUrl = null;
    if (mime.startsWith('image/') && file.size <= MAX_INLINE_PREVIEW_BYTES) {
      previewUrl = URL.createObjectURL(file);
      state.previewUrls.set(uid, previewUrl);
    }

    const msg = addMessage({
      uid,
      direction: 'out',
      kind: 'file',
      fromId: state.selfId,
      fromName: state.selfName,
      toneIndex: state.selfToneIndex,
      targetId,
      name: file.name || 'file',
      mime,
      size: file.size,
      transferred: 0,
      complete: false,
      failed: false,
      blobUrl: previewUrl,
      timestamp: ts,
      bytes: file.size,
    });

    // Store sent copy locally in IndexedDB right away
    await persistFileBlob(uid, file, { name: msg.name, mime });

    const targets = [];
    state.peers.forEach((peer) => {
      if (!peer.connected || !peer.dc || peer.dc.readyState !== 'open') return;
      if (targetId === 'all' || targetId === peer.id) {
        targets.push({ peer, dc: peer.dc, seq: peer.nextOutSeq++ });
      }
    });

    if (targets.length === 0) {
      msg.failed = true;
      await persistMessageRecord(msg);
      renderMessages();
      return;
    }

    try {
      targets.forEach((t) => {
        safeSendJson(t.dc, {
          uid,
          kind: 'file-start',
          seq: t.seq,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
          targetId,
          name: msg.name,
          mime,
          size: file.size,
          ts,
        });
      });

      let offset = 0;
      let chunkCounter = 0;
      while (offset < file.size) {
        const end = Math.min(offset + FILE_CHUNK_SIZE, file.size);
        const chunkBuffer = await file.slice(offset, end).arrayBuffer();
        const chunkBytes = new Uint8Array(chunkBuffer);

        let sentAny = false;
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          if (!t.dc || t.dc.readyState !== 'open') continue;
          const packetBuffer = new ArrayBuffer(4 + chunkBytes.byteLength);
          new DataView(packetBuffer).setUint32(0, t.seq, false);
          new Uint8Array(packetBuffer, 4).set(chunkBytes);
          try {
            await safeSendBinary(t.dc, packetBuffer);
            sentAny = true;
          } catch (_err) {
            // Skip closed target while continuing others
          }
        }

        if (!sentAny) {
          throw new Error('All target channels closed during transfer');
        }

        offset = end;
        msg.transferred = offset;
        scheduleFileProgressUpdate(msg);

        chunkCounter++;
        if (chunkCounter % 16 === 0) {
          // Yield to UI & WebKit event loop on large files
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      // Wait for SCTP buffers to drain before signaling completion
      for (let i = 0; i < targets.length; i++) {
        if (targets[i].dc && targets[i].dc.readyState === 'open') {
          await waitForBufferLow(targets[i].dc, 0);
          safeSendJson(targets[i].dc, {
            kind: 'file-end',
            seq: targets[i].seq,
            ts: Date.now(),
          });
        }
      }

      msg.complete = true;
      msg.failed = false;
      await persistMessageRecord(msg);
      renderMessages();
      showToast(`Sent ${msg.name}`);
    } catch (_err) {
      msg.failed = true;
      await persistMessageRecord(msg);
      renderMessages();
      showToast(`Transfer interrupted: ${msg.name}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Clipboard & Preview URL Cleanup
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
      // Fallback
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

  function revokePreviewUrls() {
    state.previewUrls.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch (_err) {
        // Ignore
      }
    });
    state.previewUrls.clear();
  }

  // ---------------------------------------------------------------------------
  // PWA Load Offline Button & Service Worker Integration
  // ---------------------------------------------------------------------------
  async function countCachedAppAssets() {
    if (typeof caches === 'undefined') return 0;
    try {
      const keys = await caches.keys();
      let maxCount = 0;
      for (let i = 0; i < keys.length; i++) {
        const cache = await caches.open(keys[i]);
        const reqs = await cache.keys();
        if (reqs.length > maxCount) maxCount = reqs.length;
      }
      state.offlineCachedCount = maxCount;
      updateNetworkIndicator();
      return maxCount;
    } catch (_err) {
      return 0;
    }
  }

  async function warmOfflinePwaCache() {
    if (el['btn-offline-pwa-label']) {
      el['btn-offline-pwa-label'].textContent = 'Caching...';
    }

    let cachedTotal = 0;
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        const worker = reg.active || reg.waiting || reg.installing;
        if (worker) {
          await new Promise((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(resolve, 2500);
            channel.port1.onmessage = (evt) => {
              clearTimeout(timer);
              if (evt.data && typeof evt.data.cachedCount === 'number') {
                cachedTotal = evt.data.cachedCount;
              }
              resolve();
            };
            worker.postMessage({ type: 'WARM_CACHE' }, [channel.port2]);
          });
        }
      }

      if (cachedTotal === 0 && typeof caches !== 'undefined') {
        const cache = await caches.open('lanbridge-cache-v10');
        await Promise.all(
          PRECACHE_URLS.map(async (url) => {
            try {
              const resp = await fetch(new Request(url, { cache: 'reload' }));
              if (resp && resp.ok) {
                await cache.put(url, resp);
                cachedTotal++;
              }
            } catch (_err) {
              // Ignore
            }
          })
        );
      }

      await countCachedAppAssets();
      const displayCount = Math.max(cachedTotal, state.offlineCachedCount);
      state.offlineCachedCount = displayCount;
      updateNetworkIndicator();
      syncSettingsUi();

      if (el['btn-offline-pwa-label']) {
        el['btn-offline-pwa-label'].textContent = `Offline Ready (${displayCount}/${PRECACHE_URLS.length})`;
      }

      // Also offer PWA Home Screen install if browser supports it or show iOS steps
      if (state.deferredInstallPrompt) {
        await state.deferredInstallPrompt.prompt();
        const choice = await state.deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          el['btn-install-app'].hidden = true;
        }
        state.deferredInstallPrompt = null;
      } else {
        const isStandalone =
          window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
        const isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);
        if (isIOS && !isStandalone) {
          el['ios-install-modal'].hidden = false;
        } else {
          showToast(`Cached ${displayCount}/${PRECACHE_URLS.length} assets for offline PWA launch`);
        }
      }
    } catch (_err) {
      if (el['btn-offline-pwa-label']) el['btn-offline-pwa-label'].textContent = 'Load Offline PWA';
      showToast('Could not verify offline cache in this browser mode');
    }
  }

  function setupPwaInstall() {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    const isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);

    if (isStandalone) {
      el['btn-install-app'].hidden = true;
      if (el['btn-settings-install']) el['btn-settings-install'].hidden = true;
    } else if (isIOS) {
      el['btn-install-app'].hidden = false;
      el['btn-install-app'].textContent = 'Install iOS';
    }

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      state.deferredInstallPrompt = event;
      el['btn-install-app'].hidden = false;
      el['btn-install-app'].textContent = 'Install App';
      syncSettingsUi();
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      el['btn-install-app'].hidden = true;
      if (el['btn-settings-install']) el['btn-settings-install'].hidden = true;
      showToast('Installed for offline launch');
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
      } else {
        warmOfflinePwaCache();
      }
    };

    el['btn-install-app'].addEventListener('click', triggerInstall);
    if (el['btn-settings-install']) {
      el['btn-settings-install'].addEventListener('click', triggerInstall);
    }
    if (el['btn-offline-pwa']) {
      el['btn-offline-pwa'].addEventListener('click', warmOfflinePwaCache);
    }
    if (el['btn-settings-offline']) {
      el['btn-settings-offline'].addEventListener('click', warmOfflinePwaCache);
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // IMPORTANT: Never auto-reload active rooms or file transfers on SW update
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      countCachedAppAssets();
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then(() => countCachedAppAssets())
        .catch(() => {});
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
        localStorage.setItem(STORAGE_KEYS.NAME, rawVal);
      } catch (_err) {
        // Ignore
      }
    };

    el['input-display-name'].addEventListener('input', (e) => handleNameChange(e.target.value));
    if (el['settings-display-name']) {
      el['settings-display-name'].addEventListener('input', (e) => handleNameChange(e.target.value));
    }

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

    el['btn-start-host'].addEventListener('click', createNewRoom);
    el['btn-start-join'].addEventListener('click', startJoinFlow);
    if (el['btn-room-host']) el['btn-room-host'].addEventListener('click', createNewRoom);
    if (el['btn-room-join']) el['btn-room-join'].addEventListener('click', startJoinFlow);
    if (el['btn-home-return-room']) {
      el['btn-home-return-room'].addEventListener('click', () => showScreen('sync'));
    }
    if (el['btn-home-add-user']) {
      el['btn-home-add-user'].addEventListener('click', () => {
        showScreen('sync');
        openRoomInviteModal('room');
      });
    }
    el['btn-join-back'].addEventListener('click', () => {
      stopCameraScanner();
      showScreen(state.roomId ? 'sync' : 'home');
      refreshConnectionStatus();
    });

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

    // Dedicated File Transfers view filters
    const setFilesFilter = (filter) => {
      state.filesFilter = filter;
      el['btn-files-filter-all'].classList.toggle('is-active', filter === 'all');
      el['btn-files-filter-in'].classList.toggle('is-active', filter === 'in');
      el['btn-files-filter-out'].classList.toggle('is-active', filter === 'out');
      renderFileTransfers();
    };
    if (el['btn-files-filter-all']) el['btn-files-filter-all'].addEventListener('click', () => setFilesFilter('all'));
    if (el['btn-files-filter-in']) el['btn-files-filter-in'].addEventListener('click', () => setFilesFilter('in'));
    if (el['btn-files-filter-out']) el['btn-files-filter-out'].addEventListener('click', () => setFilesFilter('out'));
    if (el['btn-files-send']) {
      el['btn-files-send'].addEventListener('click', () => {
        if (!hasAnyOpenConnection()) {
          showToast('Connect at least one peer first.');
          showScreen(state.roomId ? 'sync' : 'home');
          return;
        }
        el['sync-file-input'].click();
      });
    }
    if (el['btn-files-empty-action']) {
      el['btn-files-empty-action'].addEventListener('click', () => {
        if (hasAnyOpenConnection()) el['sync-file-input'].click();
        else showScreen('home');
      });
    }

    // Room Invite Modal (Equal Peers — everyone can open Room QR or Direct QR)
    el['btn-open-add-user'].addEventListener('click', () => {
      closeMobileRoster();
      openRoomInviteModal('room');
    });
    el['btn-header-add-user'].addEventListener('click', () => openRoomInviteModal('room'));
    el['btn-close-invite'].addEventListener('click', closeInviteModal);
    el['invite-modal'].addEventListener('click', (e) => {
      if (e.target === el['invite-modal']) closeInviteModal();
    });

    el['btn-invite-mode-room'].addEventListener('click', () => setInviteMode('room'));
    el['btn-invite-mode-direct'].addEventListener('click', () => setInviteMode('direct'));
    el['btn-copy-room-code'].addEventListener('click', () =>
      copyText(el['room-code-text'].value, 'Room code copied')
    );
    el['btn-save-room-qr'].addEventListener('click', () => {
      downloadCanvasAsPng(el['room-qr-canvas'], `lanbridge-${state.roomId || 'room'}.png`);
    });

    el['btn-copy-offer'].addEventListener('click', () =>
      copyText(el['host-offer-text'].value, 'Offer copied')
    );
    el['btn-host-open-scanner'].addEventListener('click', openHostAnswerScanner);
    el['btn-host-close-scanner'].addEventListener('click', closeHostAnswerScanner);
    el['btn-host-save-qr'].addEventListener('click', () => {
      downloadCanvasAsPng(el['host-qr-canvas'], 'lanbridge-offer-qr.png');
    });
    el['btn-host-upload-qr'].addEventListener('click', () => el['host-qr-file-input'].click());
    el['btn-host-scan-upload-qr'].addEventListener('click', () => el['host-qr-file-input'].click());
    el['host-qr-file-input'].addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        stopCameraScanner();
        const qrText = await decodeQrFromImageFile(file);
        await applyDirectAnswerCode(qrText);
      } catch (err) {
        showToast(err.message);
      }
    });
    el['btn-host-apply-paste'].addEventListener('click', () => {
      applyDirectAnswerCode(el['host-answer-paste'].value);
    });

    // Join QR upload / save / paste
    el['btn-join-upload-qr'].addEventListener('click', () => el['join-qr-file-input'].click());
    el['join-qr-file-input'].addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        stopCameraScanner();
        const qrText = await decodeQrFromImageFile(file);
        await handleScannedOrPastedJoinInput(qrText);
      } catch (err) {
        showToast(err.message);
      }
    });
    el['btn-join-apply-paste'].addEventListener('click', () => {
      stopCameraScanner();
      handleScannedOrPastedJoinInput(el['join-offer-paste'].value);
    });
    el['btn-copy-answer'].addEventListener('click', () =>
      copyText(el['join-answer-text'].value, 'Answer copied')
    );
    el['btn-join-save-qr'].addEventListener('click', () => {
      downloadCanvasAsPng(el['join-qr-canvas'], 'lanbridge-answer-qr.png');
    });

    // Composer & File Transfer
    el['btn-send-file'].addEventListener('click', () => el['sync-file-input'].click());
    el['sync-file-input'].addEventListener('change', (e) => {
      const files = e.target.files;
      if (files && files.length > 0) enqueueFilesToSend(files);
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

    const clearChatMessages = async () => {
      const rId = state.roomId;
      state.messages = [];
      state.messageUids.clear();
      revokePreviewUrls();
      if (rId) await clearRoomStorage(rId);
      renderMessages();
      showToast('Saved room messages cleared');
    };

    el['btn-clear-messages'].addEventListener('click', clearChatMessages);
    el['btn-disconnect'].addEventListener('click', leaveAndForgetRoom);

    if (el['btn-settings-clear']) el['btn-settings-clear'].addEventListener('click', clearChatMessages);
    if (el['btn-settings-leave']) el['btn-settings-leave'].addEventListener('click', leaveAndForgetRoom);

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
    if (el['toggle-keepalive-audio']) {
      el['toggle-keepalive-audio'].addEventListener('change', (e) => {
        state.prefs.keepAliveAudio = !!e.target.checked;
        savePreferences();
        if (state.prefs.keepAliveAudio && (state.miniplayerOpen || isInSystemPip())) {
          startKeepAliveAudio();
        } else {
          stopKeepAliveAudio();
        }
        drawPipCanvasFrame();
        syncMiniplayerUi();
      });
    }

    // Floating Keep-Alive Miniplayer & iPadOS Picture-in-Picture controls
    if (el['btn-header-pip']) {
      el['btn-header-pip'].addEventListener('click', () => {
        toggleSystemPip();
      });
    }
    if (el['btn-pip-toggle']) {
      el['btn-pip-toggle'].addEventListener('click', () => {
        toggleSystemPip();
      });
    }
    if (el['btn-miniplayer-close']) {
      el['btn-miniplayer-close'].addEventListener('click', () => {
        hideMiniplayer({ forceExitPip: true });
      });
    }
    if (el['btn-settings-pip']) {
      el['btn-settings-pip'].addEventListener('click', () => {
        if (state.miniplayerOpen) hideMiniplayer({ forceExitPip: true });
        else showMiniplayer({ withKeepAlive: true });
      });
    }
    if (el['pip-video']) {
      const handlePipStateChange = () => {
        const active = isInSystemPip();
        state.pipActive = active;
        if (active) {
          startKeepAliveHeartbeat();
          startKeepAliveAudio();
        } else if (!state.miniplayerOpen) {
          stopKeepAliveAudio();
          stopKeepAliveHeartbeat();
        }
        drawPipCanvasFrame();
        syncMiniplayerUi();
      };
      el['pip-video'].addEventListener('enterpictureinpicture', handlePipStateChange);
      el['pip-video'].addEventListener('leavepictureinpicture', handlePipStateChange);
      el['pip-video'].addEventListener('webkitpresentationmodechanged', handlePipStateChange);
    }

    el['btn-close-ios-install'].addEventListener('click', () => {
      el['ios-install-modal'].hidden = true;
    });
    el['ios-install-modal'].addEventListener('click', (e) => {
      if (e.target === el['ios-install-modal']) el['ios-install-modal'].hidden = true;
    });

    window.addEventListener('online', () => {
      updateNetworkIndicator();
      if (state.roomId) pollSignalOnce();
    });
    window.addEventListener('offline', updateNetworkIndicator);
  }

  async function init() {
    cacheDom();
    ensurePersistentPeerIdentity();
    initDisplayName();
    initPreferences();
    bindEvents();
    setupPwaInstall();
    setupWakeLockVisibilityReacquire();
    updateNetworkIndicator();
    setStatus(STATUS.IDLE, 'neutral');
    showScreen('home');
    registerServiceWorker();
    countCachedAppAssets();
    await restoreSavedRoomOnBoot();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
