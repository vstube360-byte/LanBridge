export const DATA_CHANNEL_NAME = 'local-sync';

export const PAYLOAD_PREFIX = 'LB1:';

export const DEFAULT_LOCAL_STORE_ID = 'direct-local';

export const STORAGE_KEYS = {
  NAME: 'lanbridge_display_name',
  USERNAME: 'lanbridge_username',
  STATUS_MSG: 'lanbridge_custom_status',
  AVATAR: 'lanbridge_avatar',
  PREFS: 'lanbridge_prefs',
  PEER_ID: 'lanbridge_peer_id',
  TONE_INDEX: 'lanbridge_tone_index',
  ACTIVE_ROOM: 'lanbridge_active_room',
  WATCH_PROGRESS: 'lanbridge_watch_progress',
};

export const IDB_NAME = 'lanbridge_db';

export const IDB_VERSION = 2;

export const ICE_GATHER_TIMEOUT_MS = 4000;

export const FILE_CHUNK_SIZE = 16384;

export const FILE_BUFFER_HIGH_WATER = 131072;

export const FILE_BUFFER_LOW_WATER = 32768;

export const CHUNK_FLUSH_BATCH = 32;

export const STORAGE_BLOCK_BYTES = 1024 * 1024; // 1 MB coalesced storage blocks (64x fewer IDB records & fast OPFS writes)

export const LARGE_FILE_CHUNK_STORAGE_BYTES = 25 * 1024 * 1024;

export const MAX_INLINE_PREVIEW_BYTES = 12 * 1024 * 1024;

export const SIGNAL_POLL_FAST_MS = 2000;

export const SIGNAL_POLL_IDLE_MS = 5000;

export const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/vendor/pako.min.js',
  '/vendor/qrcode.js',
  '/vendor/jsQR.js',
  '/css/base.css',
  '/css/layout.css',
  '/css/views.css',
  '/css/overlays.css',
  '/css/shell.css',
  '/js/main.js',
  '/js/events.js',
  '/js/core/config.js',
  '/js/core/state.js',
  '/js/core/dom.js',
  '/js/core/theme.js',
  '/js/core/router.js',
  '/js/storage/db.js',
  '/js/utils/format.js',
  '/js/utils/pwa.js',
  '/js/ui/notifications.js',
  '/js/ui/settings.js',
  '/js/ui/sidebar.js',
  '/js/ui/popovers.js',
  '/js/network/qr.js',
  '/js/network/signaling.js',
  '/js/network/shortcode.js',
  '/js/network/mesh.js',
  '/js/network/room.js',
  '/js/features/devices.js',
  '/js/features/watch.js',
  '/js/features/watch-files.js',
  '/js/features/chat.js',
  '/js/features/transfers.js',
  '/js/features/search.js',
  '/js/features/keepalive.js',
];

export const QUICK_REACTIONS = ['👍', '❤️', '😂', '🔥', '🎉', '✅'];

export const EMOJI_CATALOG = [
  '😀','😃','😄','😁','😅','😂','🤣','😊','😇','🙂','😉','😍','🥰','😘','😎','🤩','🥳',
  '🤔','🤨','😐','😑','🙄','😏','😴','🤯','😮','😢','😭','😤','😡','🙏','👏','🙌',
  '👍','👎','👌','✌️','🤞','🤝','💪','❤️','🧡','💛','💚','💙','💜','🖤','🔥','✨',
  '⭐','🎉','🎊','💯','✅','❌','⚠️','⚡','📎','📁','📷','🎬','🎵','💻','📱','🔒',
];

export const SETTINGS_CATS = new Set(['general', 'appearance', 'notifications', 'devices', 'privacy', 'about']);
