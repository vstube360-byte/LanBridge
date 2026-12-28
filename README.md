# LanBridge — Offline-First Local Wi-Fi WebRTC Chat & File Transfer

LanBridge is an offline-first Progressive Web App (PWA) for iPhones, iPads, and computers on the same local Wi-Fi network to exchange text messages and files directly over WebRTC without relying on cloud relays or internet access after initial load. On the first visit, the Service Worker (`public/sw.js`) pre-caches the app shell, icons, modular scripts/styles, and local libraries (`pako`, `qrcode-generator`, and `jsQR`) so the interface launches even offline.

## Project Structure

```text
├── index.html                  # App shell, views, modals, CSS & module script entry
├── server.ts                   # Optional Express signaling mailbox (/api/signal/*) + Vite/static host
└── public/
    ├── sw.js                   # Offline-first Service Worker (pre-caches all CSS/JS modules & vendor libs)
    ├── manifest.json           # PWA manifest
    ├── vendor/                 # Local offline libraries (pako, qrcode.js, jsQR.js)
    ├── css/
    │   ├── base.css            # Design tokens, themes, reset, animations, buttons, inputs, avatars
    │   ├── layout.css          # App shell, sidebar, topbar, chat feed, composer, members panel
    │   ├── views.css           # Devices, Transfers, Search, Settings, theme picker views
    │   ├── overlays.css        # Modals, popovers, context menu, miniplayer, toast, responsive rules
    │   └── shell.css           # Dedicated file-transfer shell, minimal chat modal, live health indicator
    └── js/
        ├── main.js             # Entry point (init)
        ├── events.js           # All DOM event listeners and keyboard shortcuts
        ├── core/
        │   ├── config.js       # Constants, storage keys, limits, precache URLs
        │   ├── state.js        # Shared runtime state object
        │   ├── dom.js          # Cached DOM element references (el, IDS, cacheDom)
        │   ├── theme.js        # Dark/light/system theme & dynamic accent engine
        │   └── router.js       # History API URL router & layout navigation helpers
        ├── storage/
        │   └── db.js           # OPFS + IndexedDB storage helpers
        ├── utils/
        │   ├── format.js       # Identity, prefs, formatting, avatars & safe inline markdown
        │   └── pwa.js          # Clipboard, previews, PWA install & Service Worker registration
        ├── network/
        │   ├── qr.js           # SDP minification/compression, QR render/scan & data-channel buffers
        │   ├── signaling.js    # /api/signal/* mailbox, BroadcastChannel, reconnect & health probes
        │   ├── shortcode.js    # 4-character pairing code lookup via /api/signal/* or BroadcastChannel
        │   ├── mesh.js         # Equal-peer RTCPeerConnection & RTCDataChannel lifecycle
        │   └── room.js         # Room creation, boot restore, leave/delete
        ├── features/
        │   ├── devices.js      # Direct WebRTC QR Offer/Answer pairing & Devices view
        │   ├── watch.js        # Watch Together live video/screen share, playback sync & progress
        │   ├── chat.js         # Chat feed, messaging & minimal text-only chat modal
        │   ├── transfers.js    # Chunked file transfers, live speed & Transfers view
        │   ├── search.js       # Global search modal & /search view
        │   └── keepalive.js    # Wake Lock, heartbeat loop, silent audio & PiP miniplayer
        └── ui/
            ├── notifications.js # Toast banner & notification panel
            ├── settings.js     # Status bar & Settings view sync
            ├── sidebar.js      # Sidebar & Members rendering
            └── popovers.js     # Profile, emoji, notification & context menu popovers
```

## How the Connection Between Two Devices Works

