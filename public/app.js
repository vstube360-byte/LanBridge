// @ts-nocheck
/**
 * LanBridge — ReAnime.cz × Discord Local Wi-Fi Mesh Messaging & File Transfer
 *
 * Preserves 100% of existing core networking & offline architecture:
 *   - Equal-peer WebRTC mesh (no host) via RTCPeerConnection + RTCDataChannel
 *   - Permanent static Room QR (LBR1:<roomId>) + auto-reconnect signaling (/api/signal/* & BroadcastChannel)
 *   - Serverless offline two-way QR handshake fallback (LB1:...)
 *   - Disk-backed large file transfers (16 KB chunks, 128/32 KB backpressure, 512 KB IndexedDB batches)
 *   - IndexedDB persistence & offline-first Service Worker caching
 *   - iPadOS Picture-in-Picture Keep-Alive Miniplayer & silent audio loop
 */

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  const DATA_CHANNEL_NAME = 'local-sync';
  const PAYLOAD_PREFIX = 'LB1:';
  const DEFAULT_LOCAL_STORE_ID = 'direct-local';

  const STORAGE_KEYS = {
    NAME: 'lanbridge_display_name',
    USERNAME: 'lanbridge_username',
    STATUS_MSG: 'lanbridge_custom_status',
    AVATAR: 'lanbridge_avatar',
    PREFS: 'lanbridge_prefs',
    PEER_ID: 'lanbridge_peer_id',
    TONE_INDEX: 'lanbridge_tone_index',
    ACTIVE_ROOM: 'lanbridge_active_room',
  };

  const IDB_NAME = 'lanbridge_db';
  const IDB_VERSION = 2;

  const ICE_GATHER_TIMEOUT_MS = 4000;
  const FILE_CHUNK_SIZE = 16384;
  const FILE_BUFFER_HIGH_WATER = 131072;
  const FILE_BUFFER_LOW_WATER = 32768;
  const CHUNK_FLUSH_BATCH = 32;
  const STORAGE_BLOCK_BYTES = 1024 * 1024; // 1 MB coalesced storage blocks (64x fewer IDB records & fast OPFS writes)
  const LARGE_FILE_CHUNK_STORAGE_BYTES = 25 * 1024 * 1024;
  const MAX_INLINE_PREVIEW_BYTES = 12 * 1024 * 1024;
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

  const QUICK_REACTIONS = ['👍', '❤️', '😂', '🔥', '🎉', '✅'];
  const EMOJI_CATALOG = [
    '😀','😃','😄','😁','😅','😂','🤣','😊','😇','🙂','😉','😍','🥰','😘','😎','🤩','🥳',
    '🤔','🤨','😐','😑','🙄','😏','😴','🤯','😮','😢','😭','😤','😡','🙏','👏','🙌',
    '👍','👎','👌','✌️','🤞','🤝','💪','❤️','🧡','💛','💚','💙','💜','🖤','🔥','✨',
    '⭐','🎉','🎊','💯','✅','❌','⚠️','⚡','📎','📁','📷','🎬','🎵','💻','📱','🔒',
  ];

  const SETTINGS_CATS = new Set(['general', 'appearance', 'notifications', 'devices', 'privacy', 'about']);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const state = {
    // Route state
    route: { view: 'chat', target: 'all', category: 'general', query: '' },

    // Identity & room
    roomId: null,
    selfId: '',
    selfName: '',
    selfUsername: '',
    selfCustomStatus: 'Online on Wi-Fi',
    selfAvatar: '',
    selfToneIndex: 0,
    statusText: 'Ready on local device',
    statusKind: 'neutral', // 'neutral' | 'working' | 'connected' | 'error'
    wakeLock: null,

    // Camera scanner
    cameraStream: null,
    scanRafId: null,
    devicesScannerOpen: false,

    // Equal-peer WebRTC mesh
    peers: new Map(), // peerId -> PeerSlot
    knownPeers: new Map(), // peerId -> { id, name, username, customStatus, toneIndex, connected, lastSeen }
    pendingDirectInvite: null,
    pendingDirectJoin: null,

    // Signaling & one-tap reconnect
    signalPollTimer: null,
    signalPollBusy: false,
    signalBroadcastChannel: null,
    serverSignalingAvailable: null,
    reconnectingPeers: new Map(), // peerId -> { startedAt, timeoutId }
    manualDisconnects: new Set(),
    autoReconnectTimers: new Map(),
    pairPollTimer: null,
    pairPollBusy: false,

    // Chat & file workspace
    activeTarget: 'all', // 'all' | peerId
    streamFilter: 'all', // 'all' | 'files'
    txFilter: 'all', // 'all' | 'in' | 'out' | 'active' | 'complete' | 'failed'
    messages: [],
    messageUids: new Set(),
    nextMsgId: 1,
    nextLocalSeq: 1,
    replyTo: null, // { uid, fromName, snippet }
    editingUid: null,
    outgoingFileQueue: [],
    isSendingFile: false,
    previewUrls: new Map(),
    liveFileBlobs: new Map(), // uid -> Blob/File (session fallback if IDB quota is full)
    progressThrottleTimers: new Map(),
    transferSpeeds: new Map(), // uid -> { lastBytes, lastTs, bps }

    // Unread & notifications
    unreadCounts: new Map(), // 'all' | peerId -> number
    notifications: [], // { id, title, body, route, ts }
    hasUnreadNotifs: false,
    chatModalPeerId: null,

    // Search
    modalSearchCat: 'all',
    pageSearchCat: 'all',
    modalSearchSelectedIdx: 0,
    modalSearchFlatResults: [],

    // UI Panels
    membersOpen: true,
    channelsExpanded: true,
    dmsExpanded: true,
    contextMenuMsg: null,

    // Floating Keep-Alive Miniplayer & iPadOS PiP
    miniplayerOpen: false,
    pipActive: false,
    pipDismissedByUser: false,
    pipAutoArmed: false,
    pipStream: null,
    pipAudioCtx: null,
    pipDrawTimer: null,
    keepAliveTimer: null,
    keepAliveAudioEl: null,
    keepAliveAudioUrl: null,

    // PWA & Preferences
    deferredInstallPrompt: null,
    offlineCachedCount: 0,
    prefs: {
      theme: 'dark', // 'dark' | 'light' | 'system'
      accent: '#9ee822',
      autoScroll: true,
      compactBubbles: false,
      alwaysOnScreen: false,
      autoPip: false,
      keepAliveAudio: true,
      desktopNotifs: false,
      showBadges: true,
      mutedConvos: [],
    },
  };

  // ---------------------------------------------------------------------------
  // DOM Cache
  // ---------------------------------------------------------------------------
  const el = {};
  const IDS = [
    'app-shell','sidebar-backdrop','app-sidebar','brand-home-link','btn-close-sidebar',
    'sidebar-room-card','sidebar-room-name','sidebar-room-dot','sidebar-room-status',
    'btn-live-health-check','live-health-dot','live-health-label',
    'btn-toggle-channels-sec','sidebar-channels-body','nav-everyone','nav-everyone-sub','unread-everyone',
    'btn-toggle-dms-sec','btn-sidebar-new-dm','sidebar-dms-body',
    'nav-devices','sidebar-online-count','nav-transfers','sidebar-active-transfers','nav-settings',
    'btn-self-profile','dock-self-avatar','dock-self-initials','dock-self-name','dock-self-status',
    'btn-open-notifications','notif-unread-dot','btn-dock-aos','btn-dock-pip',
    'btn-open-sidebar','btn-global-search',
    'view-chat','chat-layout','btn-chat-back-mobile','chat-title','chat-subtitle',
    'btn-filter-all','btn-filter-files','btn-mute-convo','btn-toggle-members',
    'chat-feed-wrap','chat-empty-state','chat-empty-title','chat-empty-copy','chat-empty-actions',
    'btn-empty-pair-qr','chat-messages','drag-overlay',
    'composer-shell','reply-banner','reply-banner-author','reply-banner-snippet','btn-cancel-reply',
    'btn-attach-file','chat-file-input','composer-input','btn-emoji-picker','btn-send-msg',
    'members-panel','btn-close-members-mobile','members-list','btn-members-add-user',
    'view-devices',
    'people-offer-idle','btn-people-show-qr','people-offer-loading','people-offer-ready',
    'people-offer-qr-canvas','people-offer-meta','people-offer-ice-warning',
    'btn-people-scan-answer','btn-people-upload-answer','btn-people-regen-qr','people-answer-file-input',
    'devices-scanner-box','devices-scan-video','devices-scan-status',
    'btn-devices-toggle-scan','btn-devices-upload-qr','devices-qr-file-input',
    'devices-answer-wrap','devices-answer-qr-canvas','devices-answer-code',
    'people-rooms-list',
    'view-transfers','btn-transfers-add-people','btn-transfers-send','transfers-peers-strip','transfers-dropzone','transfers-dropzone-sub',
    'stat-tx-total','stat-tx-active','stat-tx-complete','stat-tx-bytes',
    'transfers-empty','transfers-empty-title','transfers-empty-copy','btn-transfers-empty-cta','transfers-grid',
    'view-search','page-search-input','page-search-results',
    'view-settings','settings-avatar-preview','btn-settings-upload-avatar','btn-settings-remove-avatar','settings-avatar-input','settings-display-name','settings-username','settings-custom-status',
    'toggle-auto-scroll','toggle-compact-bubbles','toggle-aos','toggle-auto-pip','toggle-keepalive-audio','btn-settings-pip',
    'settings-sw-status','settings-network-status','settings-wakelock-status','btn-settings-offline','btn-settings-install',
    'accent-swatches','input-custom-accent',
    'toggle-notif-desktop','notif-permission-label','toggle-notif-badges','btn-request-notif-perm','settings-muted-list',
    'settings-peer-id','settings-role-summary','settings-connection-summary','btn-settings-open-devices',
    'settings-storage-estimate','settings-msg-count','btn-settings-clear','btn-settings-leave',
    'view-notfound',
    'search-modal','modal-search-input','btn-close-search-modal','btn-search-open-full','modal-search-results',
    'direct-qr-modal','btn-close-direct-qr','direct-step-prep','direct-step-qr','direct-step-scan',
    'host-qr-meta','host-qr-canvas','host-ice-warning',
    'btn-host-open-scanner','btn-host-upload-qr','btn-host-save-qr','host-qr-file-input',
    'host-offer-text','btn-copy-offer','host-answer-paste','btn-host-apply-paste',
    'host-scan-status','btn-host-close-scanner','host-scan-video','btn-host-scan-upload-qr',
    'ios-install-modal','btn-close-ios-install',
    'simple-chat-modal','simple-chat-title','simple-chat-status','btn-close-simple-chat',
    'simple-chat-messages','simple-chat-form','simple-chat-input','btn-simple-chat-send',
    'profile-popover','emoji-popover','notif-popover','btn-clear-notifs','notif-list','context-menu',
    'keepalive-miniplayer','pip-canvas','pip-video','miniplayer-room-label','miniplayer-status-label','btn-pip-toggle','btn-miniplayer-close',
    'toast-banner','meta-theme-color',
  ];

  function cacheDom() {
    IDS.forEach((id) => {
      el[id] = document.getElementById(id);
    });
  }

  // ---------------------------------------------------------------------------
  // Theme & Dynamic Accent Engine
  // ---------------------------------------------------------------------------
  function hexToRgb(hex) {
    const clean = (hex || '#9ee822').replace('#', '').trim();
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
    const num = parseInt(full, 16);
    if (!Number.isFinite(num)) return { r: 158, g: 232, b: 34 };
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  }

  function shiftBrightness({ r, g, b }, delta) {
    const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
    return `rgb(${clamp(r + delta)}, ${clamp(g + delta)}, ${clamp(b + delta)})`;
  }

  function computeContrastFg({ r, g, b }) {
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.6 ? '#070709' : '#ffffff';
  }

  function resolveEffectiveTheme(mode) {
    if (mode === 'light') return 'light';
    if (mode === 'dark') return 'dark';
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
  }

  function applyThemeAndAccent() {
    const effective = resolveEffectiveTheme(state.prefs.theme);
    document.documentElement.setAttribute('data-theme', effective);
    if (el['meta-theme-color']) {
      el['meta-theme-color'].setAttribute('content', effective === 'light' ? '#f4f5f8' : '#07070a');
    }

    const hex = /^#[0-9a-fA-F]{6}$/.test(state.prefs.accent) ? state.prefs.accent : '#9ee822';
    const rgb = hexToRgb(hex);
    const root = document.documentElement.style;
    root.setProperty('--accent', hex);
    root.setProperty('--accent-hover', shiftBrightness(rgb, effective === 'dark' ? 18 : -16));
    root.setProperty('--accent-fg', computeContrastFg(rgb));
    root.setProperty('--accent-soft', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.13 : 0.14})`);
    root.setProperty('--accent-soft-strong', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.2 : 0.23})`);
    root.setProperty('--accent-border', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.42 : 0.36})`);
    root.setProperty('--accent-glow', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.2 : 0.26})`);

    document.querySelectorAll('[data-theme-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-theme-mode') === state.prefs.theme);
    });
    document.querySelectorAll('[data-accent-color]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-accent-color').toLowerCase() === hex.toLowerCase());
    });
    if (el['input-custom-accent']) {
      el['input-custom-accent'].value = hex;
    }
    if (state.roomId || state.miniplayerOpen) drawPipCanvasFrame();
  }

  // ---------------------------------------------------------------------------
  // IndexedDB Persistence Layer
  // ---------------------------------------------------------------------------
  let dbPromise = null;
  let opfsWritableSupported = null; // null = unknown, true/false after probe

  function resetDatabaseHandle() {
    dbPromise = null;
  }

  function openDatabase() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (evt) => {
        const db = evt.target.result;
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
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => resetDatabaseHandle();
        db.onversionchange = () => {
          try { db.close(); } catch (_err) {}
          resetDatabaseHandle();
        };
        resolve(db);
      };
      req.onerror = () => {
        resetDatabaseHandle();
        reject(req.error || new Error('IndexedDB open failed'));
      };
      req.onblocked = () => {
        resetDatabaseHandle();
        reject(new Error('IndexedDB blocked'));
      };
    });
    return dbPromise;
  }

  async function runIdbOp(fn) {
    try {
      const db = await openDatabase();
      return await fn(db);
    } catch (err) {
      if (err && (err.name === 'InvalidStateError' || err.name === 'UnknownError')) {
        resetDatabaseHandle();
        const db = await openDatabase();
        return await fn(db);
      }
      throw err;
    }
  }

  function opfsFileNameForKey(key) {
    return `lb-${encodeURIComponent(String(key)).replace(/%/g, '_')}.bin`;
  }

  async function getOpfsDir() {
    if (opfsWritableSupported === false) return null;
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      opfsWritableSupported = false;
      return null;
    }
    try {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle('lanbridge-files', { create: true });
    } catch (_err) {
      opfsWritableSupported = false;
      return null;
    }
  }

  async function opfsCreateWriter(key) {
    const dir = await getOpfsDir();
    if (!dir) return null;
    const fileName = opfsFileNameForKey(key);
    try {
      const handle = await dir.getFileHandle(fileName, { create: true });
      if (typeof handle.createWritable !== 'function') {
        opfsWritableSupported = false;
        try { await dir.removeEntry(fileName); } catch (_e) {}
        return null;
      }
      const writable = await handle.createWritable();
      opfsWritableSupported = true;
      return { fileName, handle, writable };
    } catch (err) {
      try { await dir.removeEntry(fileName); } catch (_e) {}
      if (err && (err.name === 'NotSupportedError' || err.name === 'SecurityError' || err.name === 'TypeError')) {
        opfsWritableSupported = false;
      }
      return null;
    }
  }

  async function opfsReadFileDetailed(fileName) {
    if (!fileName) return { file: null, errorName: 'InvalidFileName' };
    try {
      if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
        return { file: null, errorName: 'OpfsUnavailable' };
      }
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('lanbridge-files', { create: false });
      const handle = await dir.getFileHandle(fileName, { create: false });
      const file = await handle.getFile();
      return { file, errorName: '' };
    } catch (err) {
      return { file: null, errorName: (err && err.name) || 'ReadError' };
    }
  }

  async function opfsDeleteFile(fileName) {
    if (!fileName) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') return;
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('lanbridge-files', { create: false });
      await dir.removeEntry(fileName);
    } catch (_err) {}
  }

  async function idbPut(storeName, value) {
    try {
      return await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
      }));
    } catch (_err) {
      return false;
    }
  }

  async function idbPutDetailed(storeName, value) {
    try {
      await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
      }));
      return { ok: true, errorName: '' };
    } catch (err) {
      return { ok: false, errorName: (err && err.name) || 'WriteError' };
    }
  }

  async function idbPutBatch(storeName, items) {
    if (!items || items.length === 0) return { ok: true, errorName: '' };
    try {
      await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        for (let i = 0; i < items.length; i++) store.put(items[i]);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB batch write failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB batch write aborted'));
      }));
      return { ok: true, errorName: '' };
    } catch (err) {
      return { ok: false, errorName: (err && err.name) || 'WriteError' };
    }
  }

  async function idbReadTransferBlobDetailed(transferKey, mime) {
    if (!transferKey) return { blob: null, errorName: 'InvalidKey' };
    try {
      const prefix = `${transferKey}:`;
      const parts = [];
      let subParts = [];
      let foundCount = 0;

      // Primary key range scan reads zero-padded keys in exact numeric order with low peak RAM
      await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction('chunks', 'readonly');
        const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
        const req = tx.objectStore('chunks').openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const val = cursor.value;
            if (val && val.data) {
              subParts.push(val.data);
              foundCount++;
              if (subParts.length >= 16) {
                parts.push(new Blob(subParts));
                subParts = [];
              }
            }
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB cursor failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB cursor aborted'));
      }));

      if (subParts.length > 0) {
        parts.push(new Blob(subParts));
        subParts = [];
      }

      if (foundCount > 0) {
        return { blob: new Blob(parts, { type: mime || 'application/octet-stream' }), errorName: '' };
      }

      // Fallback for any older unpadded chunk keys
      const storedChunks = await idbGetAllByIndex('chunks', 'by_transfer', transferKey);
      if (!storedChunks.length) return { blob: null, errorName: 'NotFound' };
      storedChunks.sort((a, b) => a.idx - b.idx);
      return { blob: new Blob(storedChunks.map((c) => c.data), { type: mime || 'application/octet-stream' }), errorName: '' };
    } catch (err) {
      return { blob: null, errorName: (err && err.name) || 'ReadError' };
    }
  }

  async function idbReadTransferBlob(transferKey, mime) {
    const res = await idbReadTransferBlobDetailed(transferKey, mime);
    return res.blob;
  }

  async function idbGetDetailed(storeName, key) {
    try {
      const value = await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB read aborted'));
      }));
      return { value, errorName: '' };
    } catch (err) {
      return { value: null, errorName: (err && err.name) || 'ReadError' };
    }
  }

  async function idbGet(storeName, key) {
    const res = await idbGetDetailed(storeName, key);
    return res.value;
  }

  async function idbGetAll(storeName) {
    try {
      return await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
      }));
    } catch (_err) {
      return [];
    }
  }

  async function idbGetAllByIndex(storeName, indexName, key) {
    try {
      return await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const idx = tx.objectStore(storeName).index(indexName);
        const req = idx.getAll(key);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error('IndexedDB index read failed'));
      }));
    } catch (_err) {
      return [];
    }
  }

  async function idbDelete(storeName, key) {
    try {
      return await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB delete failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB delete aborted'));
      }));
    } catch (_err) {
      return false;
    }
  }

  async function idbDeleteByIndex(storeName, indexName, key) {
    try {
      return await runIdbOp((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const idx = tx.objectStore(storeName).index(indexName);
        const req = idx.openKeyCursor(IDBKeyRange.only(key));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            tx.objectStore(storeName).delete(cursor.primaryKey);
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error || new Error('IndexedDB index delete failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB index delete aborted'));
      }));
    } catch (_err) {
      return false;
    }
  }

  async function persistRoomState() {
    if (!state.roomId) return;
    const knownPeersArr = Array.from(state.knownPeers.values()).map((p) => ({
      id: p.id,
      name: p.name,
      username: p.username || '',
      customStatus: p.customStatus || '',
      avatar: isSafeAvatarUrl(p.avatar) ? p.avatar : '',
      toneIndex: p.toneIndex || 0,
      pairKey: typeof p.pairKey === 'string' ? p.pairKey : '',
      lastSeen: p.lastSeen || Date.now(),
    }));
    await idbPut('rooms', {
      roomId: state.roomId,
      knownPeers: knownPeersArr,
      updatedAt: Date.now(),
    });
    try {
      localStorage.setItem(STORAGE_KEYS.ACTIVE_ROOM, state.roomId);
    } catch (_err) {}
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
      replyTo: msg.replyTo || null,
      reactions: msg.reactions || {},
      editedAt: msg.editedAt || null,
      deleted: !!msg.deleted,
    };
    await idbPut('messages', record);
  }

  async function persistFileBlob(uid, blob, meta) {
    if (!uid || !blob) return { ok: false, errorName: 'EmptyBlob' };
    return idbPutDetailed('files', {
      uid,
      roomId: state.roomId,
      storage: 'blob',
      blob,
      name: meta.name || 'file',
      mime: meta.mime || 'application/octet-stream',
      size: blob.size,
      updatedAt: Date.now(),
    });
  }

  async function persistChunkedFileManifest(uid, transferKey, meta) {
    if (!uid || !transferKey) return { ok: false, errorName: 'InvalidManifest' };
    return idbPutDetailed('files', {
      uid,
      roomId: state.roomId,
      storage: 'chunks',
      transferKey,
      name: meta.name || 'file',
      mime: meta.mime || 'application/octet-stream',
      size: Number(meta.size) || 0,
      chunkCount: Number(meta.chunkCount) || 0,
      updatedAt: Date.now(),
    });
  }

  async function persistOpfsFileManifest(uid, fileName, meta) {
    if (!uid || !fileName) return { ok: false, errorName: 'InvalidManifest' };
    return idbPutDetailed('files', {
      uid,
      roomId: state.roomId,
      storage: 'opfs',
      fileName,
      name: meta.name || 'file',
      mime: meta.mime || 'application/octet-stream',
      size: Number(meta.size) || 0,
      updatedAt: Date.now(),
    });
  }

  async function deleteStoredFileData(uid) {
    if (!uid) return;
    state.liveFileBlobs.delete(uid);
    const previewUrl = state.previewUrls.get(uid);
    if (previewUrl) {
      try { URL.revokeObjectURL(previewUrl); } catch (_err) {}
      state.previewUrls.delete(uid);
    }
    const fileRec = await idbGet('files', uid);
    if (fileRec && fileRec.storage === 'opfs' && fileRec.fileName) {
      await opfsDeleteFile(fileRec.fileName);
    } else if (fileRec && fileRec.storage === 'chunks' && fileRec.transferKey) {
      await idbDeleteByIndex('chunks', 'by_transfer', fileRec.transferKey);
    }
    await idbDelete('files', uid);
  }

  async function clearRoomStorage(roomId) {
    if (!roomId) return;
    const msgs = await idbGetAllByIndex('messages', 'by_room', roomId);
    for (let i = 0; i < msgs.length; i++) {
      const uid = msgs[i].uid;
      await deleteStoredFileData(uid);
      await idbDelete('messages', uid);
    }
  }

  // ---------------------------------------------------------------------------
  // Identity, Preferences & Formatting Utilities
  // ---------------------------------------------------------------------------
  function randomCode(len) {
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

  function generateRoomId() {
    return `RM-${randomCode(4)}-${randomCode(4)}`;
  }

  function ensurePersistentPeerIdentity() {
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

  function defaultDeviceName() {
    const ua = navigator.userAgent || '';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/Android/i.test(ua)) return 'Android';
    if (/Mac/i.test(ua)) return 'Mac';
    if (/Win/i.test(ua)) return 'PC';
    return 'Device';
  }

  function sanitizeUsername(raw) {
    return (raw || '')
      .toLowerCase()
      .replace(/^@+/, '')
      .replace(/[^a-z0-9_.-]/g, '')
      .slice(0, 24);
  }

  function getInitials(name) {
    const parts = (name || 'P').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'P';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  function isSafeAvatarUrl(val) {
    return typeof val === 'string' && /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(val) && val.length < 100000;
  }

  function processAvatarImageFile(file) {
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

  function renderAvatarContents(container, name, avatarUrl, options = {}) {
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

  async function handleAvatarFileSelected(file) {
    if (!file) return;
    try {
      const dataUrl = await processAvatarImageFile(file);
      saveProfile({ avatar: dataUrl });
      showToast('Profile picture updated');
    } catch (err) {
      showToast(err && err.message ? err.message : 'Could not update profile picture');
    }
  }

  function initProfile() {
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

  function saveProfile({ name, username, customStatus, avatar }) {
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

  function broadcastProfileUpdate() {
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

  function initPreferences() {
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

  function savePreferences() {
    try {
      localStorage.setItem(STORAGE_KEYS.PREFS, JSON.stringify(state.prefs));
    } catch (_err) {}
  }

  function isConvoMuted(key) {
    return state.prefs.mutedConvos.includes(key);
  }

  function toggleMuteConvo(key) {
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

  function syncSelfIdentityUi() {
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

  function formatTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatTimeFull(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const val = bytes / Math.pow(1024, i);
    return `${i === 0 ? val : val.toFixed(1)} ${units[i]}`;
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return '';
    return `${formatBytes(bps)}/s`;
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
  function renderInlineFormatted(parent, text) {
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

  function buildMessageContentEl(rawText) {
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

  function appendHighlightedText(parent, text, query) {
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

  // ---------------------------------------------------------------------------
  // Toast & Notifications
  // ---------------------------------------------------------------------------
  let toastTimer = null;
  function showToast(message) {
    if (!el['toast-banner']) return;
    el['toast-banner'].textContent = message;
    el['toast-banner'].hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el['toast-banner'].hidden = true;
    }, 2600);
  }

  function pushNotification({ title, body, route, convoKey }) {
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

  function renderNotificationsPanel() {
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

  // ---------------------------------------------------------------------------
  // Real URL Router (History API)
  // ---------------------------------------------------------------------------
  function parseLocation() {
    const pathname = window.location.pathname || '/';
    const params = new URLSearchParams(window.location.search || '');
    if (pathname === '/' || pathname === '/index.html' || pathname === '/transfers' || pathname === '/chat' || pathname.startsWith('/dm/')) {
      return { view: 'transfers', target: 'all', category: 'general', query: '' };
    }
    if (pathname === '/people' || pathname === '/devices') {
      return { view: 'devices', target: 'all', category: 'general', query: '' };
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

  function navigate(path, { replace = false, flashUid = null } = {}) {
    if (window.location.pathname + window.location.search !== path) {
      if (replace) history.replaceState({}, '', path);
      else history.pushState({}, '', path);
    }
    closeMobileSidebar();
    closeAllPopovers();
    applyRoute({ flashUid });
  }

  function applyRoute({ flashUid = null } = {}) {
    const route = parseLocation();
    state.route = route;

    // Stop devices camera if leaving /devices
    if (route.view !== 'devices' && state.devicesScannerOpen) {
      stopDevicesScanner();
    }

    el['view-chat'].hidden = route.view !== 'chat';
    el['view-devices'].hidden = route.view !== 'devices';
    el['view-transfers'].hidden = route.view !== 'transfers';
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

  function flashMessage(uid) {
    const row = document.querySelector(`[data-msg-uid="${CSS.escape(uid)}"]`);
    if (row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.classList.remove('is-flash');
      void row.offsetWidth;
      row.classList.add('is-flash');
    }
  }

  function syncChatLayout() {
    const showMembers = state.activeTarget === 'all' && state.membersOpen;
    if (el['chat-layout']) el['chat-layout'].classList.toggle('members-collapsed', !showMembers);
    if (el['btn-toggle-members']) {
      el['btn-toggle-members'].hidden = state.activeTarget !== 'all';
      el['btn-toggle-members'].classList.toggle('is-active', showMembers);
    }
  }

  function openMobileSidebar() {
    el['app-sidebar'].classList.add('is-open');
    el['sidebar-backdrop'].hidden = false;
  }

  function closeMobileSidebar() {
    el['app-sidebar'].classList.remove('is-open');
    el['sidebar-backdrop'].hidden = true;
  }

  function closeAllPopovers() {
    if (el['profile-popover']) el['profile-popover'].hidden = true;
    if (el['emoji-popover']) el['emoji-popover'].hidden = true;
    if (el['notif-popover']) el['notif-popover'].hidden = true;
    if (el['context-menu']) el['context-menu'].hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Status & Settings Sync
  // ---------------------------------------------------------------------------
  function setStatus(text, kind = 'neutral') {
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

  function updateNetworkIndicator() {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (el['settings-network-status']) {
      el['settings-network-status'].textContent = offline ? 'Offline (Local Wi-Fi)' : 'Online';
    }
    syncSettingsUi();
  }

  function syncSettingsUi() {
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

  function applySettingsCategory(cat) {
    const activeCat = SETTINGS_CATS.has(cat) ? cat : 'general';
    document.querySelectorAll('[data-settings-cat]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-settings-cat') === activeCat);
    });
    document.querySelectorAll('[data-settings-panel]').forEach((panel) => {
      panel.hidden = panel.getAttribute('data-settings-panel') !== activeCat;
    });
  }

  function renderMutedListSettings() {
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

  function syncMuteButtonUi() {
    if (!el['btn-mute-convo']) return;
    const muted = isConvoMuted(state.activeTarget);
    el['btn-mute-convo'].classList.toggle('is-active', muted);
    el['btn-mute-convo'].title = muted ? 'Unmute conversation' : 'Mute conversation';
  }

  // ---------------------------------------------------------------------------
  // Sidebar & Members Rendering
  // ---------------------------------------------------------------------------
  function getEffectiveRoster() {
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

  function renderSidebar() {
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

  function renderMembersPanel() {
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

  // ---------------------------------------------------------------------------
  // Popovers (Profile, Emoji Picker, Notifications, Context Menu)
  // ---------------------------------------------------------------------------
  function positionFloatingEl(node, anchorEl) {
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

  function openProfilePopover(person, anchorEl) {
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

  function openEmojiPicker(anchorEl, onPick) {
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

  function openContextMenu(msg, x, y) {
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

  // ---------------------------------------------------------------------------
  // Global Search (Ctrl+K Modal & /search?q=...)
  // ---------------------------------------------------------------------------
  function collectSearchResults(rawQuery, category) {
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

  function renderSearchResults(rawQuery, category, container, isModal) {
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

  function openSearchModal() {
    if (!el['search-modal']) return;
    closeAllPopovers();
    el['search-modal'].hidden = false;
    state.modalSearchSelectedIdx = 0;
    el['modal-search-input'].value = '';
    renderSearchResults('', state.modalSearchCat, el['modal-search-results'], true);
    requestAnimationFrame(() => el['modal-search-input'].focus());
  }

  function closeSearchModal() {
    if (el['search-modal']) el['search-modal'].hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Wake Lock & Foreground Recovery
  // ---------------------------------------------------------------------------
  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
        syncSettingsUi();
      });
      syncSettingsUi();
    } catch (_err) {}
  }

  async function releaseWakeLock() {
    if (state.wakeLock) {
      try { await state.wakeLock.release(); } catch (_err) {}
      state.wakeLock = null;
    }
    syncSettingsUi();
  }

  function syncAlwaysOnScreenUi() {
    const on = Boolean(state.prefs.alwaysOnScreen);
    if (el['toggle-aos']) el['toggle-aos'].checked = on;
    if (el['btn-dock-aos']) {
      el['btn-dock-aos'].classList.toggle('is-active', on);
      el['btn-dock-aos'].setAttribute('aria-pressed', String(on));
      el['btn-dock-aos'].title = on ? 'Always On Screen: ON (tap to turn off)' : 'Always On Screen (Keep Awake)';
    }
  }

  async function setAlwaysOnScreen(enabled, { notify = true } = {}) {
    state.prefs.alwaysOnScreen = Boolean(enabled);
    savePreferences();
    syncAlwaysOnScreenUi();

    if (state.prefs.alwaysOnScreen) {
      await requestWakeLock();
      ensurePipStreamReady();
      if (state.pipStream) attachSilentAudioTrackIfPossible(state.pipStream);
      startKeepAliveAudio();
      startKeepAliveHeartbeat();
      startPipDrawLoop();
      if (notify) {
        showToast(state.wakeLock ? 'Always On Screen enabled' : 'Keep-Alive enabled (Screen Wake Lock unsupported here)');
      }
    } else {
      await releaseWakeLock();
      if (!state.miniplayerOpen && !isInSystemPip()) {
        stopKeepAliveAudio();
        stopPipDrawLoop();
      }
      if (notify) showToast('Always On Screen off');
    }
    syncSettingsUi();
  }

  function triggerForegroundRecovery() {
    probeAllPeersNow();
    pollPairMailboxesNow();
    if (state.prefs.alwaysOnScreen || getOnlinePeerCount() > 0) {
      requestWakeLock();
      if (state.prefs.keepAliveAudio) startKeepAliveAudio();
      if (state.prefs.alwaysOnScreen) ensurePipStreamReady();
      return;
    }
    if (!state.roomId) return;
    requestWakeLock();
  }

  function setupWakeLockVisibilityReacquire() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        triggerForegroundRecovery();
      } else if (document.visibilityState === 'hidden') {
        attemptAutoEnterPip();
      }
    });
    window.addEventListener('pagehide', () => {
      attemptAutoEnterPip();
    });
    window.addEventListener('blur', () => {
      // Only trigger when switching away from window/app with autoPip enabled
      if (state.prefs.autoPip && state.roomId && !state.pipDismissedByUser && !isInSystemPip()) {
        setTimeout(() => {
          if (!document.hasFocus()) attemptAutoEnterPip();
        }, 120);
      }
    });
    window.addEventListener('focus', triggerForegroundRecovery);
    window.addEventListener('pageshow', (evt) => {
      if (evt.persisted) triggerForegroundRecovery();
    });

    // Arm wake lock + silent keep-alive audio on interaction while connected or AOS is enabled
    const armOnce = () => {
      if (state.prefs.alwaysOnScreen) {
        requestWakeLock();
        ensurePipStreamReady();
        startKeepAliveAudio();
      } else if (getOnlinePeerCount() > 0) {
        requestWakeLock();
        if (state.prefs.keepAliveAudio) startKeepAliveAudio();
      }
      armAutoPipMedia();
    };
    document.addEventListener('pointerdown', armOnce, { passive: true });
    document.addEventListener('keydown', armOnce, { passive: true });
  }

  // ---------------------------------------------------------------------------
  // SDP Compression, Room Code Parsing & QR Rendering
  // ---------------------------------------------------------------------------
  function minifySDP(rawSdp) {
    const lines = rawSdp.replace(/\r\n/g, '\n').split('\n');
    const keepPrefixes = [
      'v=','o=','s=','t=','a=group:','a=msid-semantic:','m=application ',
      'c=','a=ice-ufrag:','a=ice-pwd:','a=ice-options:','a=fingerprint:',
      'a=setup:','a=mid:','a=sctp-port:','a=max-message-size:',
    ];
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('a=candidate:')) {
        if (/\s(typ host|typ srflx)\b/.test(line) && /\s(udp|UDP)\s/.test(line)) {
          kept.push(line);
        }
        continue;
      }
      if (keepPrefixes.some((p) => line.startsWith(p))) kept.push(line);
    }
    return kept.join('\r\n') + '\r\n';
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  function base64ToUint8(b64) {
    const binary = atob(b64.trim());
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  function encodeSignalPayload(description) {
    const cleanSdp = minifySDP(description.sdp || '');
    const payloadObj = { t: description.type === 'offer' ? 'o' : 'a', s: cleanSdp };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
    const compressed = window.pako ? window.pako.deflate(jsonBytes, { level: 9 }) : jsonBytes;
    const b64 = uint8ToBase64(compressed);
    return PAYLOAD_PREFIX + (window.pako ? 'Z:' : 'R:') + b64;
  }

  function decodeSignalPayload(rawText) {
    const trimmed = (rawText || '').trim();
    if (!trimmed.startsWith(PAYLOAD_PREFIX)) throw new Error('Invalid WebRTC QR code');
    const rest = trimmed.slice(PAYLOAD_PREFIX.length);
    const mode = rest.slice(0, 2);
    const b64 = rest.slice(2);
    const rawBytes = base64ToUint8(b64);
    const jsonBytes = mode === 'Z:' && window.pako ? window.pako.inflate(rawBytes) : rawBytes;
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
    return { type: parsed.t === 'o' ? 'offer' : 'answer', sdp: parsed.s };
  }

  function inspectLocalCandidates(sdp) {
    const lines = (sdp || '').split(/\r?\n/).filter((l) => l.startsWith('a=candidate:'));
    let ipv4Count = 0;
    let mdnsCount = 0;
    lines.forEach((l) => {
      if (/\.local\b/.test(l)) mdnsCount++;
      else if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(l)) ipv4Count++;
    });
    return { total: lines.length, ipv4Count, mdnsCount };
  }

  function renderQrToCanvas(canvas, text) {
    if (!canvas || !window.qrcode) return { size: 0, version: 0 };
    const qr = window.qrcode(0, 'L');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const quiet = 4;
    const totalModules = count + quiet * 2;
    const dpr = Math.max(2, window.devicePixelRatio || 2);
    const targetPx = Math.max(720, Math.round(360 * dpr));
    const scale = Math.max(6, Math.ceil(targetPx / totalModules));
    const size = totalModules * scale;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#000000';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
    return { size, version: qr.typeNumber || 0 };
  }

  function extractDecodedQrText(decoded) {
    if (!decoded) return '';
    if (decoded.data && decoded.data.trim()) return decoded.data.trim();
    return '';
  }

  function isSupportedQrText(text) {
    return Boolean(text && text.startsWith(PAYLOAD_PREFIX));
  }

  async function primeCameraPermissionForLocalIPs() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      s.getTracks().forEach((t) => t.stop());
    } catch (_err) {}
  }

  function stopCameraScanner() {
    if (state.scanRafId) {
      cancelAnimationFrame(state.scanRafId);
      state.scanRafId = null;
    }
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
  }

  function stopDevicesScanner() {
    stopCameraScanner();
    state.devicesScannerOpen = false;
    if (el['devices-scanner-box']) el['devices-scanner-box'].hidden = true;
    if (el['devices-scan-status']) el['devices-scan-status'].hidden = true;
    if (el['btn-devices-toggle-scan']) el['btn-devices-toggle-scan'].textContent = 'Scan QR';
  }

  async function startCameraScanner(videoEl, statusEl, onDecoded) {
    stopCameraScanner();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (statusEl) statusEl.textContent = 'Camera unavailable — use Upload QR Image or Manual Code.';
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      state.cameraStream = stream;
      videoEl.srcObject = stream;
      await videoEl.play();
      if (statusEl) statusEl.textContent = 'Point camera at a LanBridge QR code...';

      const offCanvas = document.createElement('canvas');
      const offCtx = offCanvas.getContext('2d', { willReadFrequently: true });
      const scanFrame = () => {
        if (!state.cameraStream) return;
        if (videoEl.readyState >= videoEl.HAVE_ENOUGH_DATA && window.jsQR) {
          offCanvas.width = videoEl.videoWidth;
          offCanvas.height = videoEl.videoHeight;
          offCtx.drawImage(videoEl, 0, 0, offCanvas.width, offCanvas.height);
          const img = offCtx.getImageData(0, 0, offCanvas.width, offCanvas.height);
          const decoded = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
          const text = extractDecodedQrText(decoded);
          if (isSupportedQrText(text)) {
            stopCameraScanner();
            onDecoded(text);
            return;
          }
        }
        state.scanRafId = requestAnimationFrame(scanFrame);
      };
      state.scanRafId = requestAnimationFrame(scanFrame);
    } catch (_err) {
      if (statusEl) statusEl.textContent = 'Camera blocked — use Upload QR Image or Manual Code.';
    }
  }

  function decodeQrFromImageFile(file) {
    return new Promise((resolve, reject) => {
      if (!window.jsQR) {
        reject(new Error('QR decoder not loaded yet'));
        return;
      }
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const canvas = document.createElement('canvas');
        const maxSide = 1400;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = window.jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' });
        const text = extractDecodedQrText(decoded);
        if (isSupportedQrText(text)) resolve(text);
        else reject(new Error('No valid LanBridge QR found in image'));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not read image'));
      };
      img.src = url;
    });
  }

  function downloadCanvasAsPng(canvas, filename) {
    if (!canvas) return;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    }, 'image/png');
  }

  // ---------------------------------------------------------------------------
  // WebRTC Helpers (Crash-Proof Backpressure)
  // ---------------------------------------------------------------------------
  function waitForIceGatheringComplete(pc) {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') { resolve(); return; }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      };
      const onChange = () => { if (pc.iceGatheringState === 'complete') finish(); };
      pc.addEventListener('icegatheringstatechange', onChange);
      const timer = setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
    });
  }

  function configureDataChannelBuffers(channel) {
    try {
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER;
    } catch (_err) {}
  }

  function waitForBufferLow(channel, targetBytes = FILE_BUFFER_LOW_WATER) {
    return new Promise((resolve, reject) => {
      if (!channel || channel.readyState !== 'open') { reject(new Error('Channel closed')); return; }
      if (channel.bufferedAmount <= targetBytes) { resolve(); return; }
      let done = false;
      const cleanup = () => {
        done = true;
        clearInterval(poll);
        clearTimeout(timeout);
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
      };
      const onLow = () => { if (!done && channel.bufferedAmount <= targetBytes) { cleanup(); resolve(); } };
      const onClose = () => { if (!done) { cleanup(); reject(new Error('Channel closed')); } };
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
      const poll = setInterval(onLow, 40);
      const timeout = setTimeout(() => {
        cleanup();
        if (!channel || channel.readyState !== 'open') reject(new Error('Channel closed'));
        else resolve();
      }, 30000);
    });
  }

  async function safeSendBinary(channel, packetBuffer) {
    if (!channel || channel.readyState !== 'open') throw new Error('Channel closed');
    if (channel.bufferedAmount >= FILE_BUFFER_HIGH_WATER) {
      await waitForBufferLow(channel, FILE_BUFFER_LOW_WATER);
    }
    for (let attempt = 0; attempt < 16; attempt++) {
      if (!channel || channel.readyState !== 'open') throw new Error('Channel closed');
      try {
        channel.send(packetBuffer);
        return;
      } catch (err) {
        if (attempt === 15) throw err;
        try {
          if (channel.bufferedAmount > FILE_BUFFER_LOW_WATER) {
            await waitForBufferLow(channel, FILE_BUFFER_LOW_WATER);
          } else {
            await new Promise((r) => setTimeout(r, Math.min(400, 40 * (attempt + 1))));
          }
        } catch (waitErr) {
          throw waitErr;
        }
      }
    }
  }

  function safeSendJson(channel, obj) {
    if (!channel || channel.readyState !== 'open') return false;
    try { channel.send(JSON.stringify(obj)); return true; } catch (_err) { return false; }
  }

  // ---------------------------------------------------------------------------
  // Equal-Peer Auto-Reconnect Signaling (/api/signal/* + BroadcastChannel)
  // ---------------------------------------------------------------------------
  function stopSignalingLoops() {
    if (state.signalPollTimer) { clearTimeout(state.signalPollTimer); state.signalPollTimer = null; }
    if (state.signalBroadcastChannel) {
      try { state.signalBroadcastChannel.close(); } catch (_err) {}
      state.signalBroadcastChannel = null;
    }
  }

  function generatePairKey() {
    const bytes = new Uint8Array(18);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function pairMailboxId(pairKey) {
    return pairKey ? `pair-${pairKey}` : '';
  }

  function sendPairSignal(toId, payload, explicitPairKey = '', attempt = 0) {
    const kp = state.knownPeers.get(toId);
    const pairKey = explicitPairKey || (kp && kp.pairKey) || '';
    const roomId = pairMailboxId(pairKey);
    if (!roomId || !toId) return false;
    if (attempt === 0 && state.signalBroadcastChannel) {
      try {
        state.signalBroadcastChannel.postMessage({
          kind: 'pair-signal',
          roomId,
          pairKey,
          fromId: state.selfId,
          fromName: state.selfName,
          toneIndex: state.selfToneIndex,
          toId,
          payload,
        });
      } catch (_err) {}
    }
    fetch('/api/signal/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId,
        fromId: state.selfId,
        fromName: state.selfName,
        toId,
        payload,
      }),
    })
      .then((res) => {
        if (!res.ok && attempt < 2) {
          setTimeout(() => sendPairSignal(toId, payload, pairKey, attempt + 1), 700);
        }
      })
      .catch(() => {
        if (attempt < 2) {
          setTimeout(() => sendPairSignal(toId, payload, pairKey, attempt + 1), 700);
        }
      });
    return true;
  }

  function leavePairMailbox(pairKey) {
    const roomId = pairMailboxId(pairKey);
    if (!roomId) return;
    fetch('/api/signal/leave', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, peerId: state.selfId }),
    }).catch(() => {});
  }

  function clearPeerReconnect(peerId, leaveMailbox = false) {
    const entry = state.reconnectingPeers.get(peerId);
    if (entry && entry.timeoutId) clearTimeout(entry.timeoutId);
    state.reconnectingPeers.delete(peerId);
    if (leaveMailbox) {
      const kp = state.knownPeers.get(peerId);
      if (kp && kp.pairKey) leavePairMailbox(kp.pairKey);
    }
  }

  function markIncomingPairReconnect(peerId, timeoutMs = 25000) {
    if (!peerId || state.reconnectingPeers.has(peerId)) return;
    const timeoutId = setTimeout(() => {
      if (!state.reconnectingPeers.has(peerId)) return;
      clearPeerReconnect(peerId, false);
      refreshPeerUi();
    }, timeoutMs);
    state.reconnectingPeers.set(peerId, { startedAt: Date.now(), timeoutId, passive: true, lastReqAt: 0 });
    refreshPeerUi();
    startPairListenerLoop();
  }

  function sendSignalToPeer(toId, payload) {
    const slot = state.peers.get(toId);
    const kp = state.knownPeers.get(toId);
    const pairKey = (slot && slot.pairKey) || (kp && kp.pairKey) || '';
    const packet = {
      kind: 'mesh-signal',
      roomId: state.roomId,
      fromId: state.selfId,
      fromName: state.selfName,
      toneIndex: state.selfToneIndex,
      toId,
      payload,
    };
    // Relay via any still-connected 3rd peer for 100% offline mesh auto-recovery
    state.peers.forEach((s) => {
      if (s.id !== toId && s.connected && s.dc && s.dc.readyState === 'open') {
        safeSendJson(s.dc, packet);
      }
    });
    if (pairKey) {
      sendPairSignal(toId, payload, pairKey);
      return;
    }
    if (state.signalBroadcastChannel) {
      try { state.signalBroadcastChannel.postMessage(packet); } catch (_err) {}
    }
  }

  async function handlePairSignalMessage(kp, msg) {
    if (!kp || !msg || !msg.fromId || msg.fromId === state.selfId || msg.fromId !== kp.id) return;
    if (msg.payload && msg.payload.type === 'reconnect-request') {
      const wasReconnecting = state.reconnectingPeers.has(kp.id);
      markIncomingPairReconnect(kp.id);
      if (state.selfId.localeCompare(kp.id) < 0) {
        maybeStartPairOffer(kp, true);
      } else if (!wasReconnecting) {
        sendPairSignal(kp.id, { type: 'reconnect-ack' }, kp.pairKey);
      }
      return;
    }
    if (msg.payload && msg.payload.type === 'reconnect-ack') {
      return;
    }
    if (msg.payload && msg.payload.type === 'offer') {
      markIncomingPairReconnect(kp.id);
    }
    await handleIncomingMeshSignal(msg.fromId, msg.fromName || kp.name, typeof msg.toneIndex === 'number' ? msg.toneIndex : (kp.toneIndex || 0), msg.payload, kp.pairKey);
  }

  function startSignalingForRoom(_roomId) {
    stopSignalingLoops();
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel('lanbridge-pair-signal');
        bc.onmessage = (evt) => {
          const data = evt && evt.data;
          if (!data || data.kind !== 'pair-signal' || data.toId !== state.selfId) return;
          const kp = state.knownPeers.get(data.fromId);
          if (!kp || !kp.pairKey || kp.pairKey !== data.pairKey) return;
          handlePairSignalMessage(kp, data);
        };
        state.signalBroadcastChannel = bc;
      } catch (_err) {}
    }
    startPairListenerLoop();
  }

  function getOfflinePairedDevices() {
    const list = [];
    state.knownPeers.forEach((kp, id) => {
      if (!kp || !kp.pairKey || id === state.selfId) return;
      const slot = state.peers.get(id);
      if (isPeerSlotAlive(slot)) return;
      list.push(kp);
    });
    return list;
  }

  function startPairListenerLoop() {
    if (state.pairPollTimer) clearTimeout(state.pairPollTimer);
    const schedule = (ms) => {
      if (state.pairPollTimer) clearTimeout(state.pairPollTimer);
      state.pairPollTimer = setTimeout(tick, ms);
    };
    const tick = async () => {
      const offlinePairs = getOfflinePairedDevices();
      if (offlinePairs.length > 0 && document.visibilityState === 'visible' && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        await pollPairMailboxesNow();
      }
      const fast = state.reconnectingPeers.size > 0;
      schedule(fast ? 1200 : 5000);
    };
    schedule(1000);
  }

  async function pollPairMailboxesNow() {
    if (state.pairPollBusy) return;
    const offlinePairs = getOfflinePairedDevices();
    if (offlinePairs.length === 0) return;
    state.pairPollBusy = true;
    try {
      for (let i = 0; i < offlinePairs.length; i++) {
        const kp = offlinePairs[i];
        const roomId = pairMailboxId(kp.pairKey);
        if (!roomId) continue;
        try {
          const url = `/api/signal/poll?roomId=${encodeURIComponent(roomId)}&peerId=${encodeURIComponent(state.selfId)}&name=${encodeURIComponent(state.selfName)}`;
          const res = await fetch(url, { cache: 'no-store' });
          if (!res.ok) continue;
          const data = await res.json();
          const recEntry = state.reconnectingPeers.get(kp.id);
          if (recEntry && !recEntry.passive && Date.now() - (recEntry.lastReqAt || 0) >= 4000) {
            recEntry.lastReqAt = Date.now();
            sendPairSignal(kp.id, { type: 'reconnect-request' }, kp.pairKey);
          }
          if (data && Array.isArray(data.peers)) {
            const peerPresent = data.peers.some((p) => p && p.peerId === kp.id);
            if (peerPresent && recEntry) {
              maybeStartPairOffer(kp);
            }
          }
          if (data && Array.isArray(data.messages)) {
            for (let j = 0; j < data.messages.length; j++) {
              await handlePairSignalMessage(kp, data.messages[j]);
            }
          }
        } catch (_err) {}
      }
    } finally {
      state.pairPollBusy = false;
    }
  }

  function maybeStartPairOffer(kp, forceReplaceStale = false) {
    if (!kp || !kp.pairKey) return;
    const existing = state.peers.get(kp.id);
    if (existing && isPeerSlotAlive(existing)) return;
    if (existing && existing.makingOffer) return;
    if (state.selfId.localeCompare(kp.id) >= 0) return;
    if (existing && !forceReplaceStale && existing.pc && (existing.pc.connectionState === 'connecting' || existing.pc.signalingState === 'have-local-offer')) {
      return;
    }
    if (existing) closePeerSlot(kp.id, true);
    const slot = createMeshPeerSlot(kp.id, kp.name, kp.toneIndex || 0, kp.pairKey);
    if (!slot.dc) wireMeshDataChannel(slot, slot.pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true }));
    slot.makingOffer = true;
    slot.pc
      .createOffer()
      .then((offer) => slot.pc.setLocalDescription(offer))
      .then(() => sendPairSignal(kp.id, { type: 'offer', sdp: slot.pc.localDescription }, kp.pairKey))
      .catch(() => closePeerSlot(kp.id, true))
      .finally(() => { slot.makingOffer = false; });
  }

  async function reconnectToPairedDevice(peerId) {
    const kp = state.knownPeers.get(peerId);
    if (!kp || !kp.pairKey) {
      showToast('Scan QR once more to enable one-tap reconnect');
      navigate('/people');
      return;
    }
    const existing = state.peers.get(peerId);
    if (existing && isPeerSlotAlive(existing)) {
      showToast(`${kp.name} is already connected`);
      return;
    }
    clearPeerReconnect(peerId, false);
    const timeoutId = setTimeout(() => {
      const entry = state.reconnectingPeers.get(peerId);
      if (!entry) return;
      clearPeerReconnect(peerId, false);
      const slot = state.peers.get(peerId);
      if (!isPeerSlotAlive(slot)) {
        if (entry.serverUnreachable) {
          showToast('Server is offline — use QR pairing to reconnect directly');
          navigate('/people');
        } else {
          showToast(`Could not reach ${kp.name} — make sure LanBridge is open on both devices`);
        }
        refreshPeerUi();
      }
    }, 35000);
    state.reconnectingPeers.set(peerId, { startedAt: Date.now(), timeoutId, passive: false, lastReqAt: Date.now(), serverUnreachable: false });
    refreshPeerUi();
    startPairListenerLoop();

    try {
      const res = await fetch('/api/signal/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: pairMailboxId(kp.pairKey),
          peerId: state.selfId,
          name: state.selfName,
          toneIndex: state.selfToneIndex,
        }),
      });
      if (!res.ok) throw new Error('Server unreachable');
      const data = await res.json();
      sendPairSignal(peerId, { type: 'reconnect-request' }, kp.pairKey);
      const peerPresent = data && Array.isArray(data.peers) && data.peers.some((p) => p && p.peerId === peerId);
      if (peerPresent && state.selfId.localeCompare(peerId) < 0) {
        maybeStartPairOffer(kp, true);
      }
      pollPairMailboxesNow();
      showToast(`Reconnecting to ${kp.name}...`);
    } catch (_err) {
      const entry = state.reconnectingPeers.get(peerId);
      if (entry) entry.serverUnreachable = true;
      sendPairSignal(peerId, { type: 'reconnect-request' }, kp.pairKey);
      showToast('Reconnect server is offline — retrying automatically (or use QR pairing)');
    }
  }

  async function joinHttpRoomSignal(roomId) {
    if (!roomId) return;
    try {
      const res = await fetch('/api/signal/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId, peerId: state.selfId, name: state.selfName, toneIndex: state.selfToneIndex }),
      });
      if (!res.ok) { state.serverSignalingAvailable = false; return; }
      const data = await res.json();
      state.serverSignalingAvailable = true;
      if (data && Array.isArray(data.peers)) reconcileDiscoveredPeers(data.peers);
    } catch (_err) {
      state.serverSignalingAvailable = false;
    }
  }

  function scheduleNextSignalPoll(delayMs) {
    if (state.signalPollTimer) clearTimeout(state.signalPollTimer);
    if (!state.roomId) return;
    state.signalPollTimer = setTimeout(pollSignalOnce, delayMs);
  }

  async function pollSignalOnce() {
    // Direct WebRTC QR mode: no HTTP room-code polling.
  }

  function reconcileDiscoveredPeers(peersList) {
    let changed = false;
    peersList.forEach((p) => {
      const id = p.peerId || p.id;
      if (!id || id === state.selfId) return;
      if (!state.knownPeers.has(id)) changed = true;
      ensureKnownPeer(id, p.name || 'Peer', p.toneIndex || 0);
      maybeConnectToMeshPeer(id, p.name || 'Peer', p.toneIndex || 0);
    });
    if (changed) {
      renderSidebar();
      renderMembersPanel();
      if (state.route.view === 'devices') renderDevicesView();
    }
  }

  function ensureKnownPeer(peerId, name, toneIndex) {
    if (!peerId || peerId === state.selfId) return null;
    let info = state.knownPeers.get(peerId);
    if (!info) {
      info = { id: peerId, name: name || 'Peer', username: '', customStatus: '', avatar: '', toneIndex: typeof toneIndex === 'number' ? toneIndex : 0, connected: false, lastSeen: Date.now() };
      state.knownPeers.set(peerId, info);
      persistRoomState();
    } else {
      if (name) info.name = name;
      if (typeof toneIndex === 'number') info.toneIndex = toneIndex;
      info.lastSeen = Date.now();
    }
    return info;
  }

  function isPeerSlotAlive(slot) {
    if (!slot || !slot.connected || !slot.dc || slot.dc.readyState !== 'open') return false;
    if (slot.pc) {
      const cs = slot.pc.connectionState;
      const is = slot.pc.iceConnectionState;
      if (cs === 'failed' || cs === 'closed' || cs === 'disconnected') return false;
      if (is === 'failed' || is === 'closed' || is === 'disconnected') return false;
    }
    return true;
  }

  function isPeerSlotReconnecting(slot) {
    if (!slot) return false;
    if (state.reconnectingPeers.has(slot.id)) return true;
    if (!slot.pc) return false;
    const cs = slot.pc.connectionState;
    const is = slot.pc.iceConnectionState;
    return cs === 'connecting' || cs === 'disconnected' || is === 'checking' || is === 'disconnected';
  }

  function getOnlinePeerCount() {
    let count = 0;
    state.peers.forEach((slot) => { if (isPeerSlotAlive(slot)) count++; });
    return count;
  }

  function refreshConnectionStatus() {
    const online = getOnlinePeerCount();
    let reconnecting = 0;
    state.peers.forEach((slot) => { if (!isPeerSlotAlive(slot) && slot.connected && isPeerSlotReconnecting(slot)) reconnecting++; });
    if (online > 0) setStatus(`${online} connected · Direct P2P`, 'connected');
    else if (reconnecting > 0) setStatus('Reconnecting · Direct P2P', 'connecting');
    else setStatus('Ready · Direct P2P', 'neutral');
    if (state.route.view === 'devices') renderDevicesView();
  }

  function refreshPeerUi() {
    refreshConnectionStatus();
    renderSidebar();
    renderMembersPanel();
    updateConversationHeader();
    if (state.route.view === 'transfers') renderTransfersPeersStrip();
    if (state.chatModalPeerId) updateSimpleChatStatus();
  }

  function clearPeerDisconnectTimer(slot) {
    if (slot && slot.disconnectTimer) {
      clearTimeout(slot.disconnectTimer);
      slot.disconnectTimer = null;
    }
  }

  function getPeerHealthInfo(slot) {
    if (!slot || !isPeerSlotAlive(slot)) {
      return { cls: 'is-stale', text: 'Offline' };
    }
    const missed = slot.missedPings || 0;
    const pongAge = slot.lastPongAt ? Date.now() - slot.lastPongAt : Infinity;
    if (missed >= 2) {
      return { cls: 'is-stale', text: `No reply (${missed}/5)` };
    }
    if (missed === 1 && pongAge > 6500) {
      return { cls: 'is-checking', text: 'Checking...' };
    }
    if (typeof slot.rttMs === 'number' && slot.rttMs > 250) {
      return { cls: 'is-slow', text: `Slow · ${slot.rttMs} ms` };
    }
    if (typeof slot.rttMs === 'number') {
      return { cls: 'is-ok', text: `Alive · ${slot.rttMs} ms` };
    }
    return { cls: 'is-checking', text: 'Checking...' };
  }

  function pulseHealthDotElement(dotEl) {
    if (!dotEl) return;
    dotEl.classList.remove('is-pulsing');
    void dotEl.offsetWidth;
    dotEl.classList.add('is-pulsing');
  }

  function updatePeerHealthDom(slot, pulse = false) {
    if (!slot || !slot.id) return;
    const info = getPeerHealthInfo(slot);
    document.querySelectorAll(`[data-peer-health-dot="${CSS.escape(slot.id)}"]`).forEach((dot) => {
      dot.className = `live-health-dot ${info.cls}`;
      if (pulse) pulseHealthDotElement(dot);
    });
    document.querySelectorAll(`[data-peer-health-text="${CSS.escape(slot.id)}"]`).forEach((txt) => {
      txt.textContent = info.text;
    });
  }

  function updateHeroHealthIndicator(pulse = false) {
    const btn = el['btn-live-health-check'];
    const dot = el['live-health-dot'];
    const label = el['live-health-label'];
    if (!btn || !dot || !label) return;
    const aliveSlots = [];
    state.peers.forEach((s) => { if (isPeerSlotAlive(s)) aliveSlots.push(s); });
    if (aliveSlots.length === 0) {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    const now = Date.now();
    let worstCls = 'is-ok';
    let maxMissed = 0;
    let hasOverduePing = false;
    let maxRtt = null;
    aliveSlots.forEach((s) => {
      const m = s.missedPings || 0;
      const pongAge = s.lastPongAt ? now - s.lastPongAt : Infinity;
      if (m > maxMissed) maxMissed = m;
      if (m === 1 && pongAge > 6500) hasOverduePing = true;
      if (typeof s.rttMs === 'number' && (maxRtt === null || s.rttMs > maxRtt)) maxRtt = s.rttMs;
    });
    if (maxMissed >= 2) {
      worstCls = 'is-stale';
      label.textContent = `No reply (${maxMissed}/5)`;
    } else if (hasOverduePing) {
      worstCls = 'is-checking';
      label.textContent = 'Checking...';
    } else if (maxRtt !== null && maxRtt > 250) {
      worstCls = 'is-slow';
      label.textContent = `Slow · ${maxRtt} ms`;
    } else if (maxRtt !== null) {
      worstCls = 'is-ok';
      label.textContent = `Alive · ${maxRtt} ms`;
    } else {
      worstCls = 'is-checking';
      label.textContent = 'Checking...';
    }
    dot.className = `live-health-dot ${worstCls}`;
    if (pulse) pulseHealthDotElement(dot);
  }

  function probePeerSlot(slot) {
    if (!slot || !slot.dc) return;
    if (slot.dc.readyState === 'closing' || slot.dc.readyState === 'closed') {
      closePeerSlot(slot.id, false);
      return;
    }
    if (slot.pc && (slot.pc.connectionState === 'failed' || slot.pc.connectionState === 'closed' || slot.pc.iceConnectionState === 'failed' || slot.pc.iceConnectionState === 'closed')) {
      closePeerSlot(slot.id, false);
      return;
    }
    if (slot.connected && slot.dc.readyState === 'open') {
      const now = Date.now();
      slot.lastPingSentAt = now;
      const ok = safeSendJson(slot.dc, { kind: 'ping', ts: now });
      updatePeerHealthDom(slot, true);
      if (!ok) {
        slot.missedPings = (slot.missedPings || 0) + 1;
        if (slot.missedPings >= 2) closePeerSlot(slot.id, false);
      }
    }
  }

  function probeAllPeersNow() {
    Array.from(state.peers.values()).forEach((slot) => probePeerSlot(slot));
    updateHeroHealthIndicator(true);
    refreshPeerUi();
  }

  function triggerIceRestart(slot) {
    if (!slot || !slot.pc || !state.peers.has(slot.id)) return;
    if (slot.makingOffer) return;
    const now = Date.now();
    if (slot.lastIceRestartAt && now - slot.lastIceRestartAt < 4000) return;
    slot.lastIceRestartAt = now;
    // Glare-free: smaller peerId creates the ICE-restart offer; larger peerId asks via signal
    if (state.selfId.localeCompare(slot.id) >= 0) {
      const kp = state.knownPeers.get(slot.id);
      if (kp && kp.pairKey) sendSignalToPeer(slot.id, { type: 'reconnect-request' });
      return;
    }
    try {
      if (typeof slot.pc.restartIce === 'function') slot.pc.restartIce();
      slot.makingOffer = true;
      slot.pc
        .createOffer({ iceRestart: true })
        .then((offer) => slot.pc.setLocalDescription(offer))
        .then(() => {
          const pkt = { type: 'offer', iceRestart: true, sdp: slot.pc.localDescription };
          if (slot.dc && slot.dc.readyState === 'open') {
            safeSendJson(slot.dc, {
              kind: 'mesh-signal',
              roomId: state.roomId,
              fromId: state.selfId,
              fromName: state.selfName,
              toneIndex: state.selfToneIndex,
              toId: slot.id,
              payload: pkt,
            });
          }
          sendSignalToPeer(slot.id, pkt);
        })
        .catch(() => {})
        .finally(() => { slot.makingOffer = false; });
    } catch (_err) {
      slot.makingOffer = false;
    }
  }

  function scheduleAutoReconnect(peerId, attempt = 0) {
    if (!peerId || state.manualDisconnects.has(peerId)) return;
    const kp = state.knownPeers.get(peerId);
    if (!kp || !kp.pairKey) return;
    const existing = state.peers.get(peerId);
    if (isPeerSlotAlive(existing)) return;
    const prev = state.autoReconnectTimers.get(peerId);
    if (prev) clearTimeout(prev);
    const delays = [1500, 3000, 6000, 10000, 15000];
    const delay = delays[Math.min(attempt, delays.length - 1)];
    const t = setTimeout(() => {
      state.autoReconnectTimers.delete(peerId);
      if (state.manualDisconnects.has(peerId)) return;
      const curKp = state.knownPeers.get(peerId);
      if (!curKp || !curKp.pairKey) return;
      const curSlot = state.peers.get(peerId);
      if (isPeerSlotAlive(curSlot)) return;
      // Silent retry via BroadcastChannel, 3rd-peer mesh, and server mailbox if reachable
      sendSignalToPeer(peerId, { type: 'reconnect-request' });
      if (state.selfId.localeCompare(peerId) < 0) maybeStartPairOffer(curKp, false);
      pollPairMailboxesNow();
      if (attempt < 12) scheduleAutoReconnect(peerId, attempt + 1);
    }, delay);
    state.autoReconnectTimers.set(peerId, t);
  }

  function handlePeerTransportStateChange(slot) {
    if (!slot || !slot.pc || !state.peers.has(slot.id)) return;
    const cs = slot.pc.connectionState;
    const is = slot.pc.iceConnectionState;

    if (cs === 'closed' || is === 'closed') {
      closePeerSlot(slot.id, false);
      return;
    }

    if (cs === 'failed' || is === 'failed') {
      if (!slot.iceRestartAttempted) {
        slot.iceRestartAttempted = true;
        triggerIceRestart(slot);
        if (!slot.disconnectTimer) {
          slot.disconnectTimer = setTimeout(() => {
            slot.disconnectTimer = null;
            if (!state.peers.has(slot.id)) return;
            if (!isPeerSlotAlive(slot)) closePeerSlot(slot.id, false);
          }, 8000);
        }
        return;
      }
      closePeerSlot(slot.id, false);
      return;
    }

    if (cs === 'disconnected' || is === 'disconnected') {
      const kp = state.knownPeers.get(slot.id);
      if (kp) kp.connected = false;
      refreshPeerUi();
      probePeerSlot(slot);
      triggerIceRestart(slot);
      if (!slot.disconnectTimer) {
        slot.disconnectTimer = setTimeout(() => {
          slot.disconnectTimer = null;
          if (!state.peers.has(slot.id)) return;
          if (!isPeerSlotAlive(slot)) closePeerSlot(slot.id, false);
        }, 15000);
      }
      return;
    }

    if (cs === 'connected' || is === 'connected' || is === 'completed') {
      slot.iceRestartAttempted = false;
      clearPeerDisconnectTimer(slot);
      if (slot.connected && slot.dc && slot.dc.readyState === 'open') {
        const kp = state.knownPeers.get(slot.id);
        if (kp) kp.connected = true;
      }
      refreshPeerUi();
    }
  }

  function attachPeerConnectionMonitors(slot) {
    if (!slot || !slot.pc) return;
    const onChange = () => handlePeerTransportStateChange(slot);
    slot.pc.onconnectionstatechange = onChange;
    slot.pc.oniceconnectionstatechange = onChange;
  }

  // ---------------------------------------------------------------------------
  // WebRTC Peer Mesh Management
  // ---------------------------------------------------------------------------
  function closePeerSlot(peerId, suppressNotice = false) {
    const slot = state.peers.get(peerId);
    if (!slot) return;
    clearPeerDisconnectTimer(slot);
    const wasConnected = slot.connected;
    slot.connected = false;
    state.peers.delete(peerId);

    slot.incomingFiles.forEach((rec) => {
      rec.aborted = true;
      rec.coalesceParts = [];
      rec.coalesceBytes = 0;
      if (rec.msg && !rec.msg.complete) {
        rec.msg.failed = true;
        persistMessageRecord(rec.msg);
      }
      if (rec.opfsWriter) {
        try { rec.opfsWriter.abort().catch(() => {}); } catch (_e) {}
      }
      if (rec.opfsFileName) {
        opfsDeleteFile(rec.opfsFileName);
      }
      idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
    });
    slot.incomingFiles.clear();

    if (slot.dc) {
      slot.dc.onopen = slot.dc.onmessage = slot.dc.onclose = slot.dc.onerror = null;
      try { slot.dc.close(); } catch (_err) {}
    }
    if (slot.pc) {
      slot.pc.onicecandidate = slot.pc.onconnectionstatechange = slot.pc.oniceconnectionstatechange = slot.pc.ondatachannel = null;
      try { slot.pc.close(); } catch (_err) {}
    }
    const kp = state.knownPeers.get(peerId);
    if (kp) kp.connected = false;

    if (wasConnected && !suppressNotice) {
      showToast(`${slot.name} disconnected — trying to reconnect...`);
    }
    if (!suppressNotice && !state.manualDisconnects.has(peerId)) {
      scheduleAutoReconnect(peerId, 0);
    }
    if (getOnlinePeerCount() === 0 && !state.prefs.alwaysOnScreen && !state.miniplayerOpen) {
      stopKeepAliveAudio();
      releaseWakeLock();
    }
    refreshPeerUi();
  }

  function createMeshPeerSlot(peerId, name, toneIndex, pairKey = '') {
    const existing = state.peers.get(peerId);
    if (existing) {
      if (pairKey) existing.pairKey = pairKey;
      return existing;
    }

    const pc = new RTCPeerConnection({ iceServers: [] });
    const slot = {
      id: peerId,
      name: name || 'Peer',
      username: '',
      customStatus: '',
      toneIndex: typeof toneIndex === 'number' ? toneIndex : 0,
      pairKey: pairKey || '',
      pc,
      dc: null,
      connected: false,
      makingOffer: false,
      nextOutSeq: 1,
      incomingFiles: new Map(),
      pendingCandidates: [],
      lastActivityAt: Date.now(),
      lastPingSentAt: 0,
      lastPongAt: 0,
      rttMs: null,
      missedPings: 0,
      disconnectTimer: null,
    };
    state.peers.set(peerId, slot);

    pc.onicecandidate = (evt) => {
      if (evt.candidate) sendSignalToPeer(peerId, { type: 'candidate', candidate: evt.candidate });
    };
    pc.ondatachannel = (evt) => wireMeshDataChannel(slot, evt.channel);
    attachPeerConnectionMonitors(slot);
    return slot;
  }

  function maybeConnectToMeshPeer(peerId, name, toneIndex) {
    if (!peerId || peerId === state.selfId) return;
    const existing = state.peers.get(peerId);
    if (existing && (existing.connected || existing.makingOffer)) return;
    if (state.selfId.localeCompare(peerId) >= 0) return;

    const kp = state.knownPeers.get(peerId);
    const slot = createMeshPeerSlot(peerId, name, toneIndex, (kp && kp.pairKey) || '');
    if (!slot.dc) wireMeshDataChannel(slot, slot.pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true }));
    slot.makingOffer = true;
    slot.pc
      .createOffer()
      .then((offer) => slot.pc.setLocalDescription(offer))
      .then(() => sendSignalToPeer(peerId, { type: 'offer', sdp: slot.pc.localDescription }))
      .catch(() => closePeerSlot(peerId, true))
      .finally(() => { slot.makingOffer = false; });
  }

  async function flushPendingCandidates(slot) {
    if (!slot || !slot.pc || !slot.pc.remoteDescription || !Array.isArray(slot.pendingCandidates)) return;
    const queue = slot.pendingCandidates.splice(0, slot.pendingCandidates.length);
    for (let i = 0; i < queue.length; i++) {
      try { await slot.pc.addIceCandidate(new RTCIceCandidate(queue[i])); } catch (_e) {}
    }
  }

  async function handleIncomingMeshSignal(fromId, fromName, toneIndex, payload, pairKey = '') {
    if (!payload || !fromId || fromId === state.selfId) return;
    ensureKnownPeer(fromId, fromName, toneIndex);
    let slot = state.peers.get(fromId);
    const isIceRestart = payload.type === 'offer' && payload.iceRestart === true;
    if (payload.type === 'offer' && !isIceRestart && slot && !isPeerSlotAlive(slot) && slot.pc && slot.pc.signalingState !== 'have-local-offer') {
      closePeerSlot(fromId, true);
      slot = null;
    }
    if (!slot) slot = createMeshPeerSlot(fromId, fromName, toneIndex, pairKey);
    else {
      if (fromName) slot.name = fromName;
      if (pairKey) slot.pairKey = pairKey;
    }

    try {
      if (payload.type === 'offer' && payload.sdp) {
        if (!isIceRestart && isPeerSlotAlive(slot)) return;
        await slot.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await flushPendingCandidates(slot);
        const answer = await slot.pc.createAnswer();
        await slot.pc.setLocalDescription(answer);
        const ansPkt = { type: 'answer', sdp: slot.pc.localDescription };
        if (isIceRestart && slot.dc && slot.dc.readyState === 'open') {
          safeSendJson(slot.dc, {
            kind: 'mesh-signal',
            roomId: state.roomId,
            fromId: state.selfId,
            fromName: state.selfName,
            toneIndex: state.selfToneIndex,
            toId: fromId,
            payload: ansPkt,
          });
        }
        sendSignalToPeer(fromId, ansPkt);
      } else if (payload.type === 'answer' && payload.sdp) {
        if (slot.pc.signalingState === 'have-local-offer') {
          await slot.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          await flushPendingCandidates(slot);
        }
      } else if (payload.type === 'candidate' && payload.candidate) {
        if (slot.pc.remoteDescription) {
          await slot.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } else {
          if (!Array.isArray(slot.pendingCandidates)) slot.pendingCandidates = [];
          slot.pendingCandidates.push(payload.candidate);
        }
      }
    } catch (_err) {}
  }

  function buildActivePeerList() {
    const list = [{ peerId: state.selfId, name: state.selfName, toneIndex: state.selfToneIndex }];
    state.peers.forEach((slot) => {
      if (slot.connected) list.push({ peerId: slot.id, name: slot.name, toneIndex: slot.toneIndex });
    });
    return list;
  }

  function wireMeshDataChannel(slot, dc) {
    slot.dc = dc;
    configureDataChannelBuffers(dc);
    attachPeerConnectionMonitors(slot);

    dc.onopen = () => {
      configureDataChannelBuffers(dc);
      const wasConnected = slot.connected;
      slot.connected = true;
      slot.lastActivityAt = Date.now();
      slot.missedPings = 0;
      clearPeerDisconnectTimer(slot);
      state.peers.set(slot.id, slot);
      const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
      if (kp) {
        kp.connected = true;
        if (kp.pairKey) clearPeerReconnect(slot.id, true);
      }

      safeSendJson(dc, {
        kind: 'peer-hello',
        peerId: state.selfId,
        name: state.selfName,
        username: state.selfUsername,
        customStatus: state.selfCustomStatus,
        avatar: state.selfAvatar,
        toneIndex: state.selfToneIndex,
        roomId: state.roomId,
      });
      safeSendJson(dc, { kind: 'peer-list', peers: buildActivePeerList() });
      const recentUids = state.messages
        .filter((m) => m.direction !== 'system' && m.kind !== 'file' && m.uid)
        .slice(-200)
        .map((m) => m.uid);
      safeSendJson(dc, { kind: 'history-digest', uids: recentUids });

      state.manualDisconnects.delete(slot.id);
      const prevAuto = state.autoReconnectTimers.get(slot.id);
      if (prevAuto) { clearTimeout(prevAuto); state.autoReconnectTimers.delete(slot.id); }
      startKeepAliveHeartbeat();
      requestWakeLock();
      if (state.prefs.keepAliveAudio) startKeepAliveAudio();
      refreshPeerUi();
      resetPeopleQrPanels();
      if (!wasConnected) {
        showToast(`${slot.name} connected`);
        pushNotification({ title: 'Peer connected', body: `${slot.name} connected via WebRTC`, route: `/dm/${encodeURIComponent(slot.id)}`, convoKey: slot.id });
      }
    };

    dc.onmessage = (evt) => {
      slot.lastActivityAt = Date.now();
      slot.missedPings = 0;
      if (slot.disconnectTimer) {
        clearPeerDisconnectTimer(slot);
        const kp = state.knownPeers.get(slot.id);
        if (kp && slot.connected) kp.connected = true;
        refreshPeerUi();
      }
      if (evt.data instanceof ArrayBuffer || ArrayBuffer.isView(evt.data)) {
        const view = evt.data instanceof ArrayBuffer
          ? new Uint8Array(evt.data)
          : new Uint8Array(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength);
        if (view.byteLength < 4) return;
        const seq = new DataView(view.buffer, view.byteOffset, 4).getUint32(0, false);
        const payload = view.subarray(4);
        handleIncomingFileChunk(slot, seq, payload);
        return;
      }

      let packet;
      try { packet = JSON.parse(evt.data); } catch (_err) { return; }

      if (packet.kind === 'ping') { safeSendJson(dc, { kind: 'pong', ts: packet.ts || Date.now() }); return; }
      if (packet.kind === 'pong') {
        const now = Date.now();
        slot.lastPongAt = now;
        const sentTs = Number(packet.ts);
        if (Number.isFinite(sentTs) && sentTs > 0 && now >= sentTs && now - sentTs < 30000) {
          slot.rttMs = Math.max(1, Math.round(now - sentTs));
        }
        updatePeerHealthDom(slot, true);
        updateHeroHealthIndicator(true);
        refreshConnectionStatus();
        return;
      }

      if (packet.kind === 'pair-key' && typeof packet.pairKey === 'string' && packet.pairKey.length >= 16) {
        const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
        if (kp) {
          kp.pairKey = packet.pairKey;
          slot.pairKey = packet.pairKey;
          if (isPeerSlotAlive(slot)) clearPeerReconnect(slot.id, true);
          persistRoomState();
          refreshPeerUi();
        }
        return;
      }

      if (packet.kind === 'peer-hello' || packet.kind === 'profile-update') {
        if (packet.peerId && packet.peerId !== state.selfId && slot.id !== packet.peerId && slot.id.startsWith('direct-')) {
          const oldId = slot.id;
          state.peers.delete(oldId);
          state.knownPeers.delete(oldId);
          const stale = state.peers.get(packet.peerId);
          if (stale && stale !== slot) {
            try { if (stale.dc) stale.dc.close(); if (stale.pc) stale.pc.close(); } catch (_err) {}
          }
          slot.id = packet.peerId;
          state.peers.set(slot.id, slot);
        }
        if (packet.name) slot.name = packet.name;
        if (typeof packet.username === 'string') slot.username = packet.username;
        if (typeof packet.customStatus === 'string') slot.customStatus = packet.customStatus;
        if (typeof packet.avatar === 'string') slot.avatar = isSafeAvatarUrl(packet.avatar) ? packet.avatar : '';
        if (typeof packet.toneIndex === 'number') slot.toneIndex = packet.toneIndex;
        const kp = ensureKnownPeer(slot.id, slot.name, slot.toneIndex);
        if (kp) {
          kp.connected = isPeerSlotAlive(slot);
          if (typeof packet.username === 'string') kp.username = packet.username;
          if (typeof packet.customStatus === 'string') kp.customStatus = packet.customStatus;
          if (typeof packet.avatar === 'string') kp.avatar = isSafeAvatarUrl(packet.avatar) ? packet.avatar : '';
          if (typeof packet.pairKey === 'string' && packet.pairKey.length >= 16 && !kp.pairKey) {
            kp.pairKey = packet.pairKey;
          }
          if (!kp.pairKey && state.selfId.localeCompare(slot.id) < 0) {
            kp.pairKey = generatePairKey();
          }
          if (kp.pairKey) {
            slot.pairKey = kp.pairKey;
            clearPeerReconnect(slot.id, true);
            safeSendJson(dc, { kind: 'pair-key', peerId: state.selfId, pairKey: kp.pairKey });
          }
        }
        persistRoomState();
        renderSidebar();
        renderMembersPanel();
        renderMessages();
        updateConversationHeader();
        if (state.route.view === 'devices') renderDevicesView();
        if (state.route.view === 'transfers') renderTransfersPeersStrip();
        return;
      }

      if (packet.kind === 'peer-list' && Array.isArray(packet.peers)) {
        reconcileDiscoveredPeers(packet.peers);
        return;
      }

      if (packet.kind === 'mesh-signal') {
        if (packet.toId === state.selfId && packet.fromId) {
          if (packet.payload && packet.payload.type === 'reconnect-request') {
            const kp = state.knownPeers.get(packet.fromId);
            if (kp) handlePairSignalMessage(kp, packet);
          } else {
            handleIncomingMeshSignal(packet.fromId, packet.fromName || 'Peer', packet.toneIndex || 0, packet.payload);
          }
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
              m.direction !== 'system' && m.kind !== 'file' && m.uid && !peerHas.has(m.uid) &&
              (m.targetId === 'all' || !m.targetId || m.targetId === slot.id || m.fromId === slot.id)
          )
          .slice(-80)
          .map((m) => ({
            uid: m.uid, kind: m.kind, fromId: m.fromId, fromName: m.fromName, toneIndex: m.toneIndex,
            targetId: m.targetId || 'all', body: m.body, ts: m.timestamp, bytes: m.bytes,
            replyTo: m.replyTo || null, reactions: m.reactions || {}, editedAt: m.editedAt || null, deleted: !!m.deleted,
          }));
        if (missing.length > 0) safeSendJson(dc, { kind: 'history-patch', items: missing });
        return;
      }

      if (packet.kind === 'history-patch' && Array.isArray(packet.items)) {
        let added = 0;
        packet.items.forEach((item) => {
          if (!item || !item.uid || state.messageUids.has(item.uid)) return;
          if (item.targetId && item.targetId !== 'all' && item.targetId !== state.selfId && item.fromId !== state.selfId) return;
          insertMessageObject({
            uid: item.uid, direction: item.fromId === state.selfId ? 'out' : 'in',
            kind: item.kind === 'json' ? 'json' : 'text',
            fromId: item.fromId || slot.id, fromName: item.fromName || slot.name,
            toneIndex: typeof item.toneIndex === 'number' ? item.toneIndex : slot.toneIndex,
            targetId: item.targetId || 'all', body: item.body, timestamp: item.ts || Date.now(),
            bytes: item.bytes || 0, replyTo: item.replyTo || null, reactions: item.reactions || {},
            editedAt: item.editedAt || null, deleted: !!item.deleted,
          }, { skipRender: true, persist: true });
          added++;
        });
        if (added > 0) { state.messages.sort((a, b) => a.timestamp - b.timestamp); renderMessages(); }
        return;
      }

      if (packet.kind === 'msg-react' && packet.uid && packet.emoji) {
        applyReactionLocal(packet.uid, packet.emoji, packet.fromId || slot.id, !!packet.add);
        return;
      }

      if (packet.kind === 'msg-edit' && packet.uid) {
        const m = state.messages.find((x) => x.uid === packet.uid);
        if (m && m.fromId === (packet.fromId || slot.id)) {
          m.body = String(packet.body || '');
          m.editedAt = packet.editedAt || Date.now();
          persistMessageRecord(m);
          renderMessages();
        }
        return;
      }

      if (packet.kind === 'msg-delete' && packet.uid) {
        const m = state.messages.find((x) => x.uid === packet.uid);
        if (m && m.fromId === (packet.fromId || slot.id)) {
          m.deleted = true;
          m.body = '';
          persistMessageRecord(m);
          renderMessages();
        }
        return;
      }

      if (packet.kind === 'file-start') { handleIncomingFileStart(slot, packet); return; }
      if (packet.kind === 'file-end') { handleIncomingFileEnd(slot, packet); return; }

      if (packet.kind === 'text' || packet.kind === 'json') {
        const isDm = packet.targetId && packet.targetId !== 'all';
        const convoKey = isDm ? (packet.fromId || slot.id) : 'all';
        const msg = addMessage({
          uid: packet.uid || `${slot.id}-${packet.ts || Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          direction: 'in', kind: packet.kind,
          fromId: packet.fromId || slot.id, fromName: packet.fromName || slot.name,
          toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : slot.toneIndex,
          targetId: packet.targetId || 'all', body: packet.body,
          timestamp: packet.ts || Date.now(), bytes: evt.data.length,
          replyTo: packet.replyTo || null, reactions: {},
        });
        const chatOpenForPeer = Boolean(
          state.chatModalPeerId === convoKey &&
          el['simple-chat-modal'] &&
          !el['simple-chat-modal'].hidden
        );
        if (msg && chatOpenForPeer) {
          state.unreadCounts.set(convoKey, 0);
          renderSimpleChatMessages(true);
        } else if (msg && !(state.route.view === 'chat' && state.activeTarget === convoKey)) {
          state.unreadCounts.set(convoKey, (state.unreadCounts.get(convoKey) || 0) + 1);
          renderSidebar();
          if (state.route.view === 'transfers') renderTransfersPeersStrip();
          if (state.route.view === 'devices') renderDevicesView();
          const bodyText = msg.kind === 'json' ? JSON.stringify(msg.body) : String(msg.body);
          showToast(`${msg.fromName}: ${bodyText.slice(0, 60)}${bodyText.length > 60 ? '...' : ''}`);
          pushNotification({
            title: isDm ? `${msg.fromName} (Chat)` : `${msg.fromName}`,
            body: bodyText,
            route: '/',
            convoKey,
          });
        }
      }
    };

    dc.onclose = () => closePeerSlot(slot.id, false);
    dc.onerror = () => closePeerSlot(slot.id, false);
  }

  // ---------------------------------------------------------------------------
  // Room Lifecycle
  // ---------------------------------------------------------------------------
  async function enterRoom(roomId, options = {}) {
    if (!roomId) return;
    if (state.roomId && state.roomId !== roomId) closeAllPeerConnections();

    state.roomId = roomId;
    state.messages = [];
    state.messageUids.clear();
    state.knownPeers.clear();
    revokePreviewUrls();

    const savedRoom = await idbGet('rooms', roomId);
    if (savedRoom && Array.isArray(savedRoom.knownPeers)) {
      savedRoom.knownPeers.forEach((p) => {
        if (p && p.id && p.id !== state.selfId) {
          state.knownPeers.set(p.id, {
            id: p.id, name: p.name || 'Peer', username: p.username || '',
            customStatus: p.customStatus || '', avatar: isSafeAvatarUrl(p.avatar) ? p.avatar : '',
            toneIndex: typeof p.toneIndex === 'number' ? p.toneIndex : 0,
            pairKey: typeof p.pairKey === 'string' ? p.pairKey : '',
            connected: false, lastSeen: p.lastSeen || 0,
          });
        }
      });
    }

    const savedMsgs = await idbGetAllByIndex('messages', 'by_room', roomId);
    savedMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    for (let i = 0; i < savedMsgs.length; i++) {
      const m = savedMsgs[i];
      if (!m || !m.uid) continue;
      if (m.kind === 'file' && !m.complete && !m.failed) {
        m.failed = true;
        await idbPut('messages', m);
      }
      if (!m.reactions) m.reactions = {};
      insertMessageObject(m, { skipRender: true, persist: false });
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
    renderSidebar();
    renderMembersPanel();
    updateConversationHeader();
    renderMessages();
    if (state.route.view === 'devices') renderDevicesView();
    if (state.route.view === 'transfers') renderTransfersDashboard();
    refreshConnectionStatus();

    await requestWakeLock();
    startSignalingForRoom(roomId);
    ensurePipStreamReady();
    registerAutoPipMediaSession();
    syncMiniplayerUi();

    if (options.navigateTo) navigate(options.navigateTo);
  }

  async function createNewRoom({ goToDevices = false } = {}) {
    const newRoomId = generateRoomId();
    await enterRoom(newRoomId, { navigateTo: goToDevices ? '/people' : '/' });
    showToast(`Created room ${newRoomId}`);
  }

  async function restoreSavedRoomOnBoot() {
    let savedRoomId = '';
    try { savedRoomId = localStorage.getItem(STORAGE_KEYS.ACTIVE_ROOM) || ''; } catch (_err) {}
    await enterRoom(savedRoomId || DEFAULT_LOCAL_STORE_ID);
  }

  function closeAllPeerConnections() {
    stopSignalingLoops();
    Array.from(state.peers.keys()).forEach((id) => closePeerSlot(id, true));
    state.peers.clear();
    if (state.pendingDirectInvite) {
      try { if (state.pendingDirectInvite.dc) state.pendingDirectInvite.dc.close(); if (state.pendingDirectInvite.pc) state.pendingDirectInvite.pc.close(); } catch (_err) {}
      state.pendingDirectInvite = null;
    }
    if (state.pendingDirectJoin) {
      try { if (state.pendingDirectJoin.dc) state.pendingDirectJoin.dc.close(); if (state.pendingDirectJoin.pc) state.pendingDirectJoin.pc.close(); } catch (_err) {}
      state.pendingDirectJoin = null;
    }
  }

  async function leaveAndForgetRoom() {
    const oldStore = state.roomId || DEFAULT_LOCAL_STORE_ID;
    state.knownPeers.forEach((_kp, id) => state.manualDisconnects.add(id));
    state.autoReconnectTimers.forEach((t) => clearTimeout(t));
    state.autoReconnectTimers.clear();
    stopDevicesScanner();
    closeAllPeerConnections();
    state.knownPeers.clear();
    await idbPut('rooms', { roomId: oldStore, knownPeers: [], updatedAt: Date.now() });
    await hideMiniplayer({ forceExitPip: true });
    stopPipDrawLoop();
    releaseWakeLock();
    resetPeopleQrPanels();
    syncSelfIdentityUi();
    setStatus('Ready · Direct P2P', 'neutral');
    renderSidebar();
    renderMembersPanel();
    renderMessages();
    if (state.route.view === 'devices') renderDevicesView();
    if (state.route.view === 'transfers') renderTransfersDashboard();
    showToast('Disconnected and cleared peers');
  }

  async function deleteRoomById(roomId) {
    if (!roomId) return;
    const wasCurrent = state.roomId === roomId;
    try {
      await fetch(`/api/signal/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' });
    } catch (_err) {}
    await clearRoomStorage(roomId);
    await idbDelete('rooms', roomId);

    if (wasCurrent) {
      stopDevicesScanner();
      closeAllPeerConnections();
      state.roomId = null;
      state.knownPeers.clear();
      state.messages = [];
      state.messageUids.clear();
      state.unreadCounts.clear();
      state.outgoingFileQueue = [];
      state.isSendingFile = false;
      revokePreviewUrls();
      try { localStorage.removeItem(STORAGE_KEYS.ACTIVE_ROOM); } catch (_err) {}
      await hideMiniplayer({ forceExitPip: true });
      stopPipDrawLoop();
      releaseWakeLock();
      syncSelfIdentityUi();
      setStatus('Ready on local device', 'neutral');
      renderSidebar();
      renderMembersPanel();
      renderMessages();
      if (state.route.view === 'transfers') renderTransfersDashboard();
    }

    if (state.route.view === 'devices') renderDevicesView();
    showToast(`Deleted ${roomId}`);
  }

  // ---------------------------------------------------------------------------
  // People View (Pure Direct WebRTC QR Offer/Answer Pairing)
  // ---------------------------------------------------------------------------
  function resetPeopleQrPanels() {
    if (el['people-offer-idle']) el['people-offer-idle'].hidden = Boolean(state.pendingDirectInvite);
    if (el['people-offer-loading']) el['people-offer-loading'].hidden = true;
    if (el['people-offer-ready']) el['people-offer-ready'].hidden = !state.pendingDirectInvite;
    if (el['devices-answer-wrap'] && !state.pendingDirectJoin) el['devices-answer-wrap'].hidden = true;
  }

  async function removePeerById(peerId) {
    if (!peerId) return;
    state.manualDisconnects.add(peerId);
    const prevAuto = state.autoReconnectTimers.get(peerId);
    if (prevAuto) { clearTimeout(prevAuto); state.autoReconnectTimers.delete(peerId); }
    clearPeerReconnect(peerId, true);
    closePeerSlot(peerId, true);
    state.peers.delete(peerId);
    state.knownPeers.delete(peerId);
    await persistRoomState();
    refreshPeerUi();
    if (state.route.view === 'devices') renderDevicesView();
    showToast('Device removed');
  }

  async function generateInlineOfferQr() {
    if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
    if (state.pendingDirectInvite) {
      try {
        if (state.pendingDirectInvite.dc) state.pendingDirectInvite.dc.close();
        if (state.pendingDirectInvite.pc) state.pendingDirectInvite.pc.close();
      } catch (_err) {}
      state.pendingDirectInvite = null;
    }

    if (el['people-offer-idle']) el['people-offer-idle'].hidden = true;
    if (el['people-offer-ready']) el['people-offer-ready'].hidden = true;
    if (el['people-offer-loading']) el['people-offer-loading'].hidden = false;

    await primeCameraPermissionForLocalIPs();
    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel(DATA_CHANNEL_NAME, { ordered: true });
    configureDataChannelBuffers(dc);
    const tempId = `direct-${randomCode(5).toLowerCase()}`;
    state.pendingDirectInvite = { tempId, pc, dc, offerCode: '' };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc);
      const code = encodeSignalPayload(pc.localDescription);
      state.pendingDirectInvite.offerCode = code;
      const stats = inspectLocalCandidates(pc.localDescription.sdp);
      if (el['people-offer-ice-warning']) {
        el['people-offer-ice-warning'].hidden = !(stats.ipv4Count === 0 && stats.mdnsCount > 0);
      }
      renderQrToCanvas(el['people-offer-qr-canvas'], code);
      if (el['people-offer-meta']) el['people-offer-meta'].textContent = 'Have the other person scan this QR';
      if (el['people-offer-loading']) el['people-offer-loading'].hidden = true;
      if (el['people-offer-ready']) el['people-offer-ready'].hidden = false;
    } catch (_err) {
      state.pendingDirectInvite = null;
      if (el['people-offer-loading']) el['people-offer-loading'].hidden = true;
      if (el['people-offer-idle']) el['people-offer-idle'].hidden = false;
      showToast('Could not generate WebRTC QR');
    }
  }

  function renderDevicesView() {
    const listEl = el['people-rooms-list'];
    if (!listEl) return;
    resetPeopleQrPanels();

    const roster = getEffectiveRoster();
    listEl.innerHTML = '';

    if (roster.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'people-empty-state';
      const txt = document.createElement('p');
      txt.className = 'muted-copy';
      txt.textContent = 'No devices paired yet. Tap Show My QR or Scan QR to connect directly.';
      empty.appendChild(txt);
      listEl.appendChild(empty);
      return;
    }

    roster
      .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name))
      .forEach((peer) => {
        const row = document.createElement('div');
        row.className = 'device-row';

        const iconWrap = createDeviceIconEl(peer.connected, peer.connecting);

        const info = document.createElement('div');
        info.className = 'device-row-info';
        const nm = document.createElement('span');
        nm.className = 'device-row-name';
        nm.textContent = peer.name;
        const meta = document.createElement('span');
        meta.className = 'device-row-meta';
        if (peer.connected) {
          const slot = state.peers.get(peer.id);
          const health = getPeerHealthInfo(slot);
          const line = document.createElement('span');
          line.className = 'peer-health-line';
          const hDot = document.createElement('span');
          hDot.className = `live-health-dot ${health.cls}`;
          hDot.setAttribute('data-peer-health-dot', peer.id);
          const hTxt = document.createElement('span');
          hTxt.setAttribute('data-peer-health-text', peer.id);
          hTxt.textContent = health.text;
          line.appendChild(hDot);
          line.appendChild(hTxt);
          meta.appendChild(line);
        } else {
          meta.textContent = peer.connecting ? 'Reconnecting...' : 'Offline';
        }
        info.appendChild(nm);
        info.appendChild(meta);

        const actions = document.createElement('div');
        actions.className = 'people-room-actions';

        const kp = state.knownPeers.get(peer.id);
        const isReconnecting = state.reconnectingPeers.has(peer.id);
        if (peer.connected) {
          actions.appendChild(createChatActionButton(peer.id));
        } else if (kp && kp.pairKey) {
          const reconBtn = document.createElement('button');
          reconBtn.type = 'button';
          reconBtn.className = 'btn-primary btn-xs';
          reconBtn.textContent = isReconnecting ? 'Connecting...' : 'Reconnect';
          reconBtn.disabled = isReconnecting;
          reconBtn.addEventListener('click', () => reconnectToPairedDevice(peer.id));
          actions.appendChild(reconBtn);
        }

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'btn-danger btn-xs';
        rmBtn.textContent = 'Remove';
        let confirmTimer = null;
        rmBtn.addEventListener('click', async () => {
          if (rmBtn.dataset.confirming !== '1') {
            rmBtn.dataset.confirming = '1';
            rmBtn.textContent = 'Confirm?';
            confirmTimer = setTimeout(() => {
              rmBtn.dataset.confirming = '0';
              rmBtn.textContent = 'Remove';
            }, 4000);
            return;
          }
          if (confirmTimer) clearTimeout(confirmTimer);
          await removePeerById(peer.id);
        });
        actions.appendChild(rmBtn);

        row.appendChild(iconWrap);
        row.appendChild(info);
        row.appendChild(actions);
        listEl.appendChild(row);
      });
  }

  async function applyPairingCode(rawInput) {
    const trimmed = (rawInput || '').trim();
    if (!trimmed) { showToast('Invalid QR code'); return; }

    if (trimmed.startsWith(PAYLOAD_PREFIX)) {
      let desc;
      try { desc = decodeSignalPayload(trimmed); } catch (err) { showToast(err.message); return; }
      if (desc.type === 'answer') {
        await applyDirectAnswerCode(trimmed);
        return;
      }
      // Offer -> create Answer QR inline
      await primeCameraPermissionForLocalIPs();
      if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
      if (state.pendingDirectJoin) {
        try { if (state.pendingDirectJoin.pc) state.pendingDirectJoin.pc.close(); } catch (_err) {}
        state.pendingDirectJoin = null;
      }
      const pc = new RTCPeerConnection({ iceServers: [] });
      state.pendingDirectJoin = { pc, dc: null };
      pc.ondatachannel = (evt) => {
        const slot = {
          id: `direct-${randomCode(5).toLowerCase()}`,
          name: 'Direct Peer', username: '', customStatus: '', avatar: '',
          toneIndex: Math.floor(Math.random() * 5),
          pc, dc: evt.channel, connected: false, nextOutSeq: 1, incomingFiles: new Map(),
        };
        wireMeshDataChannel(slot, evt.channel);
        state.pendingDirectJoin = null;
      };
      await pc.setRemoteDescription(desc);
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      await waitForIceGatheringComplete(pc);
      const ansCode = encodeSignalPayload(pc.localDescription);
      el['devices-answer-wrap'].hidden = false;
      el['devices-answer-code'].value = ansCode;
      renderQrToCanvas(el['devices-answer-qr-canvas'], ansCode);
      showToast('Answer QR ready — have the other person scan it');
      return;
    }

    showToast('Unrecognized QR code (expected WebRTC QR)');
  }

  async function openDirectQrModal() {
    if (!state.roomId) await enterRoom(DEFAULT_LOCAL_STORE_ID);
    navigate('/people');
    generateInlineOfferQr();
  }

  async function applyDirectAnswerCode(rawCode) {
    if (!state.pendingDirectInvite) { showToast('Tap Show My QR first'); return; }
    try {
      const desc = decodeSignalPayload(rawCode);
      if (desc.type !== 'answer') throw new Error('Expected an Answer QR code');
      const { tempId, pc, dc } = state.pendingDirectInvite;
      await pc.setRemoteDescription(desc);
      const slot = {
        id: tempId, name: 'Direct Peer', username: '', customStatus: '', avatar: '',
        toneIndex: Math.floor(Math.random() * 5), pc, dc, connected: false,
        nextOutSeq: 1, incomingFiles: new Map(),
      };
      wireMeshDataChannel(slot, dc);
      state.pendingDirectInvite = null;
      resetPeopleQrPanels();
      closeDirectQrModal();
      showToast('Connecting peer via WebRTC...');
    } catch (err) {
      showToast(err.message || 'Invalid answer QR code');
    }
  }

  function closeDirectQrModal() {
    stopCameraScanner();
    if (el['direct-qr-modal']) el['direct-qr-modal'].hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Chat Feed, Rich Messaging & Interactions
  // ---------------------------------------------------------------------------
  function updateConversationHeader() {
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

  function startReply(msg) {
    state.replyTo = {
      uid: msg.uid,
      fromName: msg.direction === 'out' ? 'You' : (msg.fromName || 'Peer'),
      snippet: msg.kind === 'file' ? `File: ${msg.name}` : String(msg.kind === 'json' ? JSON.stringify(msg.body) : msg.body).slice(0, 80),
    };
    syncReplyBanner();
    el['composer-input'].focus();
  }

  function syncReplyBanner() {
    if (!el['reply-banner']) return;
    if (!state.replyTo) { el['reply-banner'].hidden = true; return; }
    el['reply-banner-author'].textContent = state.replyTo.fromName;
    el['reply-banner-snippet'].textContent = state.replyTo.snippet;
    el['reply-banner'].hidden = false;
  }

  function applyReactionLocal(uid, emoji, actorId, add) {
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

  function toggleReaction(msg, emoji) {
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

  function saveEditedMessage(msg, newBody) {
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

  function deleteOwnMessage(msg) {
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

  function insertMessageObject(msg, opts = {}) {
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

  function addMessage(msg) {
    return insertMessageObject(msg, { skipRender: false, persist: true });
  }

  function getVisibleMessages() {
    return state.messages.filter((msg) => {
      if (state.streamFilter === 'files' && msg.kind !== 'file') return false;
      if (msg.direction === 'system') return state.activeTarget === 'all';
      if (state.activeTarget === 'all') return !msg.targetId || msg.targetId === 'all';
      const isOutToTarget = msg.direction === 'out' && msg.targetId === state.activeTarget;
      const isInFromTarget = msg.direction === 'in' && msg.fromId === state.activeTarget && msg.targetId === state.selfId;
      return isOutToTarget || isInFromTarget;
    });
  }

  function renderMessages() {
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

  function hasAnyOpenConnection() {
    return getOnlinePeerCount() > 0;
  }

  function sendPayload() {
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

  function insertFormatting(fmt) {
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

  function autoGrowComposer() {
    const ta = el['composer-input'];
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(160, ta.scrollHeight)}px`;
  }

  // ---------------------------------------------------------------------------
  // Disk-Backed File Transfers + Live Speed + Transfers Dashboard
  // ---------------------------------------------------------------------------
  function updateTransferSpeed(msg) {
    const now = Date.now();
    const prev = state.transferSpeeds.get(msg.uid);
    if (!prev) {
      state.transferSpeeds.set(msg.uid, { lastBytes: msg.transferred, lastTs: now, bps: 0 });
      return 0;
    }
    const dt = (now - prev.lastTs) / 1000;
    if (dt >= 0.25) {
      const instant = (msg.transferred - prev.lastBytes) / dt;
      prev.bps = prev.bps ? prev.bps * 0.6 + instant * 0.4 : instant;
      prev.lastBytes = msg.transferred;
      prev.lastTs = now;
    }
    return prev.bps;
  }

  function clearFileProgressTimer(msgId) {
    if (!msgId) return;
    const timer = state.progressThrottleTimers.get(msgId);
    if (timer) {
      clearTimeout(timer);
      state.progressThrottleTimers.delete(msgId);
    }
  }

  function scheduleFileProgressUpdate(msg) {
    if (!msg || !msg.id) return;
    if (state.progressThrottleTimers.has(msg.id)) return;
    const timer = setTimeout(() => {
      state.progressThrottleTimers.delete(msg.id);
      if (msg.complete || msg.failed) return;
      updateFileProgressInDom(msg);
    }, 80);
    state.progressThrottleTimers.set(msg.id, timer);
  }

  function getFileProgressMetaText(msg, pct, speed) {
    if (msg.failed) {
      return `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} · Failed`;
    }
    if (msg.complete) {
      return `${formatBytes(msg.size)} · ${msg.direction === 'in' ? `From ${msg.fromName || 'Peer'}` : 'Sent'}`;
    }
    const prefix = msg.direction === 'in' ? `From ${msg.fromName || 'Peer'} · ` : '';
    return `${prefix}${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)${speed ? ` · ${speed}` : ''}`;
  }

  function updateFileProgressInDom(msg) {
    const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
    const speed = !msg.complete && !msg.failed ? formatSpeed(updateTransferSpeed(msg)) : '';
    const statusText = getFileProgressMetaText(msg, pct, speed);

    document.querySelectorAll(`[data-file-bar="${msg.id}"]`).forEach((b) => { b.style.width = `${pct}%`; });
    document.querySelectorAll(`[data-file-status="${msg.id}"]`).forEach((l) => { l.textContent = statusText; });
    document.querySelectorAll(`[data-file-state="${msg.id}"]`).forEach((s) => {
      s.textContent = msg.failed ? 'Failed' : msg.complete ? 'Completed' : (msg.direction === 'out' ? `Sending ${pct}%` : `Receiving ${pct}%`);
    });
  }

  function createDeviceIconEl(isOnline, isConnecting) {
    const wrap = document.createElement('span');
    wrap.className = `ft-device-icon ${isOnline ? 'is-online' : ''}`;
    wrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4" stroke-linecap="round"/></svg>';
    const dot = document.createElement('span');
    dot.className = `presence-dot ${isOnline ? 'is-online' : isConnecting ? 'is-connecting' : ''}`;
    wrap.appendChild(dot);
    return wrap;
  }

  function createChatActionButton(peerId) {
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

  function updateSimpleChatStatus() {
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

  function openSimpleChat(peerId) {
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

  function closeSimpleChat() {
    if (!el['simple-chat-modal'] || el['simple-chat-modal'].hidden) return;
    el['simple-chat-modal'].hidden = true;
    state.chatModalPeerId = null;
  }

  function renderSimpleChatMessages(scrollToBottom = false) {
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

  function sendSimpleChatMessage() {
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

  function renderTransfersPeersStrip() {
    const strip = el['transfers-peers-strip'];
    const sub = el['transfers-dropzone-sub'];
    const roster = getEffectiveRoster();
    const online = roster.filter((p) => p.connected);
    const offlineReconnectable = roster.filter((p) => {
      if (p.connected) return false;
      const kp = state.knownPeers.get(p.id);
      return Boolean(kp && kp.pairKey);
    });

    if (sub) {
      if (online.length === 1) sub.textContent = `Sending to ${online[0].name} · Direct P2P`;
      else if (online.length > 1) sub.textContent = `Sending to all ${online.length} connected devices · Direct P2P`;
      else sub.textContent = offlineReconnectable.length > 0 ? 'Tap Reconnect below or add a device to start transferring' : 'No devices connected yet · Add a device to start transferring';
    }

    if (!strip) return;
    strip.innerHTML = '';

    const list = document.createElement('div');
    list.className = 'transfer-peers-strip-list';

    if (online.length === 0 && offlineReconnectable.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted-copy';
      empty.textContent = 'No connected devices yet — pair by QR to transfer files directly to everyone.';
      list.appendChild(empty);
    } else {
      online.forEach((peer) => {
        const item = document.createElement('div');
        item.className = 'transfer-peer-item';

        const iconWrap = createDeviceIconEl(true, false);

        const meta = document.createElement('div');
        meta.className = 'transfer-peer-meta';
        const nm = document.createElement('span');
        nm.className = 'transfer-peer-name';
        nm.textContent = peer.name;
        const st = document.createElement('span');
        st.className = 'transfer-peer-status peer-health-line';
        const slot = state.peers.get(peer.id);
        const health = getPeerHealthInfo(slot);
        const hDot = document.createElement('span');
        hDot.className = `live-health-dot ${health.cls}`;
        hDot.setAttribute('data-peer-health-dot', peer.id);
        const hTxt = document.createElement('span');
        hTxt.setAttribute('data-peer-health-text', peer.id);
        hTxt.textContent = health.text;
        st.appendChild(hDot);
        st.appendChild(hTxt);
        meta.appendChild(nm);
        meta.appendChild(st);

        item.appendChild(iconWrap);
        item.appendChild(meta);
        item.appendChild(createChatActionButton(peer.id));
        list.appendChild(item);
      });

      offlineReconnectable.forEach((peer) => {
        const isRec = state.reconnectingPeers.has(peer.id);
        const item = document.createElement('div');
        item.className = 'transfer-peer-item';

        const iconWrap = createDeviceIconEl(false, isRec);

        const meta = document.createElement('div');
        meta.className = 'transfer-peer-meta';
        const nm = document.createElement('span');
        nm.className = 'transfer-peer-name';
        nm.textContent = peer.name;
        const st = document.createElement('span');
        st.className = 'transfer-peer-status';
        st.textContent = isRec ? 'Reconnecting...' : 'Offline';
        meta.appendChild(nm);
        meta.appendChild(st);

        const reconBtn = document.createElement('button');
        reconBtn.type = 'button';
        reconBtn.className = 'btn-primary btn-xs';
        reconBtn.textContent = isRec ? 'Connecting...' : 'Reconnect';
        reconBtn.disabled = isRec;
        reconBtn.addEventListener('click', () => reconnectToPairedDevice(peer.id));

        item.appendChild(iconWrap);
        item.appendChild(meta);
        item.appendChild(reconBtn);
        list.appendChild(item);
      });
    }

    strip.appendChild(list);

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn-ghost btn-xs';
    addBtn.textContent = '+ Add Device';
    addBtn.addEventListener('click', () => navigate('/people'));
    strip.appendChild(addBtn);
  }

  function renderTransfersDashboard() {
    renderTransfersPeersStrip();
    if (!el['transfers-grid']) return;
    const allFiles = state.messages.filter((m) => m.kind === 'file');
    const active = allFiles.filter((m) => !m.complete && !m.failed);
    const complete = allFiles.filter((m) => m.complete);
    const totalBytes = allFiles.reduce((acc, m) => acc + (Number(m.size) || 0), 0);

    el['stat-tx-total'].textContent = String(allFiles.length);
    el['stat-tx-active'].textContent = String(active.length);
    el['stat-tx-complete'].textContent = String(complete.length);
    el['stat-tx-bytes'].textContent = formatBytes(totalBytes);

    const filtered = allFiles.filter((m) => {
      if (state.txFilter === 'in') return m.direction === 'in';
      if (state.txFilter === 'out') return m.direction === 'out';
      if (state.txFilter === 'active') return !m.complete && !m.failed;
      if (state.txFilter === 'complete') return m.complete;
      if (state.txFilter === 'failed') return m.failed;
      return true;
    });

    el['transfers-grid'].innerHTML = '';
    if (filtered.length === 0) {
      el['transfers-grid'].hidden = true;
      el['transfers-empty'].hidden = false;
      const connected = hasAnyOpenConnection();
      el['transfers-empty-title'].textContent = allFiles.length > 0 ? 'No transfers in this filter' : 'No transfers yet';
      el['btn-transfers-empty-cta'].textContent = connected ? 'Send Files' : 'Add Device';
      return;
    }

    el['transfers-empty'].hidden = true;
    el['transfers-grid'].hidden = false;

    filtered.slice().reverse().forEach((msg) => {
      const card = document.createElement('article');
      card.className = 'transfer-card';

      const head = document.createElement('div');
      head.className = 'transfer-card-head';
      head.appendChild(createFileIconEl(msg.name, msg.mime));

      const info = document.createElement('div');
      info.className = 'transfer-info';
      const nm = document.createElement('div');
      nm.className = 'transfer-name';
      nm.textContent = msg.name;
      const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
      const speedRec = !msg.complete && !msg.failed ? state.transferSpeeds.get(msg.uid) : null;
      const liveSpeed = speedRec && speedRec.bps ? formatSpeed(speedRec.bps) : '';
      const meta = document.createElement('div');
      meta.className = 'transfer-meta';
      meta.setAttribute('data-file-status', String(msg.id));
      meta.textContent = getFileProgressMetaText(msg, pct, liveSpeed);
      info.appendChild(nm);
      info.appendChild(meta);

      const st = document.createElement('span');
      st.className = `state-label ${msg.failed ? 'is-failed' : msg.complete ? 'is-connected' : 'is-connecting'}`;
      st.setAttribute('data-file-state', String(msg.id));
      st.textContent = msg.failed ? 'Failed' : msg.complete ? 'Completed' : (msg.direction === 'out' ? `Sending ${pct}%` : `Receiving ${pct}%`);

      head.appendChild(info);
      head.appendChild(st);
      card.appendChild(head);

      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = `progress-fill ${msg.failed ? 'is-failed' : ''}`;
      fill.setAttribute('data-file-bar', String(msg.id));
      fill.style.width = `${msg.complete ? 100 : pct}%`;
      track.appendChild(fill);
      card.appendChild(track);

      if (msg.complete) {
        const previewUrl = msg.blobUrl || state.previewUrls.get(msg.uid);
        if (previewUrl && msg.mime && msg.mime.startsWith('image/')) {
          const img = document.createElement('img');
          img.className = 'transfer-preview';
          img.src = previewUrl;
          img.alt = msg.name;
          card.appendChild(img);
        }
      }

      const foot = document.createElement('div');
      foot.className = 'transfer-footer';
      const timeEl = document.createElement('span');
      timeEl.className = 'meta-line tabular-nums';
      timeEl.textContent = formatTimeFull(msg.timestamp);
      const btns = document.createElement('div');
      btns.className = 'inline-row';
      if (msg.complete) {
        const dl = document.createElement('button');
        dl.type = 'button';
        dl.className = 'btn-primary btn-xs';
        dl.textContent = msg.direction === 'in' ? 'Save File' : 'Download';
        dl.addEventListener('click', () => downloadSavedFile(msg));
        btns.appendChild(dl);
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn-ghost btn-xs';
      rm.textContent = 'Remove';
      rm.addEventListener('click', async () => {
        clearFileProgressTimer(msg.id);
        state.transferSpeeds.delete(msg.uid);
        state.messages = state.messages.filter((m) => m.uid !== msg.uid);
        state.messageUids.delete(msg.uid);
        await deleteStoredFileData(msg.uid);
        await idbDelete('messages', msg.uid);
        renderTransfersDashboard();
        renderMessages();
      });
      btns.appendChild(rm);
      foot.appendChild(timeEl);
      foot.appendChild(btns);
      card.appendChild(foot);

      el['transfers-grid'].appendChild(card);
    });
  }

  function mergeUint8Arrays(parts, totalBytes) {
    const out = new Uint8Array(totalBytes);
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], offset);
      offset += parts[i].byteLength;
    }
    return out;
  }

  function queueCoalescedBlockFlush(rec) {
    if (!rec || rec.coalesceBytes === 0 || rec.writeFailed || rec.aborted) {
      if (rec) {
        rec.coalesceParts = [];
        rec.coalesceBytes = 0;
      }
      return;
    }
    const blockBytes = rec.coalesceBytes;
    const parts = rec.coalesceParts;
    rec.coalesceParts = [];
    rec.coalesceBytes = 0;
    const blockIndex = rec.storageBlockIndex++;
    const paddedIdx = String(blockIndex).padStart(8, '0');
    const merged = parts.length === 1 ? parts[0] : mergeUint8Arrays(parts, blockBytes);

    rec.flushPromise = rec.flushPromise.then(async () => {
      if (rec.writeFailed || rec.aborted) return;
      if (!rec.storageReady) {
        await rec.storageInitPromise;
        rec.storageReady = true;
      }
      if (rec.writeFailed || rec.aborted) return;

      if (rec.opfsWriter) {
        try {
          await rec.opfsWriter.write(merged);
          return;
        } catch (err) {
          rec.writeFailed = true;
          rec.writeError = (err && err.name) || 'WriteError';
          return;
        }
      }

      const res = await idbPutBatch('chunks', [
        { id: `${rec.transferKey}:${paddedIdx}`, transferKey: rec.transferKey, idx: blockIndex, data: merged.buffer },
      ]);
      if (!res.ok) {
        rec.writeFailed = true;
        rec.writeError = res.errorName || 'WriteError';
      }
    });
  }

  function handleIncomingFileStart(fromSlot, packet) {
    const ts = packet.ts || Date.now();
    const uid = packet.uid || `file-${fromSlot.id}-${packet.seq}-${ts}`;
    if (state.messageUids.has(uid)) return;

    const expectedSize = Number(packet.size) || 0;
    const transferKey = `${fromSlot.id}:${packet.seq}:${ts}`;
    const msg = addMessage({
      uid, direction: 'in', kind: 'file', fromId: packet.fromId || fromSlot.id,
      fromName: packet.fromName || fromSlot.name,
      toneIndex: typeof packet.toneIndex === 'number' ? packet.toneIndex : fromSlot.toneIndex,
      targetId: packet.targetId || 'all', name: packet.name || 'received-file',
      mime: packet.mime || 'application/octet-stream', size: expectedSize,
      transferred: 0, complete: false, failed: false, blobUrl: null, timestamp: ts, bytes: expectedSize,
    });
    const rec = {
      msg,
      transferKey,
      receivedPacketCount: 0,
      storageBlockIndex: 0,
      receivedBytes: 0,
      expectedSize,
      coalesceParts: [],
      coalesceBytes: 0,
      flushPromise: Promise.resolve(),
      storageReady: false,
      storageInitPromise: null,
      opfsWriter: null,
      opfsFileName: '',
      writeFailed: false,
      writeError: '',
      aborted: false,
    };
    rec.storageInitPromise = (async () => {
      if (expectedSize > 0) {
        const writerInfo = await opfsCreateWriter(transferKey);
        if (writerInfo) {
          if (rec.aborted) {
            try { await writerInfo.writable.abort(); } catch (_e) {}
            await opfsDeleteFile(writerInfo.fileName);
            return;
          }
          rec.opfsWriter = writerInfo.writable;
          rec.opfsFileName = writerInfo.fileName;
        }
      }
    })();
    fromSlot.incomingFiles.set(packet.seq, rec);
    renderSidebar();
    if (msg && state.route.view !== 'transfers') {
      showToast(`Receiving ${msg.name} from ${msg.fromName}...`);
    }
  }

  function handleIncomingFileChunk(fromSlot, seq, payload) {
    const rec = fromSlot.incomingFiles.get(seq);
    if (!rec || rec.msg.failed || rec.writeFailed || rec.aborted) return;
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    rec.receivedPacketCount++;
    rec.receivedBytes += copy.byteLength;
    rec.coalesceParts.push(copy);
    rec.coalesceBytes += copy.byteLength;
    rec.msg.transferred = rec.receivedBytes;
    if (rec.receivedPacketCount === 1) updateFileProgressInDom(rec.msg);
    else scheduleFileProgressUpdate(rec.msg);
    if (rec.coalesceBytes >= STORAGE_BLOCK_BYTES) {
      queueCoalescedBlockFlush(rec);
    }
  }

  async function handleIncomingFileEnd(fromSlot, packet) {
    const rec = fromSlot.incomingFiles.get(packet.seq);
    if (!rec) return;
    fromSlot.incomingFiles.delete(packet.seq);

    const expectedSize = Number(packet.size) || rec.expectedSize || rec.msg.size || 0;
    const expectedChunks = typeof packet.chunks === 'number' ? packet.chunks : null;

    try {
      queueCoalescedBlockFlush(rec);
      await rec.flushPromise;
      if (!rec.storageReady) {
        await rec.storageInitPromise;
        rec.storageReady = true;
      }

      if (rec.writeFailed) {
        const err = new Error(rec.writeError === 'QuotaExceededError' ? 'Storage full' : 'Could not save file data');
        err.name = rec.writeError || 'WriteError';
        throw err;
      }

      if (expectedSize > 0 && rec.receivedBytes < expectedSize) {
        throw new Error('Transfer incomplete');
      }
      if (expectedChunks !== null && rec.receivedPacketCount !== expectedChunks) {
        throw new Error('Transfer incomplete');
      }

      const finalSize = expectedSize || rec.receivedBytes;
      let savedInMemoryOnly = false;
      let storageMode = 'blob';

      if (rec.opfsWriter && rec.opfsFileName) {
        await rec.opfsWriter.close();
        rec.opfsWriter = null;
        const verify = await opfsReadFileDetailed(rec.opfsFileName);
        if (!verify.file || (finalSize > 0 && verify.file.size < finalSize)) {
          const err = new Error('Saved file verification failed');
          err.name = verify.errorName || 'VerifyError';
          throw err;
        }
        const manifestRes = await persistOpfsFileManifest(rec.msg.uid, rec.opfsFileName, {
          name: rec.msg.name,
          mime: rec.msg.mime,
          size: finalSize,
        });
        if (!manifestRes.ok) {
          const err = new Error(manifestRes.errorName === 'QuotaExceededError' ? 'Storage full' : 'Could not save file');
          err.name = manifestRes.errorName || 'WriteError';
          throw err;
        }
        storageMode = 'opfs';
        if (rec.msg.mime && rec.msg.mime.startsWith('image/') && verify.file.size <= MAX_INLINE_PREVIEW_BYTES) {
          const previewUrl = URL.createObjectURL(verify.file);
          state.previewUrls.set(rec.msg.uid, previewUrl);
          rec.msg.blobUrl = previewUrl;
        }
      } else if (finalSize > LARGE_FILE_CHUNK_STORAGE_BYTES) {
        // Store large files as coalesced 1 MB chunk manifest (no double-copy, low B-tree overhead)
        const firstCheck = await idbGetDetailed('chunks', `${rec.transferKey}:00000000`);
        if (!firstCheck.value) {
          const err = new Error('Saved file verification failed');
          err.name = firstCheck.errorName || 'VerifyError';
          throw err;
        }
        const manifestRes = await persistChunkedFileManifest(rec.msg.uid, rec.transferKey, {
          name: rec.msg.name,
          mime: rec.msg.mime,
          size: finalSize,
          chunkCount: rec.storageBlockIndex,
        });
        if (!manifestRes.ok) {
          const err = new Error(manifestRes.errorName === 'QuotaExceededError' ? 'Storage full' : 'Could not save file');
          err.name = manifestRes.errorName || 'WriteError';
          throw err;
        }
        storageMode = 'chunks';
      } else {
        let blob;
        if (finalSize === 0) {
          blob = new Blob([], { type: rec.msg.mime || 'application/octet-stream' });
        } else {
          const blobRes = await idbReadTransferBlobDetailed(rec.transferKey, rec.msg.mime || 'application/octet-stream');
          blob = blobRes.blob;
          if (!blob || blob.size === 0) {
            const err = new Error('Could not assemble file');
            err.name = blobRes.errorName || 'ReadError';
            throw err;
          }
        }
        const putRes = await persistFileBlob(rec.msg.uid, blob, { name: rec.msg.name, mime: rec.msg.mime });
        await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
        if (!putRes.ok) {
          // Keep in session memory so user can still download right away instead of "File not found"
          state.liveFileBlobs.set(rec.msg.uid, blob);
          savedInMemoryOnly = true;
        }
        if (rec.msg.mime && rec.msg.mime.startsWith('image/') && blob.size <= MAX_INLINE_PREVIEW_BYTES) {
          const previewUrl = URL.createObjectURL(blob);
          state.previewUrls.set(rec.msg.uid, previewUrl);
          rec.msg.blobUrl = previewUrl;
        }
      }

      rec.msg.transferred = finalSize;
      rec.msg.size = finalSize;
      rec.msg.bytes = finalSize;
      rec.msg.complete = true;
      rec.msg.failed = false;
      clearFileProgressTimer(rec.msg.id);
      state.transferSpeeds.delete(rec.msg.uid);
      await persistMessageRecord(rec.msg);
      renderMessages();
      if (state.route.view === 'transfers') renderTransfersDashboard();
      renderSidebar();
      if (savedInMemoryOnly) {
        showToast(`Saved ${rec.msg.name} in memory — download now (storage full)`);
      } else if (storageMode === 'opfs' || storageMode === 'chunks') {
        showToast(`Saved ${rec.msg.name} (${formatBytes(finalSize)})`);
      } else {
        showToast(`Saved ${rec.msg.name}`);
      }
      pushNotification({ title: 'File received', body: `${rec.msg.name} (${formatBytes(finalSize)}) from ${rec.msg.fromName}`, route: '/transfers', convoKey: rec.msg.fromId });
    } catch (err) {
      rec.aborted = true;
      rec.coalesceParts = [];
      rec.coalesceBytes = 0;
      rec.msg.failed = true;
      rec.msg.complete = false;
      clearFileProgressTimer(rec.msg.id);
      state.transferSpeeds.delete(rec.msg.uid);
      if (rec.opfsWriter) {
        try { await rec.opfsWriter.abort(); } catch (_e) {}
        rec.opfsWriter = null;
      }
      if (rec.opfsFileName) {
        await opfsDeleteFile(rec.opfsFileName);
      }
      await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
      await persistMessageRecord(rec.msg);
      renderMessages();
      if (state.route.view === 'transfers') renderTransfersDashboard();
      renderSidebar();
      const errName = (err && err.name) || '';
      const reason = errName === 'QuotaExceededError'
        ? `Storage full — could not save ${rec.msg.name}`
        : (err && err.message === 'Transfer incomplete'
          ? `Transfer incomplete: ${rec.msg.name}`
          : `Failed saving ${rec.msg.name}${errName ? ` (${errName})` : ''}`);
      showToast(reason);
    }
  }

  async function downloadSavedFile(msg) {
    if (!msg || !msg.uid) { showToast('File not found'); return; }
    let blob = state.liveFileBlobs.get(msg.uid) || null;
    let detailError = '';

    if (!blob) {
      const recRes = await idbGetDetailed('files', msg.uid);
      const fileRec = recRes.value;
      if (recRes.errorName) detailError = recRes.errorName;

      if (fileRec && fileRec.storage === 'opfs' && fileRec.fileName) {
        const opfsRes = await opfsReadFileDetailed(fileRec.fileName);
        if (opfsRes.file) blob = opfsRes.file;
        else if (opfsRes.errorName) detailError = opfsRes.errorName;
      } else if (fileRec && fileRec.blob) {
        blob = fileRec.blob;
      } else if (fileRec && fileRec.storage === 'chunks' && fileRec.transferKey) {
        showToast(`Preparing ${msg.name || 'download'}...`);
        const chunkRes = await idbReadTransferBlobDetailed(fileRec.transferKey, fileRec.mime || msg.mime);
        if (chunkRes.blob) blob = chunkRes.blob;
        else if (chunkRes.errorName) detailError = chunkRes.errorName;
      }
    }

    if (!blob || (msg.size > 0 && blob.size === 0)) {
      if (msg.direction === 'out' && (msg.size || 0) > 50 * 1024 * 1024) {
        showToast('Sent files over 50 MB are not kept after a page reload');
      } else if (detailError && detailError !== 'NotFound' && detailError !== 'NotFoundError') {
        showToast(`Could not read saved file (${detailError}) — try refreshing or ask sender to resend`);
      } else {
        showToast('File not found in local storage — ask sender to resend');
      }
      return;
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = msg.name || 'download';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast(`Downloading ${msg.name || 'file'}...`);
    // Keep object URL alive longer so iPadOS/iOS Safari finishes writing large downloads
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function enqueueFilesToSend(fileList) {
    if (!hasAnyOpenConnection()) { showToast('Connect at least one device first'); return; }
    Array.from(fileList || []).forEach((f) => state.outgoingFileQueue.push(f));
    if (!state.isSendingFile) processOutgoingFileQueue();
  }

  async function processOutgoingFileQueue() {
    if (state.isSendingFile) return;
    state.isSendingFile = true;
    try {
      while (state.outgoingFileQueue.length > 0) {
        await sendSingleFile(state.outgoingFileQueue.shift());
      }
    } finally {
      state.isSendingFile = false;
    }
  }

  async function sendSingleFile(file) {
    const targetId = state.route.view === 'chat' ? state.activeTarget : 'all';
    const ts = Date.now();
    const uid = `${state.selfId}-file-${ts}-${state.nextLocalSeq++}`;
    const mime = file.type || 'application/octet-stream';
    let previewUrl = null;
    if (mime.startsWith('image/') && file.size <= MAX_INLINE_PREVIEW_BYTES) {
      previewUrl = URL.createObjectURL(file);
      state.previewUrls.set(uid, previewUrl);
    }

    const msg = addMessage({
      uid, direction: 'out', kind: 'file', fromId: state.selfId, fromName: state.selfName,
      toneIndex: state.selfToneIndex, targetId, name: file.name || 'file', mime,
      size: file.size, transferred: 0, complete: false, failed: false, blobUrl: previewUrl, timestamp: ts, bytes: file.size,
    });
    renderSidebar();
    // Always keep live File reference so sender can download it immediately even if IDB quota is full
    state.liveFileBlobs.set(uid, file);
    if (file.size <= 50 * 1024 * 1024) {
      persistFileBlob(uid, file, { name: msg.name, mime }).catch(() => {});
    }

    const targets = [];
    state.peers.forEach((peer) => {
      if (!peer.connected || !peer.dc || peer.dc.readyState !== 'open') return;
      if (targetId === 'all' || targetId === peer.id) targets.push({ peer, dc: peer.dc, seq: peer.nextOutSeq++, failed: false });
    });
    if (targets.length === 0) { msg.failed = true; await persistMessageRecord(msg); renderMessages(); renderSidebar(); return; }

    try {
      targets.forEach((t) => {
        safeSendJson(t.dc, {
          uid, kind: 'file-start', seq: t.seq, fromId: state.selfId, fromName: state.selfName,
          toneIndex: state.selfToneIndex, targetId, name: msg.name, mime, size: file.size, ts,
        });
      });
      let offset = 0;
      let chunks = 0;
      while (offset < file.size) {
        const end = Math.min(offset + FILE_CHUNK_SIZE, file.size);
        const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        let sentAny = false;
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          if (t.failed || !t.dc || t.dc.readyState !== 'open') { t.failed = true; continue; }
          const pkt = new ArrayBuffer(4 + bytes.byteLength);
          new DataView(pkt).setUint32(0, t.seq, false);
          new Uint8Array(pkt, 4).set(bytes);
          try {
            await safeSendBinary(t.dc, pkt);
            sentAny = true;
          } catch (_err) {
            t.failed = true;
          }
        }
        if (!sentAny) throw new Error('Target closed');
        offset = end;
        chunks++;
        msg.transferred = offset;
        if (chunks === 1) updateFileProgressInDom(msg);
        else scheduleFileProgressUpdate(msg);
        if (chunks % 16 === 0) await new Promise((r) => setTimeout(r, 0));
      }
      let completedAny = false;
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (t.failed || !t.dc || t.dc.readyState !== 'open') continue;
        try {
          await waitForBufferLow(t.dc, 0);
          safeSendJson(t.dc, { kind: 'file-end', seq: t.seq, ts: Date.now(), size: file.size, chunks });
          completedAny = true;
        } catch (_err) {
          t.failed = true;
        }
      }
      if (!completedAny) throw new Error('Target closed before completion');
      msg.transferred = file.size;
      msg.complete = true;
      msg.failed = false;
      clearFileProgressTimer(msg.id);
      state.transferSpeeds.delete(msg.uid);
      await persistMessageRecord(msg);
      renderMessages();
      if (state.route.view === 'transfers') renderTransfersDashboard();
      renderSidebar();
      showToast(`Sent ${msg.name}`);
    } catch (_err) {
      msg.failed = true;
      clearFileProgressTimer(msg.id);
      state.transferSpeeds.delete(msg.uid);
      await persistMessageRecord(msg);
      renderMessages();
      if (state.route.view === 'transfers') renderTransfersDashboard();
      renderSidebar();
      showToast(`Transfer failed: ${msg.name}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Floating Keep-Alive Miniplayer & iPadOS Picture-in-Picture (PiP)
  // ---------------------------------------------------------------------------
  function createSilentWavUrl() {
    const sampleRate = 8000;
    const dataSize = sampleRate * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); writeStr(8, 'WAVE');
    writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true);
    view.setUint16(34, 16, true); writeStr(36, 'data'); view.setUint32(40, dataSize, true);
    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
  }

  function startKeepAliveAudio() {
    if (!state.prefs.keepAliveAudio) return;
    try {
      if (!state.keepAliveAudioEl) {
        state.keepAliveAudioUrl = createSilentWavUrl();
        const audio = new Audio(state.keepAliveAudioUrl);
        audio.loop = true; audio.volume = 1.0; audio.muted = false; audio.preload = 'auto';
        audio.setAttribute('playsinline', ''); audio.setAttribute('webkit-playsinline', '');
        state.keepAliveAudioEl = audio;
      }
      if (state.keepAliveAudioEl.paused) state.keepAliveAudioEl.play().catch(() => {});
    } catch (_err) {}
  }

  function stopKeepAliveAudio() {
    if (state.keepAliveAudioEl) { try { state.keepAliveAudioEl.pause(); state.keepAliveAudioEl.currentTime = 0; } catch (_err) {} }
  }

  function startKeepAliveHeartbeat() {
    if (state.keepAliveTimer) return;
    state.keepAliveTimer = setInterval(() => {
      const now = Date.now();
      let open = 0;
      const toClose = [];
      state.peers.forEach((s) => {
        if (!s.dc || s.dc.readyState === 'closing' || s.dc.readyState === 'closed') {
          if (s.connected) toClose.push(s.id);
          return;
        }
        if (s.pc && (s.pc.connectionState === 'failed' || s.pc.connectionState === 'closed' || s.pc.iceConnectionState === 'failed' || s.pc.iceConnectionState === 'closed')) {
          toClose.push(s.id);
          return;
        }
        if (s.connected && s.dc.readyState === 'open') {
          const idleMs = now - (s.lastActivityAt || now);
          if ((s.missedPings || 0) >= 5 && idleMs > 22000) {
            toClose.push(s.id);
            return;
          }
          if ((s.missedPings || 0) === 2) {
            triggerIceRestart(s);
          }
          open++;
          s.lastPingSentAt = now;
          const ok = safeSendJson(s.dc, { kind: 'ping', ts: now });
          s.missedPings = (s.missedPings || 0) + 1;
          updatePeerHealthDom(s, true);
          if (!ok && s.missedPings >= 3) {
            toClose.push(s.id);
          }
        }
      });
      if (open > 0) updateHeroHealthIndicator(true);
      toClose.forEach((id) => closePeerSlot(id, false));
      if (open === 0 && !state.miniplayerOpen && !state.prefs.alwaysOnScreen && state.peers.size === 0) {
        stopKeepAliveHeartbeat(true);
      }
    }, 4000);
  }

  function stopKeepAliveHeartbeat(force = false) {
    if (!force && state.peers.size > 0) return;
    if (state.keepAliveTimer) { clearInterval(state.keepAliveTimer); state.keepAliveTimer = null; }
  }

  function isSystemPipSupported() {
    const v = el['pip-video'];
    if (!v) return false;
    return (typeof v.webkitSupportsPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture')) ||
      (Boolean(document.pictureInPictureEnabled) && typeof v.requestPictureInPicture === 'function');
  }

  function isInSystemPip() {
    const v = el['pip-video'];
    if (!v) return false;
    return document.pictureInPictureElement === v || v.webkitPresentationMode === 'picture-in-picture';
  }

  function drawPipCanvasFrame() {
    const canvas = el['pip-canvas'];
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    const online = getOnlinePeerCount();
    const accent = state.prefs.accent || '#9ee822';
    ctx.fillStyle = '#07070a';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#12121a';
    ctx.fillRect(10, 10, w - 20, h - 20);
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(10, 10, w - 20, h - 20);
    ctx.fillStyle = accent;
    ctx.beginPath(); ctx.arc(28, 34, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#f4f4f6';
    ctx.font = '700 13px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText('LANBRIDGE', 40, 34);
    ctx.fillStyle = online > 0 ? '#22c55e' : '#f59e0b';
    ctx.textAlign = 'right';
    ctx.fillText(online > 0 ? 'LIVE' : 'SYNCING', w - 24, 34);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f4f4f6';
    ctx.font = '700 20px system-ui, -apple-system, sans-serif';
    ctx.fillText('LanBridge', 24, 78);
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '500 13px system-ui, -apple-system, sans-serif';
    ctx.fillText(online > 0 ? `${online} connected · Direct P2P` : 'Direct WebRTC P2P', 24, 104);
    ctx.fillStyle = '#71717a';
    ctx.font = '600 11px ui-monospace, monospace';
    ctx.fillText(formatTimeFull(Date.now()), 24, h - 26);
    ctx.textAlign = 'right';
    ctx.fillStyle = state.prefs.keepAliveAudio ? accent : '#a1a1aa';
    ctx.fillText(state.prefs.keepAliveAudio ? 'KEEP-ALIVE ON' : 'HUD ACTIVE', w - 24, h - 26);
  }

  function startPipDrawLoop() {
    drawPipCanvasFrame();
    if (!state.pipDrawTimer) state.pipDrawTimer = setInterval(drawPipCanvasFrame, 1000);
  }

  function stopPipDrawLoop() {
    if (state.pipDrawTimer) { clearInterval(state.pipDrawTimer); state.pipDrawTimer = null; }
  }

  function attachSilentAudioTrackIfPossible(stream) {
    if (!stream || !state.prefs.keepAliveAudio) return;
    if (stream.getAudioTracks && stream.getAudioTracks().length > 0) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = state.pipAudioCtx || new AudioCtx();
      state.pipAudioCtx = ctx;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const dest = ctx.createMediaStreamDestination();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 100;
      gain.gain.value = 0.00001; // Effectively silent; keeps WebKit media session active
      osc.connect(gain);
      gain.connect(dest);
      osc.start();
      const track = dest.stream.getAudioTracks()[0];
      if (track) stream.addTrack(track);
    } catch (_err) {}
  }

  function registerAutoPipMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: 'LanBridge Direct P2P',
          artist: `${getOnlinePeerCount()} connected`,
          album: 'Direct WebRTC',
        });
      }
      navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
        attemptAutoEnterPip();
      });
      navigator.mediaSession.setActionHandler('play', () => {
        startKeepAliveAudio();
        const v = el['pip-video'];
        if (v && v.paused && v.srcObject) v.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        // Keep session alive unless user explicitly dismisses miniplayer
        if (state.prefs.autoPip && state.roomId && !state.pipDismissedByUser) {
          startKeepAliveAudio();
        }
      });
    } catch (_err) {}
  }

  function armAutoPipMedia() {
    if (!state.prefs.autoPip || state.pipDismissedByUser) return;
    if (!state.roomId && !state.miniplayerOpen) return;
    ensurePipStreamReady();
    if (state.pipStream) attachSilentAudioTrackIfPossible(state.pipStream);
    if (state.pipAudioCtx && state.pipAudioCtx.state === 'suspended') {
      state.pipAudioCtx.resume().catch(() => {});
    }
    startKeepAliveAudio();
    startKeepAliveHeartbeat();
    registerAutoPipMediaSession();
    state.pipAutoArmed = true;
    syncMiniplayerUi();
  }

  function attemptAutoEnterPip() {
    if (!state.prefs.autoPip || state.pipDismissedByUser) return;
    if (!state.roomId && !state.miniplayerOpen) return;
    const v = el['pip-video'];
    if (!v || isInSystemPip()) return;
    ensurePipStreamReady();
    syncMiniplayerUi();
    if (!isSystemPipSupported()) return;
    try {
      if (v.paused && v.srcObject) v.play().catch(() => {});
      if (typeof v.webkitSetPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture')) {
        v.webkitSetPresentationMode('picture-in-picture');
        state.pipActive = true;
        syncMiniplayerUi();
        return;
      }
      if (typeof v.requestPictureInPicture === 'function' && v.readyState >= 2) {
        v.requestPictureInPicture()
          .then(() => { state.pipActive = true; syncMiniplayerUi(); })
          .catch(() => {});
      }
    } catch (_err) {}
  }

  function ensurePipStreamReady() {
    const c = el['pip-canvas'];
    const v = el['pip-video'];
    if (!c || !v) return false;
    startPipDrawLoop();
    if (!state.pipStream && typeof c.captureStream === 'function') {
      try {
        state.pipStream = c.captureStream(4);
        attachSilentAudioTrackIfPossible(state.pipStream);
        v.srcObject = state.pipStream;
        v.disablePictureInPicture = false;
        v.setAttribute('autopictureinpicture', '');
      } catch (_err) { return false; }
    }
    if (v.paused && v.srcObject) v.play().catch(() => {});
    return Boolean(v.srcObject);
  }

  function syncMiniplayerUi() {
    const active = isInSystemPip();
    state.pipActive = active;
    if (el['keepalive-miniplayer']) el['keepalive-miniplayer'].hidden = !state.miniplayerOpen;
    if (el['miniplayer-room-label']) el['miniplayer-room-label'].textContent = 'Direct P2P';
    if (el['miniplayer-status-label']) {
      const online = getOnlinePeerCount();
      if (active) el['miniplayer-status-label'].textContent = `${online} connected · PiP on`;
      else el['miniplayer-status-label'].textContent = `${online} connected`;
    }
    if (el['btn-pip-toggle']) el['btn-pip-toggle'].textContent = active ? 'Exit PiP' : 'Float';
    if (el['btn-dock-pip']) el['btn-dock-pip'].classList.toggle('is-active', active || state.miniplayerOpen);
    if (el['btn-settings-pip']) el['btn-settings-pip'].textContent = state.miniplayerOpen ? 'Hide Floating Miniplayer' : 'Open Floating Miniplayer';
  }

  function showMiniplayer() {
    state.pipDismissedByUser = false;
    state.miniplayerOpen = true;
    ensurePipStreamReady();
    if (state.pipStream) attachSilentAudioTrackIfPossible(state.pipStream);
    startKeepAliveHeartbeat();
    startKeepAliveAudio();
    registerAutoPipMediaSession();
    syncMiniplayerUi();
  }

  async function exitSystemPipIfActive() {
    const v = el['pip-video'];
    try {
      if (document.pictureInPictureElement && document.exitPictureInPicture) await document.exitPictureInPicture();
      else if (v && v.webkitPresentationMode === 'picture-in-picture' && v.webkitSetPresentationMode) v.webkitSetPresentationMode('inline');
    } catch (_err) {}
    state.pipActive = false;
  }

  async function hideMiniplayer({ forceExitPip = true, userDismissed = false } = {}) {
    if (userDismissed) state.pipDismissedByUser = true;
    if (forceExitPip && isInSystemPip()) await exitSystemPipIfActive();
    state.miniplayerOpen = false;
    if (!isInSystemPip()) {
      stopKeepAliveAudio();
      stopKeepAliveHeartbeat();
      if (!state.roomId) stopPipDrawLoop();
    }
    syncMiniplayerUi();
  }

  async function toggleSystemPip() {
    const v = el['pip-video'];
    if (!v) return;
    if (isInSystemPip()) { await exitSystemPipIfActive(); syncMiniplayerUi(); showToast('PiP closed'); return; }
    showMiniplayer();
    if (!isSystemPipSupported()) { showToast('Miniplayer docked (system PiP unavailable in this browser)'); return; }
    try {
      if (v.paused && v.srcObject) v.play().catch(() => {});
      if (typeof v.webkitSetPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture')) {
        v.webkitSetPresentationMode('picture-in-picture');
        state.pipActive = true;
        syncMiniplayerUi();
        showToast('Miniplayer floating over apps');
        return;
      }
      if (typeof v.requestPictureInPicture === 'function') {
        if (v.readyState < 2 && v.srcObject) await v.play().catch(() => {});
        await v.requestPictureInPicture();
        state.pipActive = true;
        syncMiniplayerUi();
        showToast('Miniplayer floating over apps');
      }
    } catch (_err) {
      showToast('Tap Float again once preview starts');
      syncMiniplayerUi();
    }
  }

  // ---------------------------------------------------------------------------
  // Clipboard, Previews, PWA & Service Worker
  // ---------------------------------------------------------------------------
  async function copyText(text, msg) {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
      }
      showToast(msg || 'Copied');
    } catch (_err) { showToast('Copy failed'); }
  }

  function revokePreviewUrls() {
    state.previewUrls.forEach((url) => { try { URL.revokeObjectURL(url); } catch (_err) {} });
    state.previewUrls.clear();
  }

  async function countCachedAppAssets() {
    if (!('caches' in window)) return 0;
    try {
      const keys = await caches.keys();
      if (keys.length === 0) return 0;
      let count = 0;
      for (let i = 0; i < PRECACHE_URLS.length; i++) {
        if (await caches.match(PRECACHE_URLS[i], { ignoreSearch: true })) count++;
      }
      state.offlineCachedCount = count;
      syncSettingsUi();
      return count;
    } catch (_err) { return 0; }
  }

  async function warmOfflinePwaCache() {
    if (!('serviceWorker' in navigator) || !('caches' in window)) { showToast('Offline caching unavailable'); return; }
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      const worker = reg.active || navigator.serviceWorker.controller;
      if (worker) {
        await new Promise((resolve) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => resolve();
          setTimeout(resolve, 6000);
          worker.postMessage({ type: 'WARM_CACHE' }, [ch.port2]);
        });
      }
      const count = await countCachedAppAssets();
      showToast(`Offline PWA ready (${count}/${PRECACHE_URLS.length} assets cached)`);
      if (/iPad|iPhone|iPod/.test(navigator.userAgent) && !window.navigator.standalone && el['ios-install-modal']) {
        el['ios-install-modal'].hidden = false;
      }
    } catch (_err) {
      showToast('Could not finish offline caching');
    }
  }

  function setupPwaInstall() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      if (el['btn-settings-install']) el['btn-settings-install'].hidden = false;
    });
    if (el['btn-settings-install']) {
      el['btn-settings-install'].addEventListener('click', async () => {
        if (state.deferredInstallPrompt) {
          state.deferredInstallPrompt.prompt();
          await state.deferredInstallPrompt.userChoice;
          state.deferredInstallPrompt = null;
          el['btn-settings-install'].hidden = true;
        } else if (el['ios-install-modal']) {
          el['ios-install-modal'].hidden = false;
        }
      });
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Event Binding & Boot
  // ---------------------------------------------------------------------------
  function bindEvents() {
    // Declarative data-route navigation
    document.querySelectorAll('[data-route]').forEach((node) => {
      node.addEventListener('click', (e) => {
        const path = node.getAttribute('data-route');
        if (!path) return;
        e.preventDefault();
        navigate(path);
      });
    });

    // Sidebar mobile drawer & collapsible sections
    el['btn-open-sidebar'].addEventListener('click', openMobileSidebar);
    el['btn-close-sidebar'].addEventListener('click', closeMobileSidebar);
    el['sidebar-backdrop'].addEventListener('click', closeMobileSidebar);
    el['btn-chat-back-mobile'].addEventListener('click', openMobileSidebar);

    el['btn-toggle-channels-sec'].addEventListener('click', () => {
      state.channelsExpanded = !state.channelsExpanded;
      el['btn-toggle-channels-sec'].setAttribute('aria-expanded', String(state.channelsExpanded));
      el['sidebar-channels-body'].hidden = !state.channelsExpanded;
    });
    el['btn-toggle-dms-sec'].addEventListener('click', () => {
      state.dmsExpanded = !state.dmsExpanded;
      el['btn-toggle-dms-sec'].setAttribute('aria-expanded', String(state.dmsExpanded));
      el['sidebar-dms-body'].hidden = !state.dmsExpanded;
    });
    el['btn-sidebar-new-dm'].addEventListener('click', () => navigate('/people'));

    // Bottom user dock actions
    el['btn-self-profile'].addEventListener('click', (e) => {
      openProfilePopover({ id: state.selfId, name: state.selfName, username: state.selfUsername, customStatus: state.selfCustomStatus, toneIndex: state.selfToneIndex, connected: true, isSelf: true }, e.currentTarget);
    });
    el['btn-open-notifications'].addEventListener('click', (e) => {
      const wasOpen = !el['notif-popover'].hidden;
      closeAllPopovers();
      if (!wasOpen) {
        state.hasUnreadNotifs = false;
        el['notif-unread-dot'].hidden = true;
        renderNotificationsPanel();
        el['notif-popover'].hidden = false;
        positionFloatingEl(el['notif-popover'], e.currentTarget);
      }
    });
    el['btn-clear-notifs'].addEventListener('click', () => { state.notifications = []; renderNotificationsPanel(); });
    el['btn-dock-aos'].addEventListener('click', () => setAlwaysOnScreen(!state.prefs.alwaysOnScreen));
    if (el['btn-live-health-check']) {
      el['btn-live-health-check'].addEventListener('click', () => {
        probeAllPeersNow();
        showToast('Checked connection');
      });
    }
    el['btn-dock-pip'].addEventListener('click', () => { if (state.miniplayerOpen) hideMiniplayer({ forceExitPip: true }); else showMiniplayer(); });

    // Top bar global search (Ctrl+K)
    el['btn-global-search'].addEventListener('click', openSearchModal);
    el['btn-close-search-modal'].addEventListener('click', closeSearchModal);
    el['search-modal'].addEventListener('click', (e) => { if (e.target === el['search-modal']) closeSearchModal(); });
    el['modal-search-input'].addEventListener('input', (e) => {
      state.modalSearchSelectedIdx = 0;
      renderSearchResults(e.target.value, state.modalSearchCat, el['modal-search-results'], true);
    });
    el['modal-search-input'].addEventListener('keydown', (e) => {
      const len = state.modalSearchFlatResults.length;
      if (e.key === 'ArrowDown' && len > 0) {
        e.preventDefault();
        state.modalSearchSelectedIdx = (state.modalSearchSelectedIdx + 1) % len;
        renderSearchResults(el['modal-search-input'].value, state.modalSearchCat, el['modal-search-results'], true);
      } else if (e.key === 'ArrowUp' && len > 0) {
        e.preventDefault();
        state.modalSearchSelectedIdx = (state.modalSearchSelectedIdx - 1 + len) % len;
        renderSearchResults(el['modal-search-input'].value, state.modalSearchCat, el['modal-search-results'], true);
      } else if (e.key === 'Enter' && len > 0) {
        e.preventDefault();
        const item = state.modalSearchFlatResults[state.modalSearchSelectedIdx];
        if (item) { closeSearchModal(); item.action(); }
      }
    });
    document.querySelectorAll('[data-modal-search-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.modalSearchCat = btn.getAttribute('data-modal-search-cat') || 'all';
        document.querySelectorAll('[data-modal-search-cat]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderSearchResults(el['modal-search-input'].value, state.modalSearchCat, el['modal-search-results'], true);
      });
    });
    el['btn-search-open-full'].addEventListener('click', () => {
      const q = el['modal-search-input'].value.trim();
      closeSearchModal();
      navigate(`/search${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    });

    // Dedicated /search page
    el['page-search-input'].addEventListener('input', (e) => {
      const q = e.target.value;
      history.replaceState({}, '', `/search${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`);
      renderSearchResults(q, state.pageSearchCat, el['page-search-results'], false);
    });
    document.querySelectorAll('[data-search-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.pageSearchCat = btn.getAttribute('data-search-cat') || 'all';
        document.querySelectorAll('[data-search-cat]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderSearchResults(el['page-search-input'].value, state.pageSearchCat, el['page-search-results'], false);
      });
    });

    // Chat empty states & controls
    el['btn-empty-pair-qr'].addEventListener('click', () => navigate('/people'));
    el['btn-members-add-user'].addEventListener('click', () => navigate('/people'));
    el['btn-filter-all'].addEventListener('click', () => { state.streamFilter = 'all'; el['btn-filter-all'].classList.add('is-active'); el['btn-filter-files'].classList.remove('is-active'); renderMessages(); });
    el['btn-filter-files'].addEventListener('click', () => { state.streamFilter = 'files'; el['btn-filter-files'].classList.add('is-active'); el['btn-filter-all'].classList.remove('is-active'); renderMessages(); });
    el['btn-mute-convo'].addEventListener('click', () => toggleMuteConvo(state.activeTarget));
    el['btn-toggle-members'].addEventListener('click', () => { state.membersOpen = !state.membersOpen; syncChatLayout(); });
    el['btn-close-members-mobile'].addEventListener('click', () => { state.membersOpen = false; syncChatLayout(); });

    // Composer & Formatting
    el['btn-cancel-reply'].addEventListener('click', () => { state.replyTo = null; syncReplyBanner(); });
    el['btn-attach-file'].addEventListener('click', () => el['chat-file-input'].click());
    el['chat-file-input'].addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length > 0) enqueueFilesToSend(e.target.files);
      e.target.value = '';
    });
    document.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => insertFormatting(btn.getAttribute('data-fmt')));
    });
    el['btn-emoji-picker'].addEventListener('click', (e) => {
      openEmojiPicker(e.currentTarget, (emoji) => {
        el['composer-input'].value += emoji;
        el['composer-input'].focus();
        autoGrowComposer();
      });
    });
    el['btn-send-msg'].addEventListener('click', sendPayload);
    el['composer-input'].addEventListener('input', autoGrowComposer);
    el['composer-input'].addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendPayload();
      }
    });

    // Drag & drop files on chat
    el['chat-feed-wrap'].addEventListener('dragover', (e) => { e.preventDefault(); el['drag-overlay'].hidden = false; });
    el['chat-feed-wrap'].addEventListener('dragleave', (e) => { if (!el['chat-feed-wrap'].contains(e.relatedTarget)) el['drag-overlay'].hidden = true; });
    el['chat-feed-wrap'].addEventListener('drop', (e) => {
      e.preventDefault();
      el['drag-overlay'].hidden = true;
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) enqueueFilesToSend(e.dataTransfer.files);
    });

    // People page (Direct WebRTC QR Offer/Answer pairing)
    el['btn-people-show-qr'].addEventListener('click', generateInlineOfferQr);
    el['btn-people-regen-qr'].addEventListener('click', generateInlineOfferQr);
    el['btn-people-scan-answer'].addEventListener('click', () => {
      state.devicesScannerOpen = true;
      el['devices-scanner-box'].hidden = false;
      el['devices-scan-status'].hidden = false;
      el['btn-devices-toggle-scan'].textContent = 'Stop Camera';
      el['devices-scanner-box'].scrollIntoView({ behavior: 'smooth', block: 'center' });
      startCameraScanner(el['devices-scan-video'], el['devices-scan-status'], (code) => {
        stopDevicesScanner();
        applyDirectAnswerCode(code);
      });
    });
    el['btn-people-upload-answer'].addEventListener('click', () => el['people-answer-file-input'].click());
    el['people-answer-file-input'].addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0]; e.target.value = '';
      if (!f) return;
      try { const code = await decodeQrFromImageFile(f); await applyDirectAnswerCode(code); } catch (err) { showToast(err.message); }
    });
    el['btn-devices-toggle-scan'].addEventListener('click', () => {
      if (state.devicesScannerOpen) { stopDevicesScanner(); return; }
      state.devicesScannerOpen = true;
      el['devices-scanner-box'].hidden = false;
      el['devices-scan-status'].hidden = false;
      el['btn-devices-toggle-scan'].textContent = 'Stop Camera';
      startCameraScanner(el['devices-scan-video'], el['devices-scan-status'], (code) => {
        stopDevicesScanner();
        applyPairingCode(code);
      });
    });
    el['btn-devices-upload-qr'].addEventListener('click', () => el['devices-qr-file-input'].click());
    el['devices-qr-file-input'].addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0]; e.target.value = '';
      if (!f) return;
      try { const code = await decodeQrFromImageFile(f); await applyPairingCode(code); } catch (err) { showToast(err.message); }
    });

    // Direct QR Modal
    el['btn-close-direct-qr'].addEventListener('click', closeDirectQrModal);
    el['direct-qr-modal'].addEventListener('click', (e) => { if (e.target === el['direct-qr-modal']) closeDirectQrModal(); });
    el['btn-copy-offer'].addEventListener('click', () => copyText(el['host-offer-text'].value, 'Offer copied'));
    el['btn-host-save-qr'].addEventListener('click', () => downloadCanvasAsPng(el['host-qr-canvas'], 'lanbridge-offer.png'));
    el['btn-host-upload-qr'].addEventListener('click', () => el['host-qr-file-input'].click());
    el['btn-host-scan-upload-qr'].addEventListener('click', () => el['host-qr-file-input'].click());
    el['host-qr-file-input'].addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0]; e.target.value = '';
      if (!f) return;
      try { stopCameraScanner(); const code = await decodeQrFromImageFile(f); await applyDirectAnswerCode(code); } catch (err) { showToast(err.message); }
    });
    el['btn-host-apply-paste'].addEventListener('click', () => applyDirectAnswerCode(el['host-answer-paste'].value));
    el['btn-host-open-scanner'].addEventListener('click', () => {
      el['direct-step-qr'].hidden = true;
      el['direct-step-scan'].hidden = false;
      startCameraScanner(el['host-scan-video'], el['host-scan-status'], (code) => applyDirectAnswerCode(code));
    });
    el['btn-host-close-scanner'].addEventListener('click', () => {
      stopCameraScanner();
      el['direct-step-scan'].hidden = true;
      el['direct-step-qr'].hidden = false;
    });

    // Transfers dashboard / File Transfer Hub
    if (el['btn-transfers-add-people']) {
      el['btn-transfers-add-people'].addEventListener('click', () => navigate('/people'));
    }
    el['btn-transfers-send'].addEventListener('click', () => {
      if (!hasAnyOpenConnection()) { showToast('Add someone first'); navigate('/people'); return; }
      el['chat-file-input'].click();
    });
    if (el['transfers-dropzone']) {
      const dz = el['transfers-dropzone'];
      dz.addEventListener('click', () => {
        if (!hasAnyOpenConnection()) { showToast('Add someone first'); navigate('/people'); return; }
        el['chat-file-input'].click();
      });
      ['dragenter', 'dragover'].forEach((evtName) => {
        dz.addEventListener(evtName, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dz.classList.add('is-dragover');
        });
      });
      ['dragleave', 'drop'].forEach((evtName) => {
        dz.addEventListener(evtName, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dz.classList.remove('is-dragover');
        });
      });
      dz.addEventListener('drop', (e) => {
        const files = e.dataTransfer && e.dataTransfer.files;
        if (!files || !files.length) return;
        if (!hasAnyOpenConnection()) { showToast('Add someone first'); navigate('/people'); return; }
        enqueueFilesToSend(files);
      });
    }
    el['btn-transfers-empty-cta'].addEventListener('click', () => {
      if (hasAnyOpenConnection()) el['chat-file-input'].click();
      else navigate('/people');
    });
    document.querySelectorAll('[data-tx-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.txFilter = btn.getAttribute('data-tx-filter') || 'all';
        document.querySelectorAll('[data-tx-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderTransfersDashboard();
      });
    });

    // Settings categories & inputs
    document.querySelectorAll('[data-settings-cat]').forEach((btn) => {
      btn.addEventListener('click', () => navigate(`/settings/${btn.getAttribute('data-settings-cat')}`));
    });
    el['btn-settings-upload-avatar'].addEventListener('click', () => el['settings-avatar-input'].click());
    el['settings-avatar-input'].addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) handleAvatarFileSelected(file);
      e.target.value = '';
    });
    el['btn-settings-remove-avatar'].addEventListener('click', () => {
      saveProfile({ avatar: '' });
      showToast('Profile picture removed');
    });
    el['settings-display-name'].addEventListener('input', (e) => saveProfile({ name: e.target.value }));
    el['settings-username'].addEventListener('input', (e) => saveProfile({ username: e.target.value }));
    el['settings-custom-status'].addEventListener('input', (e) => saveProfile({ customStatus: e.target.value }));
    el['toggle-auto-scroll'].addEventListener('change', (e) => { state.prefs.autoScroll = !!e.target.checked; savePreferences(); });
    el['toggle-compact-bubbles'].addEventListener('change', (e) => { state.prefs.compactBubbles = !!e.target.checked; savePreferences(); renderMessages(); });
    if (el['toggle-aos']) {
      el['toggle-aos'].addEventListener('change', (e) => {
        setAlwaysOnScreen(!!e.target.checked);
      });
    }
    if (el['toggle-auto-pip']) {
      el['toggle-auto-pip'].addEventListener('change', (e) => {
        state.prefs.autoPip = !!e.target.checked;
        savePreferences();
        if (state.prefs.autoPip) {
          state.pipDismissedByUser = false;
        }
        syncMiniplayerUi();
      });
    }
    el['toggle-keepalive-audio'].addEventListener('change', (e) => {
      state.prefs.keepAliveAudio = !!e.target.checked;
      savePreferences();
      if (state.prefs.keepAliveAudio && (state.miniplayerOpen || isInSystemPip())) startKeepAliveAudio();
      else stopKeepAliveAudio();
      drawPipCanvasFrame();
    });
    el['btn-settings-pip'].addEventListener('click', () => {
      if (state.miniplayerOpen) hideMiniplayer({ forceExitPip: true, userDismissed: true });
      else showMiniplayer();
    });
    el['btn-settings-offline'].addEventListener('click', warmOfflinePwaCache);
    el['btn-settings-open-devices'].addEventListener('click', () => navigate('/people'));
    el['btn-settings-clear'].addEventListener('click', async () => {
      if (!state.roomId) return;
      state.messages = [];
      state.messageUids.clear();
      revokePreviewUrls();
      await clearRoomStorage(state.roomId);
      renderMessages();
      renderTransfersDashboard();
      showToast('Saved messages cleared');
    });
    el['btn-settings-leave'].addEventListener('click', leaveAndForgetRoom);

    // Appearance controls
    document.querySelectorAll('[data-theme-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.prefs.theme = btn.getAttribute('data-theme-mode');
        savePreferences();
        applyThemeAndAccent();
      });
    });
    document.querySelectorAll('[data-accent-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.prefs.accent = btn.getAttribute('data-accent-color');
        savePreferences();
        applyThemeAndAccent();
      });
    });
    el['input-custom-accent'].addEventListener('input', (e) => {
      state.prefs.accent = e.target.value;
      savePreferences();
      applyThemeAndAccent();
    });

    // Notifications settings
    el['toggle-notif-desktop'].addEventListener('change', (e) => {
      state.prefs.desktopNotifs = !!e.target.checked;
      savePreferences();
      if (state.prefs.desktopNotifs && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        Notification.requestPermission().then(() => syncSettingsUi()).catch(() => {});
      }
    });
    el['toggle-notif-badges'].addEventListener('change', (e) => {
      state.prefs.showBadges = !!e.target.checked;
      savePreferences();
      renderSidebar();
    });
    el['btn-request-notif-perm'].addEventListener('click', async () => {
      if (typeof Notification === 'undefined') { showToast('Browser notifications unsupported'); return; }
      const perm = await Notification.requestPermission();
      if (perm === 'granted') { state.prefs.desktopNotifs = true; el['toggle-notif-desktop'].checked = true; savePreferences(); }
      syncSettingsUi();
      showToast(`Notification permission: ${perm}`);
    });

    // Miniplayer & PiP events
    el['btn-pip-toggle'].addEventListener('click', toggleSystemPip);
    el['btn-miniplayer-close'].addEventListener('click', () => hideMiniplayer({ forceExitPip: true, userDismissed: true }));
    if (el['pip-video']) {
      const onPip = () => {
        const active = isInSystemPip();
        state.pipActive = active;
        if (active) { startKeepAliveHeartbeat(); startKeepAliveAudio(); }
        else if (!state.miniplayerOpen) { stopKeepAliveAudio(); stopKeepAliveHeartbeat(); }
        syncMiniplayerUi();
      };
      el['pip-video'].addEventListener('enterpictureinpicture', onPip);
      el['pip-video'].addEventListener('leavepictureinpicture', onPip);
      el['pip-video'].addEventListener('webkitpresentationmodechanged', onPip);
    }

    // Minimal Text-Only Chat modal
    if (el['btn-close-simple-chat']) {
      el['btn-close-simple-chat'].addEventListener('click', closeSimpleChat);
    }
    if (el['simple-chat-modal']) {
      el['simple-chat-modal'].addEventListener('click', (e) => {
        if (e.target === el['simple-chat-modal']) closeSimpleChat();
      });
    }
    if (el['simple-chat-form']) {
      el['simple-chat-form'].addEventListener('submit', (e) => {
        e.preventDefault();
        sendSimpleChatMessage();
      });
    }
    if (el['simple-chat-input']) {
      el['simple-chat-input'].addEventListener('input', () => {
        const ta = el['simple-chat-input'];
        ta.style.height = 'auto';
        ta.style.height = `${Math.min(120, ta.scrollHeight)}px`;
      });
      el['simple-chat-input'].addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendSimpleChatMessage();
        }
      });
    }

    // iOS modal
    el['btn-close-ios-install'].addEventListener('click', () => { el['ios-install-modal'].hidden = true; });
    el['ios-install-modal'].addEventListener('click', (e) => { if (e.target === el['ios-install-modal']) el['ios-install-modal'].hidden = true; });

    // Global keyboard shortcuts (Ctrl+K, Escape) & click-outside dismiss
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (el['search-modal'].hidden) openSearchModal();
        else closeSearchModal();
      } else if (e.key === 'Escape') {
        closeSearchModal();
        closeDirectQrModal();
        closeSimpleChat();
        closeAllPopovers();
        if (el['ios-install-modal']) el['ios-install-modal'].hidden = true;
      }
    });
    document.addEventListener('click', (e) => {
      const t = e.target;
      if (!el['profile-popover'].hidden && !el['profile-popover'].contains(t) && !t.closest('.member-row,.msg-avatar-btn,.msg-author-btn,#btn-self-profile')) {
        el['profile-popover'].hidden = true;
      }
      if (!el['emoji-popover'].hidden && !el['emoji-popover'].contains(t) && !t.closest('#btn-emoji-picker,.quick-act-btn')) {
        el['emoji-popover'].hidden = true;
      }
      if (!el['notif-popover'].hidden && !el['notif-popover'].contains(t) && !t.closest('#btn-open-notifications')) {
        el['notif-popover'].hidden = true;
      }
      if (!el['context-menu'].hidden && !el['context-menu'].contains(t)) {
        el['context-menu'].hidden = true;
      }
    });

    // History popstate (browser Back/Forward)
    window.addEventListener('popstate', () => applyRoute());
    window.addEventListener('online', () => { updateNetworkIndicator(); probeAllPeersNow(); pollPairMailboxesNow(); });
    window.addEventListener('offline', () => { updateNetworkIndicator(); probeAllPeersNow(); });
  }

  async function init() {
    cacheDom();
    ensurePersistentPeerIdentity();
    initProfile();
    initPreferences();
    bindEvents();
    setupPwaInstall();
    setupWakeLockVisibilityReacquire();
    updateNetworkIndicator();
    setStatus('Ready on local device', 'neutral');
    registerServiceWorker();
    countCachedAppAssets();
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
    await restoreSavedRoomOnBoot();
    if (state.prefs.alwaysOnScreen) {
      setAlwaysOnScreen(true, { notify: false });
    }
    applyRoute();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
