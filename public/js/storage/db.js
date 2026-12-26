import { IDB_NAME, IDB_VERSION, STORAGE_KEYS } from '../core/config.js';
import { state } from '../core/state.js';
import { isSafeAvatarUrl } from '../utils/format.js';

let dbPromise = null;

let opfsWritableSupported = null; // null = unknown, true/false after probe

export function resetDatabaseHandle() {
  dbPromise = null;
}

export function openDatabase() {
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

export async function runIdbOp(fn) {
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

export function opfsFileNameForKey(key) {
  return `lb-${encodeURIComponent(String(key)).replace(/%/g, '_')}.bin`;
}

export async function getOpfsDir() {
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

export async function opfsCreateWriter(key) {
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

export async function opfsReadFileDetailed(fileName) {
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

export async function opfsDeleteFile(fileName) {
  if (!fileName) return;
  try {
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') return;
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lanbridge-files', { create: false });
    await dir.removeEntry(fileName);
  } catch (_err) {}
}

export async function idbPut(storeName, value) {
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

export async function idbPutDetailed(storeName, value) {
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

export async function idbPutBatch(storeName, items) {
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

export async function idbReadTransferBlobDetailed(transferKey, mime) {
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

export async function idbReadTransferBlob(transferKey, mime) {
  const res = await idbReadTransferBlobDetailed(transferKey, mime);
  return res.blob;
}

export async function idbGetDetailed(storeName, key) {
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

export async function idbGet(storeName, key) {
  const res = await idbGetDetailed(storeName, key);
  return res.value;
}

export async function idbGetAll(storeName) {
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

export async function idbGetAllByIndex(storeName, indexName, key) {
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

export async function idbDelete(storeName, key) {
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

export async function idbDeleteByIndex(storeName, indexName, key) {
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

export async function persistRoomState() {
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

export async function persistMessageRecord(msg) {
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

export async function persistFileBlob(uid, blob, meta) {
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

export async function persistChunkedFileManifest(uid, transferKey, meta) {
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

export async function persistOpfsFileManifest(uid, fileName, meta) {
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

export async function deleteStoredFileData(uid) {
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

export async function clearRoomStorage(roomId) {
  if (!roomId) return;
  const msgs = await idbGetAllByIndex('messages', 'by_room', roomId);
  for (let i = 0; i < msgs.length; i++) {
    const uid = msgs[i].uid;
    await deleteStoredFileData(uid);
    await idbDelete('messages', uid);
  }
}
