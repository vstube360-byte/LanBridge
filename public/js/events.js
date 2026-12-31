import { el } from './core/dom.js';
import { applyRoute, closeAllPopovers, closeMobileSidebar, navigate, openMobileSidebar, syncChatLayout } from './core/router.js';
import { state } from './core/state.js';
import { applyThemeAndAccent } from './core/theme.js';
import { autoGrowComposer, closeSimpleChat, hasAnyOpenConnection, insertFormatting, renderMessages, sendPayload, sendSimpleChatMessage, syncReplyBanner } from './features/chat.js';
import { applyDirectAnswerCode, applyPairingCode, closeDirectQrModal, generateInlineOfferQr } from './features/devices.js';
import { drawPipCanvasFrame, hideMiniplayer, isInSystemPip, setAlwaysOnScreen, showMiniplayer, startKeepAliveAudio, startKeepAliveHeartbeat, stopKeepAliveAudio, stopKeepAliveHeartbeat, syncMiniplayerUi, toggleSystemPip } from './features/keepalive.js';
import { closeSearchModal, openSearchModal, renderSearchResults } from './features/search.js';
import { enqueueFilesToSend, renderTransfersDashboard } from './features/transfers.js';
import { applyWatchResume, bindWatchVideoEvents, dismissWatchResume, forceWatchSyncNow, removeCurrentWatchCopy, saveCurrentWatchCopy, seekWatchBy, seekWatchToPercent, setWatchPlaybackRate, startLiveScreenShare, startLiveVideoFileShare, startLocalSyncedMovie, stopWatchSession, toggleWatchFullscreen, toggleWatchMute, toggleWatchPlayPause, unmuteWatchVideo } from './features/watch.js';
import { decodeQrFromImageFile, downloadCanvasAsPng, startCameraScanner, stopCameraScanner, stopDevicesScanner } from './network/qr.js';
import { leaveAndForgetRoom } from './network/room.js';
import { pollPairMailboxesNow, probeAllPeersNow } from './network/signaling.js';
import { joinWithShortCode, normalizePairCode, startHostShortCode, stopShortCodeSession } from './network/shortcode.js';
import { clearRoomStorage } from './storage/db.js';
import { renderNotificationsPanel, showToast } from './ui/notifications.js';
import { openEmojiPicker, openProfilePopover, positionFloatingEl } from './ui/popovers.js';
import { syncSettingsUi, updateNetworkIndicator } from './ui/settings.js';
import { renderSidebar } from './ui/sidebar.js';
import { handleAvatarFileSelected, savePreferences, saveProfile, toggleMuteConvo } from './utils/format.js';
import { copyText, revokePreviewUrls, warmOfflinePwaCache } from './utils/pwa.js';

