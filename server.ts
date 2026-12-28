import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface SignalMessage {
  id: number;
  fromId: string;
  fromName: string;
  toId: string;
  payload: unknown;
  ts: number;
}

interface RoomPeer {
  peerId: string;
  name: string;
  toneIndex: number;
  lastSeen: number;
  queue: SignalMessage[];
}

interface RoomState {
  roomId: string;
  peers: Map<string, RoomPeer>;
  nextMsgSeq: number;
}

const rooms = new Map<string, RoomState & { pending: Map<string, SignalMessage[]> }>();
const PEER_TTL_MS = 60_000;
const PENDING_MSG_TTL_MS = 45_000;
const MAX_ROOMS = 500;
const MAX_QUEUE_PER_PEER = 120;

interface PairPinEntry {
  pin: string;
  roomId: string;
  hostPeerId: string;
  createdAt: number;
  expiresAt: number;
}

const activePins = new Map<string, PairPinEntry>();
const PIN_TTL_MS = 10 * 60 * 1000;

function pruneExpiredPins(now: number): void {
  for (const [pin, entry] of activePins.entries()) {
    if (now >= entry.expiresAt) {
      activePins.delete(pin);
    }
  }
}

function allocateUniqueFourDigitPin(now: number): string {
  pruneExpiredPins(now);
  for (let i = 0; i < 64; i++) {
    const candidate = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (!activePins.has(candidate)) return candidate;
  }
  // Fallback sweep if densely populated
  for (let n = 0; n < 10000; n++) {
    const candidate = String(n).padStart(4, '0');
    if (!activePins.has(candidate)) return candidate;
  }
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function getOrCreateRoom(roomId: string): RoomState & { pending: Map<string, SignalMessage[]> } {
  let room = rooms.get(roomId);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) {
      const oldestKey = rooms.keys().next().value;
      if (oldestKey) rooms.delete(oldestKey);
    }
    room = {
      roomId,
      peers: new Map(),
      pending: new Map(),
      nextMsgSeq: 1,
    };
    rooms.set(roomId, room);
  }
  return room;
}

function pruneStalePeers(room: RoomState & { pending: Map<string, SignalMessage[]> }, now: number): void {
  for (const [peerId, peer] of room.peers.entries()) {
    if (now - peer.lastSeen > PEER_TTL_MS) {
      room.peers.delete(peerId);
    }
  }
  for (const [toId, queue] of room.pending.entries()) {
    const fresh = queue.filter((m) => now - m.ts <= PENDING_MSG_TTL_MS);
    if (fresh.length === 0) room.pending.delete(toId);
    else if (fresh.length !== queue.length) room.pending.set(toId, fresh);
  }
  if (room.peers.size === 0 && room.pending.size === 0) {
    rooms.delete(room.roomId);
  }
}

