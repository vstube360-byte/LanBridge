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

const rooms = new Map<string, RoomState>();
const PEER_TTL_MS = 25_000;

function getOrCreateRoom(roomId: string): RoomState {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      roomId,
      peers: new Map(),
      nextMsgSeq: 1,
    };
    rooms.set(roomId, room);
  }
  return room;
}

function pruneStalePeers(room: RoomState, now: number): void {
  for (const [peerId, peer] of room.peers.entries()) {
    if (now - peer.lastSeen > PEER_TTL_MS) {
      room.peers.delete(peerId);
    }
  }
  if (room.peers.size === 0) {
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
    res.json({ ok: true, rooms: rooms.size });
  });

  app.get('/api/signal/rooms', (_req, res) => {
    const now = Date.now();
    const list: Array<{ roomId: string; peerCount: number; peerNames: string[] }> = [];
    for (const room of Array.from(rooms.values())) {
      pruneStalePeers(room, now);
      if (room.peers.size > 0) {
        list.push({
          roomId: room.roomId,
          peerCount: room.peers.size,
          peerNames: Array.from(room.peers.values()).map((p) => p.name || 'Device').slice(0, 5),
        });
      }
    }
    res.json({ ok: true, rooms: list });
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
    const existing = room.peers.get(peerId);
    if (existing) {
      existing.name = name || existing.name;
      existing.toneIndex = toneIndex;
      existing.lastSeen = now;
    } else {
      room.peers.set(peerId, {
        peerId,
        name: name || 'Device',
        toneIndex,
        lastSeen: now,
        queue: [],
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

    const room = rooms.get(roomId);
    if (!room) {
      res.status(404).json({ error: 'Room not active' });
      return;
    }

    const target = room.peers.get(toId);
    if (!target) {
      res.json({ ok: false, delivered: false });
      return;
    }

    const sender = room.peers.get(fromId);
    if (sender) {
      sender.lastSeen = Date.now();
    }

    target.queue.push({
      id: room.nextMsgSeq++,
      fromId,
      fromName,
      toId,
      payload,
      ts: Date.now(),
    });

    // Cap per-peer queue to avoid unbounded growth
    if (target.queue.length > 250) {
      target.queue.splice(0, target.queue.length - 250);
    }

    res.json({ ok: true, delivered: true });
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
    let peer = room.peers.get(peerId);
    if (!peer) {
      peer = {
        peerId,
        name: name || 'Device',
        toneIndex: 0,
        lastSeen: now,
        queue: [],
      };
      room.peers.set(peerId, peer);
    } else {
      if (name) peer.name = name;
      peer.lastSeen = now;
    }

    pruneStalePeers(room, now);

    const messages = peer.queue.splice(0, peer.queue.length);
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
        if (room.peers.size === 0) {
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
