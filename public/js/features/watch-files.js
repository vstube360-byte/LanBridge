import { FILE_CHUNK_SIZE, LARGE_FILE_CHUNK_STORAGE_BYTES } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';
import { safeSendBinary, safeSendJson, waitForBufferLow } from '../network/qr.js';
import { isPeerSlotAlive } from '../network/signaling.js';
import {
  deleteStoredFileData,
  idbDeleteByIndex,
  idbGetAll,
  idbGetDetailed,
  idbReadTransferBlobDetailed,
  opfsCreateWriter,
  opfsDeleteFile,
  opfsReadFileDetailed,
  persistChunkedFileManifest,
  persistFileBlob,
  persistOpfsFileManifest,
} from '../storage/db.js';
import { showToast } from '../ui/notifications.js';
import { formatBytes, formatSpeed } from '../utils/format.js';
import { queueCoalescedBlockFlush } from './transfers.js';

let onFileReadyHandler = null;
let progressRenderTimer = null;

export function setWatchFileReadyHandler(fn) {
  onFileReadyHandler = typeof fn === 'function' ? fn : null;
}

export function watchFileUid(fileKey) {
  return `watch-cache-${fileKey}`;
}

export function makeWatchFileKey(file) {
  if (!file) return '';
  return `${(file.name || 'video').toLowerCase()}::${file.size || 0}`;
}

async function readBlobFromFileRecord(fileRec) {
  if (!fileRec) return null;
  if (fileRec.storage === 'opfs' && fileRec.fileName) {
    const res = await opfsReadFileDetailed(fileRec.fileName);
    return res.file || null;
  }
  if (fileRec.blob) {
    return fileRec.blob;
  }
  if (fileRec.storage === 'chunks' && fileRec.transferKey) {
    const res = await idbReadTransferBlobDetailed(fileRec.transferKey, fileRec.mime || 'video/mp4');
    return res.blob || null;
  }
  return null;
}

export async function findLocalWatchFile(fileKey, name = '', size = 0) {
  const w = state.watch;
  const expectedSize = Number(size) || 0;
  const normName = String(name || '').toLowerCase();

  if (w.localFile && w.fileKey === fileKey && (!expectedSize || w.localFile.size === expectedSize)) {
    return { blob: w.localFile, storageUid: '' };
  }

  const cached = w.cachedFiles.get(fileKey);
  if (cached && (!expectedSize || cached.size === expectedSize)) {
    return { blob: cached, storageUid: watchFileUid(fileKey) };
  }

  // Reuse any matching file already held in session memory (e.g. from Transfers tab)
  for (const [uid, blob] of state.liveFileBlobs.entries()) {
    if (!blob) continue;
    const msg = state.messages.find((m) => m.uid === uid);
    if (!msg) continue;
    const matchesName = normName ? String(msg.name || '').toLowerCase() === normName : true;
    const matchesSize = expectedSize ? blob.size === expectedSize : true;
    if (matchesName && matchesSize) {
      w.cachedFiles.set(fileKey, blob);
      return { blob, storageUid: uid };
    }
  }

  // Check deterministic watch cache record first
  const cacheUid = watchFileUid(fileKey);
  const directRes = await idbGetDetailed('files', cacheUid);
  if (directRes.value) {
    const blob = await readBlobFromFileRecord(directRes.value);
    if (blob && (!expectedSize || blob.size === expectedSize)) {
      w.cachedFiles.set(fileKey, blob);
      return { blob, storageUid: cacheUid };
    }
  }

  // Fall back to any matching completed transfer already saved in IDB/OPFS
  const allFiles = await idbGetAll('files');
  for (let i = 0; i < allFiles.length; i++) {
    const rec = allFiles[i];
    if (!rec) continue;
    const matchesName = normName ? String(rec.name || '').toLowerCase() === normName : false;
    const matchesSize = expectedSize ? Number(rec.size) === expectedSize : false;
    if (matchesName && matchesSize) {
      const blob = await readBlobFromFileRecord(rec);
      if (blob && blob.size === expectedSize) {
        w.cachedFiles.set(fileKey, blob);
        return { blob, storageUid: rec.uid };
      }
    }
  }

  return null;
}

function scheduleWatchFileSyncUi() {
  if (progressRenderTimer) return;
  progressRenderTimer = setTimeout(() => {
    progressRenderTimer = null;
    renderWatchFileSyncUi();
  }, 150);
}

