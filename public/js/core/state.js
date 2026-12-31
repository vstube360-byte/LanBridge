export const state = {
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
  activeCodePeers: new Map(), // peerId -> 4-char pairing code
  pairingCodeSession: null, // { code, role, expiresAt, pollTimer, tickTimer, busy, serverOk }

  // Watch Together (Video Live Share + Synced Playback)
  watch: {
    mode: 'idle', // 'idle' | 'live-file' | 'live-screen' | 'local-sync' | 'receiving'
    title: '',
    fileKey: '',
    fileSize: 0,
    fileMime: '',
    localFile: null,
    autoLoadedFromHost: false,
    localUrl: null,
    liveStream: null,
    remoteStream: null,
    remotePeerId: '',
    remotePeerName: '',
    remoteMode: '', // '' | 'live-file' | 'live-screen' | 'local-sync'
    hasRemoteFrames: false,
    lastStreamReqAt: 0,
    canvasCaptureTimer: null,
    canvasCaptureEl: null,
    liveStreamTrackListener: null,
    captureFallbackActive: false,
    cachedFiles: new Map(), // fileKey -> File | Blob
    peerFileStatus: new Map(), // peerId -> { fileKey, state, pct, speedBps }
    activeSends: new Map(), // peerId -> { fileKey, seq, cancelled }
    incomingTransfer: null, // { peerId, peerName, fileKey, name, size, transferred, pct, speedBps, lastTs, lastBytes }
    duration: 0,
    currentTime: 0,
    paused: true,
    playbackRate: 1,
    syncTimer: null,
    saveTimer: null,
    suppressEmitUntil: 0,
    lastRemoteSyncAt: 0,
    isSeeking: false,
    pendingResumeTime: 0,
    savedList: [], // [{ fileKey, title, time, duration, updatedAt }]
  },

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
