# LanBridge — Offline Local Wi-Fi WebRTC Chat & File Transfer

LanBridge is an offline-first Progressive Web App (PWA) built with vanilla HTML, CSS, and JavaScript that lets two or more iPhones, iPads, or computers on the same local Wi-Fi network exchange text messages, structured JSON payloads, and files with zero internet access and zero backend servers. During initial setup, all application assets, icons, and local libraries (`pako`, `qrcode-generator`, and `jsQR`) are pre-cached by a Service Worker (`sw.js`) so the app launches and runs completely offline. To establish a peer-to-peer connection without a signaling server or STUN/TURN relays, the Host initializes a serverless `RTCPeerConnection` (`iceServers: []`) with a reliable `local-sync` `RTCDataChannel`, requests brief camera permission so iOS Safari exposes real LAN IPv4 host candidates instead of masked `.local` mDNS names, waits for ICE candidate gathering to finish, and compresses the `{ type, sdp }` payload using zlib (`pako`) and Base64 into a low-density QR code. Each joining device scans, uploads, or pastes the Host's Offer QR, gathers its own local candidates into an Answer QR, and hands it back to the Host; once both sides exchange descriptions, direct peer-to-peer traffic flows over local Wi-Fi in a Host-relayed star topology supporting room-wide broadcasts, private direct messages, and chunked 16 KB binary file transfers with flow-control backpressure.

## Why the Two Handshake Tokens Change Every Session

Each WebRTC `RTCPeerConnection` generates ephemeral cryptographic DTLS certificate fingerprints (`a=fingerprint`), randomized ICE session credentials (`a=ice-ufrag` / `a=ice-pwd`), and dynamically allocated local UDP ports (`a=candidate`) every time a new peer connection is created. Because those security and transport parameters are single-use per connection instance, two static/reusable QR codes cannot bootstrap a brand-new session after both devices close the connection. However, while a session is still open, brief network blips trigger automatic in-band ICE renegotiation over the active `RTCDataChannel` without scanning QR codes again.

## iOS Safari Backgrounding & Screen Wake Lock

iOS Safari suspends background web pages and PWAs shortly after switching apps or locking the screen, which pauses JavaScript timers and can interrupt UDP sockets. LanBridge mitigates this in two ways:
- **Screen Wake Lock**: Automatically requests `navigator.wakeLock.request('screen')` during active sessions and re-acquires it when returning to the app so the iPhone does not auto-lock mid-transfer.
- **Transient Disconnect Recovery**: Brief `disconnected` ICE states during quick app switches are not treated as fatal—upon returning to the foreground (`visibilitychange`), LanBridge pings active channels and performs an automatic ICE restart if needed. If iOS fully suspends the process after extended background time, simply re-open the session.

## Local HTTPS Testing (Zero Internet)

iOS Safari requires HTTPS for `getUserMedia` (camera scanning) and Service Worker registration:

```bash
brew install mkcert
mkcert -install
mkcert 192.168.1.50 localhost  # replace with your computer's local Wi-Fi IP
npm run build
npx http-server dist -S -C 192.168.1.50+1.pem -K 192.168.1.50+1-key.pem -p 8443
```

1. AirDrop `$(mkcert -CAROOT)/rootCA.pem` to each iOS device, install the profile, and trust it under **Settings → General → About → Certificate Trust Settings** (or deploy `dist/` to Vercel for automatic public HTTPS).
2. Open the HTTPS URL once while online on all devices and tap **Share → Add to Home Screen**.
3. Disconnect your router from the internet while keeping local Wi-Fi active, launch **LanBridge** from each Home Screen, tap **Host Room** on one device, and add participants via **+ Add User via QR**.