function listRoomPeers(room: RoomState) {
  return Array.from(room.peers.values()).map((p) => ({
    peerId: p.peerId,
    name: p.name,
    toneIndex: p.toneIndex,
  }));
}

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '512kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, rooms: rooms.size, pins: activePins.size });
  });

  // First-time 4-digit numeric pairing PIN registry (collision-free, 10-minute TTL)
  app.post('/api/pair-pin/create', (req, res) => {
    const body = req.body || {};
    const peerId = typeof body.peerId === 'string' ? body.peerId.trim().slice(0, 64) : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 32) : 'Device';
    const toneIndex = Number.isFinite(body.toneIndex) ? Number(body.toneIndex) : 0;
    const requestedPin = typeof body.pin === 'string' ? body.pin.replace(/\D/g, '').slice(0, 4) : '';

    if (!peerId) {
      res.status(400).json({ error: 'peerId is required' });
      return;
    }

    const now = Date.now();
    pruneExpiredPins(now);

    // Release any previous PIN held by this same host peer
    for (const [oldPin, entry] of activePins.entries()) {
      if (entry.hostPeerId === peerId && oldPin !== requestedPin) {
        activePins.delete(oldPin);
      }
    }

    let pin: string;
    if (requestedPin.length === 4 && (!activePins.has(requestedPin) || activePins.get(requestedPin)?.hostPeerId === peerId)) {
      pin = requestedPin;
    } else {
      pin = allocateUniqueFourDigitPin(now);
    }

    const roomId = `pin-${pin}`;
    const expiresAt = now + PIN_TTL_MS;
    activePins.set(pin, { pin, roomId, hostPeerId: peerId, createdAt: now, expiresAt });

    const room = getOrCreateRoom(roomId);
    pruneStalePeers(room, now);
    rooms.set(roomId, room);
    const pendingForPeer = room.pending.get(peerId) || [];
    if (pendingForPeer.length > 0) room.pending.delete(peerId);

    room.peers.set(peerId, {
      peerId,
      name: name || 'Device',
      toneIndex,
      lastSeen: now,
      queue: pendingForPeer.slice(-MAX_QUEUE_PER_PEER),
    });

    res.json({
      ok: true,
      pin,
      roomId,
      expiresAt,
      peers: listRoomPeers(room),
    });
  });

  app.post('/api/pair-pin/join', (req, res) => {
    const body = req.body || {};
    const pin = typeof body.pin === 'string' ? body.pin.replace(/\D/g, '').slice(0, 4) : '';
    const peerId = typeof body.peerId === 'string' ? body.peerId.trim().slice(0, 64) : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 32) : 'Device';
    const toneIndex = Number.isFinite(body.toneIndex) ? Number(body.toneIndex) : 0;

    if (pin.length !== 4 || !peerId) {
      res.status(400).json({ error: 'Valid 4-digit pin and peerId are required' });
      return;
    }

    const now = Date.now();
    pruneExpiredPins(now);
    const entry = activePins.get(pin);
    if (!entry) {
      res.status(404).json({ error: `Code ${pin} not found or expired` });
      return;
    }

    const room = getOrCreateRoom(entry.roomId);
    pruneStalePeers(room, now);
    rooms.set(entry.roomId, room);

    const pendingForPeer = room.pending.get(peerId) || [];
    if (pendingForPeer.length > 0) room.pending.delete(peerId);

    room.peers.set(peerId, {
      peerId,
      name: name || 'Device',
      toneIndex,
      lastSeen: now,
      queue: pendingForPeer.slice(-MAX_QUEUE_PER_PEER),
    });

    res.json({
      ok: true,
      pin,
      roomId: entry.roomId,
      hostPeerId: entry.hostPeerId,
      expiresAt: entry.expiresAt,
      peers: listRoomPeers(room),
    });
  });

  app.post('/api/pair-pin/leave', (req, res) => {
    const body = req.body || {};
    const pin = typeof body.pin === 'string' ? body.pin.replace(/\D/g, '').slice(0, 4) : '';
    const peerId = typeof body.peerId === 'string' ? body.peerId.trim().slice(0, 64) : '';

    if (pin.length === 4) {
      const entry = activePins.get(pin);
      if (entry && (!peerId || entry.hostPeerId === peerId)) {
        activePins.delete(pin);
      }
      const roomId = `pin-${pin}`;
      const room = rooms.get(roomId);
      if (room && peerId) {
        room.peers.delete(peerId);
        room.pending.delete(peerId);
        if (room.peers.size === 0 && room.pending.size === 0) {
          rooms.delete(roomId);
        }
      }
    }
    res.json({ ok: true });
  });

  // Equal-peer room rendezvous & WebRTC signaling
  app.post('/api/signal/join', (req, res) => {
    const body = req.body || {};
    const roomId = typeof body.roomId === 'string' ? body.roomId.trim().slice(0, 64) : '';
    const peerId = typeof body.peerId === 'string' ? body.peerId.trim().slice(0, 64) : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 32) : 'Device';
    const toneIndex = Number.isFinite(body.toneIndex) ? Number(body.toneIndex) : 0;

    if (!roomId || !peerId) {
      res.status(400).json({ error: 'roomId and peerId are required' });
      return;
    }

    const now = Date.now();
    const room = getOrCreateRoom(roomId);
    pruneStalePeers(room, now);

    // Re-ensure room exists after prune check
    rooms.set(roomId, room);
    const pendingForPeer = room.pending.get(peerId) || [];
    if (pendingForPeer.length > 0) room.pending.delete(peerId);

    const existing = room.peers.get(peerId);
    if (existing) {
      existing.name = name || existing.name;
      existing.toneIndex = toneIndex;
      existing.lastSeen = now;
      if (pendingForPeer.length > 0) {
        existing.queue.push(...pendingForPeer);
        if (existing.queue.length > MAX_QUEUE_PER_PEER) {
          existing.queue.splice(0, existing.queue.length - MAX_QUEUE_PER_PEER);
        }
      }
    } else {
      room.peers.set(peerId, {
        peerId,
        name: name || 'Device',
        toneIndex,
        lastSeen: now,
        queue: pendingForPeer.slice(-MAX_QUEUE_PER_PEER),
      });
    }

    res.json({
      ok: true,
      roomId,
      peers: listRoomPeers(room),
    });
  });

  app.post('/api/signal/send', (req, res) => {
    const body = req.body || {};
    const roomId = typeof body.roomId === 'string' ? body.roomId.trim().slice(0, 64) : '';
    const fromId = typeof body.fromId === 'string' ? body.fromId.trim().slice(0, 64) : '';
    const fromName = typeof body.fromName === 'string' ? body.fromName.trim().slice(0, 32) : 'Device';
    const toId = typeof body.toId === 'string' ? body.toId.trim().slice(0, 64) : '';
    const payload = body.payload;

    if (!roomId || !fromId || !toId || payload === undefined) {
      res.status(400).json({ error: 'roomId, fromId, toId, and payload are required' });
      return;
    }

    const now = Date.now();
    const room = getOrCreateRoom(roomId);
    pruneStalePeers(room, now);
    rooms.set(roomId, room);

    const sender = room.peers.get(fromId);
    if (sender) {
      sender.lastSeen = now;
    }

    const msg: SignalMessage = {
      id: room.nextMsgSeq++,
      fromId,
      fromName,
      toId,
      payload,
      ts: now,
    };

    const target = room.peers.get(toId);
    if (!target) {
      // Buffer briefly so a peer that hasn't re-polled yet after a server restart still receives it
      const queue = room.pending.get(toId) || [];
      queue.push(msg);
      if (queue.length > MAX_QUEUE_PER_PEER) {
        queue.splice(0, queue.length - MAX_QUEUE_PER_PEER);
      }
      room.pending.set(toId, queue);
      res.json({ ok: true, delivered: false, queued: true });
      return;
    }

    target.queue.push(msg);
    if (target.queue.length > MAX_QUEUE_PER_PEER) {
      target.queue.splice(0, target.queue.length - MAX_QUEUE_PER_PEER);
    }

    res.json({ ok: true, delivered: true, queued: false });
  });

  app.get('/api/signal/poll', (req, res) => {
    const roomId = typeof req.query.roomId === 'string' ? req.query.roomId.trim().slice(0, 64) : '';
    const peerId = typeof req.query.peerId === 'string' ? req.query.peerId.trim().slice(0, 64) : '';
    const name = typeof req.query.name === 'string' ? req.query.name.trim().slice(0, 32) : '';

    if (!roomId || !peerId) {
      res.status(400).json({ error: 'roomId and peerId are required' });
      return;
    }

    const now = Date.now();
    const room = getOrCreateRoom(roomId);
    pruneStalePeers(room, now);
    rooms.set(roomId, room);

    const pendingForPeer = room.pending.get(peerId) || [];
    if (pendingForPeer.length > 0) room.pending.delete(peerId);

    let peer = room.peers.get(peerId);
    if (!peer) {
      peer = {
        peerId,
        name: name || 'Device',
        toneIndex: 0,
        lastSeen: now,
        queue: pendingForPeer.slice(-MAX_QUEUE_PER_PEER),
      };
      room.peers.set(peerId, peer);
    } else {
      if (name) peer.name = name;
      peer.lastSeen = now;
      if (pendingForPeer.length > 0) {
        peer.queue.push(...pendingForPeer);
        if (peer.queue.length > MAX_QUEUE_PER_PEER) {
          peer.queue.splice(0, peer.queue.length - MAX_QUEUE_PER_PEER);
        }
      }
    }

    const messages = peer.queue.splice(0, peer.queue.length).filter((m) => now - m.ts <= PENDING_MSG_TTL_MS);
    res.json({
      ok: true,
      roomId,
      peers: listRoomPeers(room),
      messages,
    });
  });

  app.post('/api/signal/leave', (req, res) => {
    const body = req.body || {};
    const roomId = typeof body.roomId === 'string' ? body.roomId.trim().slice(0, 64) : '';
    const peerId = typeof body.peerId === 'string' ? body.peerId.trim().slice(0, 64) : '';

    if (roomId && peerId) {
      const room = rooms.get(roomId);
      if (room) {
        room.peers.delete(peerId);
        room.pending.delete(peerId);
        if (room.peers.size === 0 && room.pending.size === 0) {
          rooms.delete(roomId);
        }
      }
    }
    res.json({ ok: true });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`LanBridge server running on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