export function cancelWatchFileSends(peerId = null) {
  const w = state.watch;
  const targets = peerId ? [peerId] : Array.from(w.activeSends.keys());
  targets.forEach((id) => {
    const entry = w.activeSends.get(id);
    if (!entry) return;
    entry.cancelled = true;
    w.activeSends.delete(id);
    const slot = state.peers.get(id);
    if (slot && isPeerSlotAlive(slot)) {
      safeSendJson(slot.dc, { kind: 'watch-file-cancel', seq: entry.seq, fileKey: entry.fileKey });
    }
  });
  if (!peerId) {
    w.peerFileStatus.clear();
  } else {
    w.peerFileStatus.delete(peerId);
  }
  renderWatchFileSyncUi();
}

export function ensureWatchFileOnPeer(slot) {
  const w = state.watch;
  if (!slot || !isPeerSlotAlive(slot)) return;
  if (w.mode !== 'live-file' && w.mode !== 'local-sync') return;
  if (w.autoLoadedFromHost) return;
  if (!w.localFile || !w.fileKey || w.localFile.size <= 0) return;

  const existingStatus = w.peerFileStatus.get(slot.id);
  if (existingStatus && existingStatus.fileKey === w.fileKey && (existingStatus.state === 'have' || existingStatus.state === 'sending')) {
    return;
  }

  w.peerFileStatus.set(slot.id, { fileKey: w.fileKey, state: 'checking', pct: 0, speedBps: 0 });
  safeSendJson(slot.dc, {
    kind: 'watch-file-check',
    fileKey: w.fileKey,
    name: w.title || w.localFile.name || 'video.mp4',
    size: w.localFile.size,
    mime: w.fileMime || w.localFile.type || 'video/mp4',
    fromId: state.selfId,
    fromName: state.selfName,
  });
  renderWatchFileSyncUi();
}

export function ensureWatchFileOnAllPeers() {
  state.peers.forEach((slot) => ensureWatchFileOnPeer(slot));
}