When two devices pair in LanBridge, the initiating device creates an equal-peer `RTCPeerConnection` with an empty ICE server list (`iceServers: []`, so traffic stays strictly on the local network with no STUN/TURN relays) and opens an ordered `RTCDataChannel` named `local-sync`, briefly requesting camera permission so browsers like iOS Safari expose real LAN IPv4 host candidates instead of masked `.local` mDNS names. After waiting up to 4 seconds for ICE gathering to finish, LanBridge minifies the session description (`minifySDP`), compresses it with `pako` zlib (level 9) and Base64 into an `LB1:Z:` payload (falling back to uncompressed `LB1:R:` if `pako` is unavailable), and renders it as a QR code. The second device scans, uploads, or pastes that Offer QR, creates its own local `RTCPeerConnection`, gathers its LAN candidates into a matching Answer QR, and hands it back to the first device so both peers complete the DTLS/ICE handshake and exchange encrypted traffic directly over local Wi-Fi in an equal-peer mesh with no host. Once the `local-sync` data channel opens, both peers exchange `peer-hello` profiles, current `peer-list` topology, and a `history-digest` of recent non-file message UIDs (up to 200; syncing up to 80 missing text/JSON items via `history-patch`), while the peer with the lexicographically smaller `peerId` generates a random 18-byte hex `pairKey` (36 characters) and shares it via `pair-key` so both devices save the pairing locally for future reconnection. While connected, each peer sends a JSON `ping`/`pong` heartbeat every 4 seconds to measure round-trip latency and drive the live connection health indicator; if a network blip drops packets or moves transport state to `disconnected` or `failed`, LanBridge uses glare-free ICE restarts (the smaller `peerId` creates an `{ iceRestart: true }` offer sent both in-band over the data channel and over signaling) along with 15-second (`disconnected`) and 8-second (`failed`) grace windows before tearing down the socket (and heartbeat teardown triggers only after 5 missed pings and 22 seconds of inactivity). If a connection does close unexpectedly (without a manual disconnect), the device silently schedules exponential-backoff reconnection attempts (`1.5s`, `3s`, `6s`, `10s`, `15s`, up to 12 tries) and routes signaling messages (`reconnect-request`, offers, answers, and ICE candidates) through three fallback paths: any still-connected third peer acting as a `mesh-signal` relay for offline mesh recovery, `BroadcastChannel('lanbridge-pair-signal')` for same-device tabs, and the optional lightweight in-memory Express mailbox (`/api/signal/*`) when reachable. To transfer files without exhausting memory, outgoing files are sliced into 16 KB binary chunks prefixed with a 4-byte big-endian transfer sequence number, gated by `128 KB` high-water / `32 KB` low-water `bufferedAmount` backpressure, and written on the receiver in 1 MB coalesced blocks to Origin Private File System (OPFS) or IndexedDB, while Screen Wake Lock, an optional silent looping keep-alive audio track, and a manual-only Picture-in-Picture miniplayer help prevent mobile browsers from suspending active transfers.

## Connection & Reconnection Architecture

### 1. Initial Serverless Pairing (`LB1:` QR Codes)
- **No STUN/TURN or cloud relay**: Connections use `new RTCPeerConnection({ iceServers: [] })`, keeping media and data channels on the local Wi-Fi subnet.
- **Offer / Answer exchange**:
  1. Device A taps **Show My QR**, creating an ordered `local-sync` data channel, gathering local ICE candidates (`ICE_GATHER_TIMEOUT_MS = 4000`), and displaying an `LB1:Z:` (zlib-deflated) or `LB1:R:` (raw) Offer QR.
  2. Device B taps **Scan QR** (or imports/pastes the payload), applies the Offer, gathers its own ICE candidates, and shows an Answer QR.
  3. Device A scans Device B's Answer QR to complete the WebRTC handshake.
- **Why two QR scans are needed initially**: Every fresh `RTCPeerConnection` generates single-use cryptographic DTLS certificate fingerprints (`a=fingerprint`), randomized ICE credentials (`a=ice-ufrag` / `a=ice-pwd`), and ephemeral UDP ports (`a=candidate`). Because those values cannot be reused across brand-new sessions, initial serverless pairing requires exchanging both an Offer and an Answer.

### 1b. Quick 4-Character Pairing Code (`shortcode.js`)
A full WebRTC Offer/Answer SDP (~150–400 bytes even after minification and zlib compression) cannot mathematically fit inside 4 characters (~20 bits) without a lookup channel. Instead, when the LanBridge server (`server.ts`) is reachable — or across tabs on the same device via `BroadcastChannel` — one device can generate a temporary 4-character code from an unambiguous 32-character alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, `1,048,576` combinations, 5-minute TTL). The second device types that single code and taps **Connect**; both devices join mailbox `code-<CODE>`, automatically exchange their full WebRTC Offer, Answer, and ICE candidates (glare-free using `selfId` comparison), establish the direct local Wi-Fi `RTCDataChannel`, exchange their permanent `pairKey`, and immediately leave the temporary code mailbox. For completely offline first-time pairing with no server, use the QR codes above.

### 2. Post-Connect Identity & `pairKey` Exchange
As soon as `dc.onopen` fires:
- Both peers exchange `peer-hello` (ID, display name, username, status, avatar, tone index) and `peer-list` (to discover other peers in the mesh).
- Both peers exchange `history-digest` / `history-patch` for up to 200 recent non-file message UIDs (backfilling up to 80 missing text/JSON messages).
- The peer with the smaller `peerId` (`selfId.localeCompare(peerId) < 0`) generates a 36-character hex `pairKey` (18 random bytes) and sends `{ kind: 'pair-key', pairKey }`, which both devices persist in local room storage for one-tap and automatic reconnection.

