import { PRECACHE_URLS } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { showToast } from '../ui/notifications.js';
import { syncSettingsUi } from '../ui/settings.js';

export async function copyText(text, msg) {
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

export function revokePreviewUrls() {
  state.previewUrls.forEach((url) => { try { URL.revokeObjectURL(url); } catch (_err) {} });
  state.previewUrls.clear();
}

export async function countCachedAppAssets() {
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

export async function warmOfflinePwaCache() {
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

export function setupPwaInstall() {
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

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}