async function sendWatchFileToPeer(slot, file, fileKey) {
  const w = state.watch;
  if (!slot || !isPeerSlotAlive(slot) || !file || !fileKey) return;

  const prev = w.activeSends.get(slot.id);
  if (prev) {
    prev.cancelled = true;
    safeSendJson(slot.dc, { kind: 'watch-file-cancel', seq: prev.seq, fileKey: prev.fileKey });
  }

  const seq = slot.nextOutSeq++;
  const sendState = { fileKey, seq, cancelled: false };
  w.activeSends.set(slot.id, sendState);
  w.peerFileStatus.set(slot.id, { fileKey, state: 'sending', pct: 0, speedBps: 0 });
  renderWatchFileSyncUi();

  const fileName = w.title || file.name || 'video.mp4';
  const mime = w.fileMime || file.type || 'video/mp4';

  try {
    safeSendJson(slot.dc, {
      kind: 'watch-file-start',
      seq,
      fileKey,
      name: fileName,
      size: file.size,
      mime,
      ts: Date.now(),
      fromId: state.selfId,
      fromName: state.selfName,
    });

    let offset = 0;
    let chunks = 0;
    let lastTs = Date.now();
    let lastBytes = 0;
    let speedBps = 0;

    while (offset < file.size) {
      if (sendState.cancelled || !isPeerSlotAlive(slot)) {
        throw new Error('Cancelled');
      }
      const end = Math.min(offset + FILE_CHUNK_SIZE, file.size);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      if (sendState.cancelled || !isPeerSlotAlive(slot)) {
        throw new Error('Cancelled');
      }

      const pkt = new ArrayBuffer(4 + bytes.byteLength);
      new DataView(pkt).setUint32(0, seq, false);
      new Uint8Array(pkt, 4).set(bytes);
      await safeSendBinary(slot.dc, pkt);

      offset = end;
      chunks++;
      const now = Date.now();
      const dt = (now - lastTs) / 1000;
      if (dt >= 0.25) {
        const instant = (offset - lastBytes) / dt;
        speedBps = speedBps ? speedBps * 0.6 + instant * 0.4 : instant;
        lastTs = now;
        lastBytes = offset;
      }
      const pct = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
      w.peerFileStatus.set(slot.id, { fileKey, state: 'sending', pct, speedBps });
      scheduleWatchFileSyncUi();

      if (chunks % 16 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (sendState.cancelled || !isPeerSlotAlive(slot)) {
      throw new Error('Cancelled');
    }
    await waitForBufferLow(slot.dc, 0);
    safeSendJson(slot.dc, {
      kind: 'watch-file-end',
      seq,
      fileKey,
      size: file.size,
      chunks,
      ts: Date.now(),
    });
    w.peerFileStatus.set(slot.id, { fileKey, state: 'sending', pct: 100, speedBps: 0 });
    renderWatchFileSyncUi();
  } catch (_err) {
    if (w.activeSends.get(slot.id) === sendState) {
      w.activeSends.delete(slot.id);
    }
    if (!sendState.cancelled) {
      w.peerFileStatus.set(slot.id, { fileKey, state: 'failed', pct: 0, speedBps: 0 });
      if (isPeerSlotAlive(slot)) {
        safeSendJson(slot.dc, { kind: 'watch-file-cancel', seq, fileKey });
      }
      renderWatchFileSyncUi();
    }
    return;
  }

  if (w.activeSends.get(slot.id) === sendState) {
    w.activeSends.delete(slot.id);
  }
}

async function handleIncomingWatchFileStart(slot, packet) {
  const w = state.watch;
  const fileKey = packet.fileKey || '';
  if (!fileKey) return;
  const expectedSize = Number(packet.size) || 0;
  const transferKey = `watch-${slot.id}-${packet.seq}-${packet.ts || Date.now()}`;

  // Clean up any previous unfinished watch file transfer from this peer
  slot.incomingFiles.forEach((existingRec, existingSeq) => {
    if (existingRec.isWatchFile) {
      existingRec.aborted = true;
      slot.incomingFiles.delete(existingSeq);
      if (existingRec.opfsWriter) {
        try { existingRec.opfsWriter.abort().catch(() => {}); } catch (_e) {}
      }
      if (existingRec.opfsFileName) opfsDeleteFile(existingRec.opfsFileName);
      idbDeleteByIndex('chunks', 'by_transfer', existingRec.transferKey);
    }
  });

  w.incomingTransfer = {
    peerId: slot.id,
    peerName: packet.fromName || slot.name || 'Peer',
    fileKey,
    name: packet.name || 'video.mp4',
    mime: packet.mime || 'video/mp4',
    size: expectedSize,
    transferred: 0,
    pct: 0,
    speedBps: 0,
    lastTs: Date.now(),
    lastBytes: 0,
  };

  const rec = {
    isWatchFile: true,
    watchFileKey: fileKey,
    watchName: packet.name || 'video.mp4',
    watchMime: packet.mime || 'video/mp4',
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
    onProgress: (r) => {
      const inc = state.watch.incomingTransfer;
      if (!inc || inc.fileKey !== fileKey) return;
      inc.transferred = r.receivedBytes;
      inc.pct = expectedSize > 0 ? Math.min(100, Math.round((r.receivedBytes / expectedSize) * 100)) : 100;
      const now = Date.now();
      const dt = (now - inc.lastTs) / 1000;
      if (dt >= 0.25) {
        const instant = (r.receivedBytes - inc.lastBytes) / dt;
        inc.speedBps = inc.speedBps ? inc.speedBps * 0.6 + instant * 0.4 : instant;
        inc.lastTs = now;
        inc.lastBytes = r.receivedBytes;
      }
      scheduleWatchFileSyncUi();
    },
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

  slot.incomingFiles.set(packet.seq, rec);
  if (w.mode === 'idle') {
    w.mode = 'receiving';
    w.remotePeerId = slot.id;
    w.remotePeerName = packet.fromName || slot.name || 'Peer';
    w.title = packet.name || w.title || 'Shared Video';
    w.fileKey = fileKey;
    w.fileSize = expectedSize;
    w.fileMime = packet.mime || 'video/mp4';
  }
  renderWatchFileSyncUi();
}

async function handleIncomingWatchFileEnd(slot, packet) {
  const rec = slot.incomingFiles.get(packet.seq);
  if (!rec || !rec.isWatchFile) return;
  slot.incomingFiles.delete(packet.seq);

  const w = state.watch;
  const fileKey = rec.watchFileKey || packet.fileKey || '';
  const cacheUid = watchFileUid(fileKey);
  const expectedSize = Number(packet.size) || rec.expectedSize || 0;
  const expectedChunks = typeof packet.chunks === 'number' ? packet.chunks : null;

  try {
    queueCoalescedBlockFlush(rec);
    await rec.flushPromise;
    if (!rec.storageReady) {
      await rec.storageInitPromise;
      rec.storageReady = true;
    }

    if (rec.writeFailed) {
      const err = new Error(rec.writeError === 'QuotaExceededError' ? 'Storage full' : 'Could not save video');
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
    let blob = null;

    if (rec.opfsWriter && rec.opfsFileName) {
      await rec.opfsWriter.close();
      rec.opfsWriter = null;
      const verify = await opfsReadFileDetailed(rec.opfsFileName);
      if (!verify.file || (finalSize > 0 && verify.file.size < finalSize)) {
        throw new Error('Saved video verification failed');
      }
      // Replace any previous cached copy under the same deterministic watch UID
      const prevRec = await idbGetDetailed('files', cacheUid);
      if (prevRec.value && prevRec.value.storage === 'opfs' && prevRec.value.fileName && prevRec.value.fileName !== rec.opfsFileName) {
        await opfsDeleteFile(prevRec.value.fileName);
      }
      await persistOpfsFileManifest(cacheUid, rec.opfsFileName, {
        name: rec.watchName,
        mime: rec.watchMime,
        size: finalSize,
      });
      blob = verify.file;
    } else if (finalSize > LARGE_FILE_CHUNK_STORAGE_BYTES) {
      const prevRec = await idbGetDetailed('files', cacheUid);
      if (prevRec.value && prevRec.value.storage === 'chunks' && prevRec.value.transferKey && prevRec.value.transferKey !== rec.transferKey) {
        await idbDeleteByIndex('chunks', 'by_transfer', prevRec.value.transferKey);
      }
      await persistChunkedFileManifest(cacheUid, rec.transferKey, {
        name: rec.watchName,
        mime: rec.watchMime,
        size: finalSize,
        chunkCount: rec.storageBlockIndex,
      });
      const blobRes = await idbReadTransferBlobDetailed(rec.transferKey, rec.watchMime);
      blob = blobRes.blob;
    } else {
      const blobRes = await idbReadTransferBlobDetailed(rec.transferKey, rec.watchMime);
      blob = blobRes.blob;
      if (blob && blob.size > 0) {
        await persistFileBlob(cacheUid, blob, { name: rec.watchName, mime: rec.watchMime });
      }
      await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
    }

    if (!blob || (finalSize > 0 && blob.size === 0)) {
      throw new Error('Could not read downloaded video');
    }

    w.cachedFiles.set(fileKey, blob);
    if (w.incomingTransfer && w.incomingTransfer.fileKey === fileKey) {
      w.incomingTransfer = null;
    }

    if (isPeerSlotAlive(slot)) {
      safeSendJson(slot.dc, {
        kind: 'watch-file-have',
        fileKey,
        size: finalSize,
        fromId: state.selfId,
      });
    }

    if (onFileReadyHandler) {
      onFileReadyHandler(blob, {
        fileKey,
        name: rec.watchName,
        size: finalSize,
        mime: rec.watchMime,
        slot,
        fromCache: false,
      });
    }
    renderWatchFileSyncUi();
  } catch (err) {
    rec.aborted = true;
    rec.coalesceParts = [];
    rec.coalesceBytes = 0;
    if (rec.opfsWriter) {
      try { await rec.opfsWriter.abort(); } catch (_e) {}
      rec.opfsWriter = null;
    }
    if (rec.opfsFileName) await opfsDeleteFile(rec.opfsFileName);
    await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
    if (w.incomingTransfer && w.incomingTransfer.fileKey === fileKey) {
      w.incomingTransfer = null;
    }
    renderWatchFileSyncUi();
    showToast(`Could not sync video file${err && err.message ? `: ${err.message}` : ''}`);
  }
}

async function handleIncomingWatchFileCancel(slot, packet) {
  const rec = slot.incomingFiles.get(packet.seq);
  if (rec && rec.isWatchFile) {
    rec.aborted = true;
    rec.coalesceParts = [];
    rec.coalesceBytes = 0;
    slot.incomingFiles.delete(packet.seq);
    if (rec.opfsWriter) {
      try { await rec.opfsWriter.abort(); } catch (_e) {}
      rec.opfsWriter = null;
    }
    if (rec.opfsFileName) await opfsDeleteFile(rec.opfsFileName);
    await idbDeleteByIndex('chunks', 'by_transfer', rec.transferKey);
  }
  if (state.watch.incomingTransfer && (!packet.fileKey || state.watch.incomingTransfer.fileKey === packet.fileKey)) {
    state.watch.incomingTransfer = null;
  }
  renderWatchFileSyncUi();
}

export async function handleWatchFilePacket(slot, packet) {
  if (!slot || !packet) return;
  const w = state.watch;

  if (packet.kind === 'watch-file-check') {
    const fileKey = packet.fileKey || '';
    const size = Number(packet.size) || 0;
    if (!fileKey || size <= 0) return;

    const found = await findLocalWatchFile(fileKey, packet.name, size);
    if (found && found.blob) {
      if (isPeerSlotAlive(slot)) {
        safeSendJson(slot.dc, {
          kind: 'watch-file-have',
          fileKey,
          size: found.blob.size,
          fromId: state.selfId,
        });
      }
      if (onFileReadyHandler && (w.mode === 'idle' || (w.mode === 'receiving' && (!w.localFile || w.fileKey !== fileKey)))) {
        onFileReadyHandler(found.blob, {
          fileKey,
          name: packet.name || w.title || 'Shared Video',
          size: found.blob.size,
          mime: packet.mime || found.blob.type || 'video/mp4',
          slot,
          fromCache: true,
        });
      }
      return;
    }

    // Avoid requesting a duplicate transfer while this exact file is already downloading
    if (w.incomingTransfer && w.incomingTransfer.fileKey === fileKey && w.incomingTransfer.peerId === slot.id) {
      return;
    }
    if (isPeerSlotAlive(slot)) {
      safeSendJson(slot.dc, {
        kind: 'watch-file-need',
        fileKey,
        fromId: state.selfId,
      });
    }
    return;
  }

  if (packet.kind === 'watch-file-have') {
    const fileKey = packet.fileKey || '';
    if (!fileKey) return;
    const prev = w.activeSends.get(slot.id);
    if (prev && prev.fileKey === fileKey) {
      prev.cancelled = true;
      w.activeSends.delete(slot.id);
    }
    w.peerFileStatus.set(slot.id, { fileKey, state: 'have', pct: 100, speedBps: 0 });
    renderWatchFileSyncUi();
    return;
  }

  if (packet.kind === 'watch-file-need') {
    const fileKey = packet.fileKey || '';
    if (!fileKey) return;
    const file = (w.localFile && w.fileKey === fileKey) ? w.localFile : w.cachedFiles.get(fileKey);
    if (!file) return;
    sendWatchFileToPeer(slot, file, fileKey);
    return;
  }

  if (packet.kind === 'watch-file-start') {
    await handleIncomingWatchFileStart(slot, packet);
    return;
  }

  if (packet.kind === 'watch-file-end') {
    await handleIncomingWatchFileEnd(slot, packet);
    return;
  }

  if (packet.kind === 'watch-file-cancel') {
    await handleIncomingWatchFileCancel(slot, packet);
  }
}

export function saveCurrentWatchCopy() {
  const w = state.watch;
  const blob = w.localFile || (w.fileKey ? w.cachedFiles.get(w.fileKey) : null);
  if (!blob) {
    showToast('No video copy available to save');
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = w.title || blob.name || 'video.mp4';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  showToast(`Saving ${a.download}...`);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export async function removeCurrentWatchCopy() {
  const w = state.watch;
  if (!w.fileKey) return;
  const uid = watchFileUid(w.fileKey);
  await deleteStoredFileData(uid);
  w.cachedFiles.delete(w.fileKey);
  renderWatchFileSyncUi();
  showToast('Removed cached video copy from browser storage');
}

export function renderWatchFileSyncUi() {
  const bar = el['watch-file-sync-bar'];
  const label = el['watch-file-sync-label'];
  const track = el['watch-file-sync-track'];
  const fill = el['watch-file-sync-fill'];
  const saveBtn = el['btn-watch-save-copy'];
  const removeBtn = el['btn-watch-remove-copy'];
  const waitProgress = el['watch-wait-progress'];
  const waitFill = el['watch-wait-progress-fill'];

  if (!bar || !label) return;

  const w = state.watch;
  if (w.mode === 'idle' || w.mode === 'live-screen') {
    bar.hidden = true;
    bar.classList.remove('is-ready', 'is-error');
    if (waitProgress) waitProgress.hidden = true;
    return;
  }

  const inc = w.incomingTransfer;
  const hasCached = Boolean(w.fileKey && w.cachedFiles.has(w.fileKey));
  const showSaveRemove = Boolean(hasCached && w.autoLoadedFromHost);

  // Receiving side actively downloading the video file
  if (inc) {
    const speedTxt = inc.speedBps ? ` · ${formatSpeed(inc.speedBps)}` : '';
    const sizeTxt = inc.size > 0 ? ` (${formatBytes(inc.transferred)} / ${formatBytes(inc.size)})` : '';
    bar.hidden = false;
    bar.classList.remove('is-ready', 'is-error');
    label.textContent = `Downloading video from ${inc.peerName}: ${inc.pct}%${sizeTxt}${speedTxt}`;
    if (track) track.hidden = false;
    if (fill) fill.style.width = `${inc.pct}%`;
    if (saveBtn) saveBtn.hidden = true;
    if (removeBtn) removeBtn.hidden = true;
    if (waitProgress) waitProgress.hidden = false;
    if (waitFill) waitFill.style.width = `${inc.pct}%`;
    if (el['watch-wait-overlay'] && !el['watch-wait-overlay'].hidden) {
      if (el['watch-wait-spinner']) el['watch-wait-spinner'].hidden = false;
      if (el['watch-wait-title']) el['watch-wait-title'].textContent = `Syncing "${inc.name || w.title || 'video'}" to this device...`;
      if (el['watch-wait-text']) {
        el['watch-wait-text'].textContent = `${inc.pct}% received from ${inc.peerName}${speedTxt} — playback starts automatically once ready.`;
      }
    }
    return;
  }

  if (waitProgress) waitProgress.hidden = true;

  // Receiver already auto-loaded the full local video from host
  if (w.autoLoadedFromHost && w.localFile) {
    bar.hidden = false;
    bar.classList.add('is-ready');
    bar.classList.remove('is-error');
    label.textContent = 'Video copy ready on both devices · Full quality synced';
    if (track) track.hidden = true;
    if (saveBtn) saveBtn.hidden = false;
    if (removeBtn) removeBtn.hidden = !showSaveRemove;
    return;
  }

  // Host checking / sending / confirming video copy on connected peers
  const statuses = [];
  state.peers.forEach((slot) => {
    if (!isPeerSlotAlive(slot)) return;
    const st = w.peerFileStatus.get(slot.id);
    if (st && st.fileKey === w.fileKey) {
      statuses.push({ slot, st });
    }
  });

  if (statuses.length === 0) {
    bar.hidden = true;
    bar.classList.remove('is-ready', 'is-error');
    return;
  }

  const sending = statuses.find((x) => x.st.state === 'sending');
  const failed = statuses.find((x) => x.st.state === 'failed');
  const checking = statuses.find((x) => x.st.state === 'checking');
  const allHave = statuses.every((x) => x.st.state === 'have');

  bar.hidden = false;
  bar.classList.toggle('is-ready', allHave);
  bar.classList.toggle('is-error', Boolean(failed && !sending));
  if (saveBtn) saveBtn.hidden = true;
  if (removeBtn) removeBtn.hidden = true;

  if (sending) {
    const speedTxt = sending.st.speedBps ? ` · ${formatSpeed(sending.st.speedBps)}` : '';
    label.textContent = `Sending video to ${sending.slot.name}: ${sending.st.pct}%${speedTxt}`;
    if (track) track.hidden = false;
    if (fill) fill.style.width = `${sending.st.pct}%`;
  } else if (failed) {
    label.textContent = `Could not send video copy to ${failed.slot.name} — tap Sync Now to retry`;
    if (track) track.hidden = true;
  } else if (checking) {
    label.textContent = `Checking video copy on ${checking.slot.name}...`;
    if (track) track.hidden = true;
  } else if (allHave) {
    label.textContent = statuses.length === 1
      ? 'Video file ready on both devices'
      : `Video file ready on all ${statuses.length + 1} devices`;
    if (track) track.hidden = true;
  } else {
    bar.hidden = true;
  }
}