### 3. Three Reconnection Signaling Paths
When reconnecting a previously paired device (via one-tap **Reconnect** or silent auto-reconnect), signaling (`reconnect-request`, SDP offers/answers, ICE candidates) tries:
1. **3rd-Peer Mesh Relay (100% offline)**: If another peer in the mesh is still connected, `sendSignalToPeer()` relays `kind: 'mesh-signal'` packets through its open `RTCDataChannel`.
2. **Same-Device `BroadcastChannel` (100% offline)**: Uses `BroadcastChannel('lanbridge-pair-signal')` to reconnect separate tabs/windows on the same device without any server.
3. **Optional Express Signaling Mailbox (`server.ts`)**: When the app server is reachable, paired devices use a keyed room ID (`pair-<pairKey>`) on:
   - `POST /api/signal/join` — registers presence and returns active room peers + drains queued messages.
   - `POST /api/signal/send` — delivers directly to an active peer queue, or buffers in `pending` for **45 seconds** if the target has not re-polled yet (surviving brief server restarts).
   - `GET /api/signal/poll` — retrieves peer list and queued signals (`1.2s` fast poll while reconnecting, `5s` idle poll).
   - `POST /api/signal/leave` — removes the peer and pending mailbox entry.
   - Server limits: in-memory only, `PEER_TTL_MS = 60_000`, `PENDING_MSG_TTL_MS = 45_000`, `MAX_ROOMS = 500`, `MAX_QUEUE_PER_PEER = 120`.

### 4. Glare-Free Negotiation & Recovery
- **Tie-breaker**: Only the peer with `selfId.localeCompare(peerId) < 0` initiates new offers and `{ iceRestart: true }` offers, preventing offer collisions (glare). The larger `peerId` sends a `reconnect-request` instead.
- **Heartbeat & Health Indicator**: Every `4s`, each connected peer receives `{ kind: 'ping', ts }` and replies `{ kind: 'pong', ts }`. Real RTT (`rttMs`) drives the live health indicator.
- **Escalation & Grace Windows**:
  - `missedPings === 2`: triggers an automatic `triggerIceRestart(slot)` (rate-limited to once every `4s`).
  - `iceConnectionState` / `connectionState === 'disconnected'`: probes immediately, triggers ICE restart, and waits `15s` before closing.
  - `iceConnectionState` / `connectionState === 'failed'`: tries one ICE restart and waits `8s` before closing.
  - Heartbeat teardown: closes only when `missedPings >= 5 && idleMs > 22000` (or after 3 consecutive failed sends).
  - Unexpected disconnect: schedules silent `scheduleAutoReconnect()` with backoff `[1500, 3000, 6000, 10000, 15000]` ms (up to 12 attempts). Manual disconnects add the peer to `manualDisconnects` so auto-reconnect stays paused.

## Data Channel Messaging & File Transfer

- **Channel**: Ordered `RTCDataChannel` named `local-sync` (`binaryType = 'arraybuffer'`).
- **Chunking**: Outgoing files are split into `16 KB` (`16384` byte) slices, each prefixed with a `4-byte` big-endian unsigned integer sequence number matching the `file-start` metadata packet.
- **Flow control**: Sends pause when `bufferedAmount >= 128 KB` (`131072` bytes) and resume at `<= 32 KB` (`32768` bytes) using `bufferedamountlow` with a `40ms` fallback poll.
- **Receiver storage**: Incoming binary chunks are coalesced into `1 MB` blocks (`STORAGE_BLOCK_BYTES`) and streamed to OPFS or IndexedDB so large transfers stay responsive.
- **Sender cache**: The live `File` object is kept in `state.liveFileBlobs` for immediate re-download; files `<= 50 MB` are also cached via `persistFileBlob`.

## Mobile Backgrounding & Keep-Alive

Mobile browsers (especially iOS Safari) suspend background web apps and pause JavaScript timers and UDP sockets shortly after app switching or screen lock. LanBridge combines:
- **Screen Wake Lock**: Automatically requests `navigator.wakeLock.request('screen')` when a peer connects (and re-acquires when returning to the foreground) so the screen stays awake during active sessions.
- **Optional Silent Keep-Alive Audio**: When enabled in preferences, loops a generated silent WAV track while peers are connected to help keep the browser tab alive in the background.
- **Manual Miniplayer / PiP**: Picture-in-Picture miniplayer opens only when manually triggered by the user button (never pops up automatically).

## Running & Local HTTPS Testing

iOS Safari requires HTTPS for `getUserMedia` (QR camera scanning) and Service Worker registration.

### Development / Full-Stack Server
```bash
npm install
npm run dev     # starts Express (/api/signal/*) + Vite middleware on port 3000
npm run build   # builds production bundle to dist/
npm run start   # runs server.ts
```

### Offline Local Wi-Fi HTTPS Test (with `mkcert`)
```bash
brew install mkcert
mkcert -install
mkcert 192.168.1.50 localhost  # replace with your computer's local Wi-Fi IP
npm run build
npx http-server dist -S -C 192.168.1.50+1.pem -K 192.168.1.50+1-key.pem -p 8443
```

1. AirDrop `$(mkcert -CAROOT)/rootCA.pem` to each iOS device, install the profile, and enable it under **Settings → General → About → Certificate Trust Settings**.
2. Open the HTTPS URL once on all devices so the Service Worker caches all offline assets, and optionally tap **Share → Add to Home Screen**.
3. Even without internet access, keep devices on the same Wi-Fi network, tap **Show My QR** on one device and **Scan QR** on the other to connect directly. (Note: static hosting without `server.ts` still supports direct QR pairing, `BroadcastChannel`, and 3rd-peer mesh relay; the `/api/signal/*` mailbox requires running `server.ts`.)