export function bindEvents() {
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

  // Watch Together (Video Live Share + Synced Movie Playback)
  bindWatchVideoEvents();
  if (el['btn-watch-share-file']) el['btn-watch-share-file'].addEventListener('click', () => el['watch-live-file-input'] && el['watch-live-file-input'].click());
  if (el['btn-watch-local-file']) el['btn-watch-local-file'].addEventListener('click', () => el['watch-local-file-input'] && el['watch-local-file-input'].click());
  if (el['btn-watch-wait-action']) {
    el['btn-watch-wait-action'].addEventListener('click', () => {
      if (state.watch.remoteMode === 'local-sync' && !state.watch.incomingTransfer) {
        if (el['watch-local-file-input']) el['watch-local-file-input'].click();
      } else {
        forceWatchSyncNow();
      }
    });
  }
  if (el['btn-watch-wait-local']) el['btn-watch-wait-local'].addEventListener('click', () => el['watch-local-file-input'] && el['watch-local-file-input'].click());
  if (el['btn-watch-save-copy']) el['btn-watch-save-copy'].addEventListener('click', saveCurrentWatchCopy);
  if (el['btn-watch-remove-copy']) el['btn-watch-remove-copy'].addEventListener('click', removeCurrentWatchCopy);
  if (el['btn-watch-share-screen']) el['btn-watch-share-screen'].addEventListener('click', startLiveScreenShare);
  if (el['btn-watch-stop']) el['btn-watch-stop'].addEventListener('click', () => stopWatchSession({ notify: true, broadcast: true }));
  if (el['btn-watch-sync-now']) el['btn-watch-sync-now'].addEventListener('click', forceWatchSyncNow);
  if (el['btn-watch-play']) el['btn-watch-play'].addEventListener('click', toggleWatchPlayPause);
  if (el['btn-watch-back10']) el['btn-watch-back10'].addEventListener('click', () => seekWatchBy(-10));
  if (el['btn-watch-fwd10']) el['btn-watch-fwd10'].addEventListener('click', () => seekWatchBy(10));
  if (el['btn-watch-mute']) el['btn-watch-mute'].addEventListener('click', toggleWatchMute);
  if (el['watch-unmute-btn']) el['watch-unmute-btn'].addEventListener('click', unmuteWatchVideo);
  if (el['btn-watch-fullscreen']) el['btn-watch-fullscreen'].addEventListener('click', toggleWatchFullscreen);
  if (el['btn-watch-resume']) el['btn-watch-resume'].addEventListener('click', applyWatchResume);
  if (el['btn-watch-resume-dismiss']) el['btn-watch-resume-dismiss'].addEventListener('click', dismissWatchResume);
  if (el['watch-rate-select']) el['watch-rate-select'].addEventListener('change', (e) => setWatchPlaybackRate(e.target.value));
  if (el['watch-live-file-input']) {
    el['watch-live-file-input'].addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) startLiveVideoFileShare(f);
    });
  }
  if (el['watch-local-file-input']) {
    el['watch-local-file-input'].addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) startLocalSyncedMovie(f);
    });
  }
  if (el['watch-seek']) {
    el['watch-seek'].addEventListener('input', () => { state.watch.isSeeking = true; });
    el['watch-seek'].addEventListener('change', (e) => {
      state.watch.isSeeking = false;
      seekWatchToPercent(Number(e.target.value));
    });
  }

  // People page (Direct WebRTC QR Offer/Answer pairing)
  // Quick 4-Character Pairing Code
  el['btn-code-generate'].addEventListener('click', startHostShortCode);
  el['btn-code-regen'].addEventListener('click', startHostShortCode);
  el['btn-code-cancel'].addEventListener('click', () => stopShortCodeSession({ leaveMailbox: true, notify: true }));
  el['btn-code-copy'].addEventListener('click', () => {
    const code = el['code-display-value'] ? el['code-display-value'].textContent.trim() : '';
    if (code && code !== '----') copyText(code, `Code ${code} copied`);
  });
  el['code-join-input'].addEventListener('input', (e) => {
    const norm = normalizePairCode(e.target.value);
    if (e.target.value !== norm) e.target.value = norm;
    if (el['code-join-status']) delete el['code-join-status'].dataset.persistMsg;
    if (norm.length === 4 && (!state.pairingCodeSession || state.pairingCodeSession.code !== norm)) {
      joinWithShortCode(norm);
    }
  });
  el['code-join-form'].addEventListener('submit', (e) => {
    e.preventDefault();
    joinWithShortCode(el['code-join-input'].value);
  });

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
  if (el['btn-people-copy-offer']) {
    el['btn-people-copy-offer'].addEventListener('click', () => {
      const token = el['people-offer-token'] ? el['people-offer-token'].value.trim() : '';
      if (token) copyText(token, 'Offer token copied');
    });
  }
  if (el['btn-people-apply-answer']) {
    el['btn-people-apply-answer'].addEventListener('click', async () => {
      const raw = el['people-answer-paste'] ? el['people-answer-paste'].value.trim() : '';
      if (!raw) { showToast('Paste an Answer token first'); return; }
      await applyDirectAnswerCode(raw);
    });
  }
  if (el['btn-devices-apply-offer']) {
    el['btn-devices-apply-offer'].addEventListener('click', async () => {
      const raw = el['devices-offer-paste'] ? el['devices-offer-paste'].value.trim() : '';
      if (!raw) { showToast('Paste an Offer token first'); return; }
      await applyPairingCode(raw);
    });
  }
  if (el['btn-devices-copy-answer']) {
    el['btn-devices-copy-answer'].addEventListener('click', () => {
      const token = el['devices-answer-code'] ? el['devices-answer-code'].value.trim() : '';
      if (token) copyText(token, 'Answer token copied');
    });
  }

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
