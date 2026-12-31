import { FILE_CHUNK_SIZE, LARGE_FILE_CHUNK_STORAGE_BYTES, MAX_INLINE_PREVIEW_BYTES, STORAGE_BLOCK_BYTES } from '../core/config.js';
import { el } from '../core/dom.js';
import { navigate } from '../core/router.js';
import { state } from '../core/state.js';
import { addMessage, createChatActionButton, createDeviceIconEl, hasAnyOpenConnection, renderMessages } from './chat.js';
import { safeSendBinary, safeSendJson, waitForBufferLow } from '../network/qr.js';
import { getPeerHealthInfo, reconnectToPairedDevice } from '../network/signaling.js';
import { deleteStoredFileData, idbDelete, idbDeleteByIndex, idbGetDetailed, idbPutBatch, idbReadTransferBlobDetailed, opfsCreateWriter, opfsDeleteFile, opfsReadFileDetailed, persistChunkedFileManifest, persistFileBlob, persistMessageRecord, persistOpfsFileManifest } from '../storage/db.js';
import { pushNotification, showToast } from '../ui/notifications.js';
import { getEffectiveRoster, renderSidebar } from '../ui/sidebar.js';
import { createFileIconEl, formatBytes, formatSpeed, formatTimeFull } from '../utils/format.js';

export function updateTransferSpeed(msg) {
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

export function clearFileProgressTimer(msgId) {
  if (!msgId) return;
  const timer = state.progressThrottleTimers.get(msgId);
  if (timer) {
    clearTimeout(timer);
    state.progressThrottleTimers.delete(msgId);
  }
}

export function scheduleFileProgressUpdate(msg) {
  if (!msg || !msg.id) return;
  if (state.progressThrottleTimers.has(msg.id)) return;
  const timer = setTimeout(() => {
    state.progressThrottleTimers.delete(msg.id);
    if (msg.complete || msg.failed) return;
    updateFileProgressInDom(msg);
  }, 80);
  state.progressThrottleTimers.set(msg.id, timer);
}

export function getFileProgressMetaText(msg, pct, speed) {
  if (msg.failed) {
    return `${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} · Failed`;
  }
  if (msg.complete) {
    return `${formatBytes(msg.size)} · ${msg.direction === 'in' ? `From ${msg.fromName || 'Peer'}` : 'Sent'}`;
  }
  const prefix = msg.direction === 'in' ? `From ${msg.fromName || 'Peer'} · ` : '';
  return `${prefix}${formatBytes(msg.transferred)} / ${formatBytes(msg.size)} (${pct}%)${speed ? ` · ${speed}` : ''}`;
}

export function updateFileProgressInDom(msg) {
  const pct = msg.size > 0 ? Math.min(100, Math.round((msg.transferred / msg.size) * 100)) : 100;
  const speed = !msg.complete && !msg.failed ? formatSpeed(updateTransferSpeed(msg)) : '';
  const statusText = getFileProgressMetaText(msg, pct, speed);

  document.querySelectorAll(`[data-file-bar="${msg.id}"]`).forEach((b) => { b.style.width = `${pct}%`; });
  document.querySelectorAll(`[data-file-status="${msg.id}"]`).forEach((l) => { l.textContent = statusText; });
  document.querySelectorAll(`[data-file-state="${msg.id}"]`).forEach((s) => {
    s.textContent = msg.failed ? 'Failed' : msg.complete ? 'Completed' : (msg.direction === 'out' ? `Sending ${pct}%` : `Receiving ${pct}%`);
  });
}

export function renderTransfersPeersStrip() {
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

export function renderTransfersDashboard() {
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

export function mergeUint8Arrays(parts, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

export function queueCoalescedBlockFlush(rec) {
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

export function handleIncomingFileStart(fromSlot, packet) {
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

export function handleIncomingFileChunk(fromSlot, seq, payload) {
  const rec = fromSlot.incomingFiles.get(seq);
  if (!rec || (rec.msg && rec.msg.failed) || rec.writeFailed || rec.aborted) return;
  const copy = new Uint8Array(payload.byteLength);
  copy.set(payload);
  rec.receivedPacketCount++;
  rec.receivedBytes += copy.byteLength;
  rec.coalesceParts.push(copy);
  rec.coalesceBytes += copy.byteLength;
  if (rec.isWatchFile) {
    if (typeof rec.onProgress === 'function') rec.onProgress(rec);
  } else if (rec.msg) {
    rec.msg.transferred = rec.receivedBytes;
    if (rec.receivedPacketCount === 1) updateFileProgressInDom(rec.msg);
    else scheduleFileProgressUpdate(rec.msg);
  }
  if (rec.coalesceBytes >= STORAGE_BLOCK_BYTES) {
    queueCoalescedBlockFlush(rec);
  }
}

export async function handleIncomingFileEnd(fromSlot, packet) {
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

export async function downloadSavedFile(msg) {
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

export function enqueueFilesToSend(fileList) {
  if (!hasAnyOpenConnection()) { showToast('Connect at least one device first'); return; }
  Array.from(fileList || []).forEach((f) => state.outgoingFileQueue.push(f));
  if (!state.isSendingFile) processOutgoingFileQueue();
}

export async function processOutgoingFileQueue() {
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

export async function sendSingleFile(file) {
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
