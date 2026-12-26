import { cacheDom } from './core/dom.js';
import { applyRoute } from './core/router.js';
import { state } from './core/state.js';
import { bindEvents } from './events.js';
import { setAlwaysOnScreen, setupWakeLockVisibilityReacquire } from './features/keepalive.js';
import { restoreSavedRoomOnBoot } from './network/room.js';
import { setStatus, updateNetworkIndicator } from './ui/settings.js';
import { ensurePersistentPeerIdentity, initPreferences, initProfile } from './utils/format.js';
import { countCachedAppAssets, registerServiceWorker, setupPwaInstall } from './utils/pwa.js';

export async function init() {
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
