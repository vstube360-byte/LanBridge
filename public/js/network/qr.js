import { FILE_BUFFER_HIGH_WATER, FILE_BUFFER_LOW_WATER, ICE_GATHER_TIMEOUT_MS, PAYLOAD_PREFIX } from '../core/config.js';
import { el } from '../core/dom.js';
import { state } from '../core/state.js';

export function minifySDP(rawSdp) {
  const lines = rawSdp.replace(/\r\n/g, '\n').split('\n');
  const keepPrefixes = [
    'v=','o=','s=','t=','a=group:','a=msid-semantic:','m=application ',
    'c=','a=ice-ufrag:','a=ice-pwd:','a=ice-options:','a=fingerprint:',
    'a=setup:','a=mid:','a=sctp-port:','a=max-message-size:',
  ];
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('a=candidate:')) {
      if (/\s(typ host|typ srflx)\b/.test(line) && /\s(udp|UDP)\s/.test(line)) {
        kept.push(line);
      }
      continue;
    }
    if (keepPrefixes.some((p) => line.startsWith(p))) kept.push(line);
  }
  return kept.join('\r\n') + '\r\n';
}

export function uint8ToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const binary = atob(b64.trim());
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function encodeSignalPayload(description) {
  const cleanSdp = minifySDP(description.sdp || '');
  const payloadObj = { t: description.type === 'offer' ? 'o' : 'a', s: cleanSdp };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const compressed = window.pako ? window.pako.deflate(jsonBytes, { level: 9 }) : jsonBytes;
  const b64 = uint8ToBase64(compressed);
  return PAYLOAD_PREFIX + (window.pako ? 'Z:' : 'R:') + b64;
}

export function decodeSignalPayload(rawText) {
  const trimmed = (rawText || '').trim();
  if (!trimmed.startsWith(PAYLOAD_PREFIX)) throw new Error('Invalid WebRTC QR code');
  const rest = trimmed.slice(PAYLOAD_PREFIX.length);
  const mode = rest.slice(0, 2);
  const b64 = rest.slice(2);
  const rawBytes = base64ToUint8(b64);
  const jsonBytes = mode === 'Z:' && window.pako ? window.pako.inflate(rawBytes) : rawBytes;
  const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
  return { type: parsed.t === 'o' ? 'offer' : 'answer', sdp: parsed.s };
}

export function inspectLocalCandidates(sdp) {
  const lines = (sdp || '').split(/\r?\n/).filter((l) => l.startsWith('a=candidate:'));
  let ipv4Count = 0;
  let mdnsCount = 0;
  lines.forEach((l) => {
    if (/\.local\b/.test(l)) mdnsCount++;
    else if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(l)) ipv4Count++;
  });
  return { total: lines.length, ipv4Count, mdnsCount };
}

export function renderQrToCanvas(canvas, text) {
  if (!canvas || !window.qrcode) return { size: 0, version: 0 };
  const qr = window.qrcode(0, 'L');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const totalModules = count + quiet * 2;
  const dpr = Math.max(2, window.devicePixelRatio || 2);
  const targetPx = Math.max(720, Math.round(360 * dpr));
  const scale = Math.max(6, Math.ceil(targetPx / totalModules));
  const size = totalModules * scale;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000000';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    }
  }
  return { size, version: qr.typeNumber || 0 };
}

export function extractDecodedQrText(decoded) {
  if (!decoded) return '';
  if (decoded.data && decoded.data.trim()) return decoded.data.trim();
  return '';
}

export function isSupportedQrText(text) {
  return Boolean(text && text.startsWith(PAYLOAD_PREFIX));
}

export async function primeCameraPermissionForLocalIPs() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    s.getTracks().forEach((t) => t.stop());
  } catch (_err) {}
}

export function stopCameraScanner() {
  if (state.scanRafId) {
    cancelAnimationFrame(state.scanRafId);
    state.scanRafId = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
}

export function stopDevicesScanner() {
  stopCameraScanner();
  state.devicesScannerOpen = false;
  if (el['devices-scanner-box']) el['devices-scanner-box'].hidden = true;
  if (el['devices-scan-status']) el['devices-scan-status'].hidden = true;
  if (el['btn-devices-toggle-scan']) el['btn-devices-toggle-scan'].textContent = 'Scan QR';
}

export async function startCameraScanner(videoEl, statusEl, onDecoded) {
  stopCameraScanner();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (statusEl) statusEl.textContent = 'Camera unavailable — use Upload QR Image or Manual Code.';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    state.cameraStream = stream;
    videoEl.srcObject = stream;
    await videoEl.play();
    if (statusEl) statusEl.textContent = 'Point camera at a LanBridge QR code...';

    const offCanvas = document.createElement('canvas');
    const offCtx = offCanvas.getContext('2d', { willReadFrequently: true });
    const scanFrame = () => {
      if (!state.cameraStream) return;
      if (videoEl.readyState >= videoEl.HAVE_ENOUGH_DATA && window.jsQR) {
        offCanvas.width = videoEl.videoWidth;
        offCanvas.height = videoEl.videoHeight;
        offCtx.drawImage(videoEl, 0, 0, offCanvas.width, offCanvas.height);
        const img = offCtx.getImageData(0, 0, offCanvas.width, offCanvas.height);
        const decoded = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
        const text = extractDecodedQrText(decoded);
        if (isSupportedQrText(text)) {
          stopCameraScanner();
          onDecoded(text);
          return;
        }
      }
      state.scanRafId = requestAnimationFrame(scanFrame);
    };
    state.scanRafId = requestAnimationFrame(scanFrame);
  } catch (_err) {
    if (statusEl) statusEl.textContent = 'Camera blocked — use Upload QR Image or Manual Code.';
  }
}

export function decodeQrFromImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!window.jsQR) {
      reject(new Error('QR decoder not loaded yet'));
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement('canvas');
      const maxSide = 1400;
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = window.jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' });
      const text = extractDecodedQrText(decoded);
      if (isSupportedQrText(text)) resolve(text);
      else reject(new Error('No valid LanBridge QR found in image'));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read image'));
    };
    img.src = url;
  });
}

export function downloadCanvasAsPng(canvas, filename) {
  if (!canvas) return;
  canvas.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }, 'image/png');
}

export function waitForIceGatheringComplete(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => { if (pc.iceGatheringState === 'complete') finish(); };
    pc.addEventListener('icegatheringstatechange', onChange);
    const timer = setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
  });
}

export function configureDataChannelBuffers(channel) {
  try {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = FILE_BUFFER_LOW_WATER;
  } catch (_err) {}
}

export function waitForBufferLow(channel, targetBytes = FILE_BUFFER_LOW_WATER) {
  return new Promise((resolve, reject) => {
    if (!channel || channel.readyState !== 'open') { reject(new Error('Channel closed')); return; }
    if (channel.bufferedAmount <= targetBytes) { resolve(); return; }
    let done = false;
    const cleanup = () => {
      done = true;
      clearInterval(poll);
      clearTimeout(timeout);
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
    };
    const onLow = () => { if (!done && channel.bufferedAmount <= targetBytes) { cleanup(); resolve(); } };
    const onClose = () => { if (!done) { cleanup(); reject(new Error('Channel closed')); } };
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
    const poll = setInterval(onLow, 40);
    const timeout = setTimeout(() => {
      cleanup();
      if (!channel || channel.readyState !== 'open') reject(new Error('Channel closed'));
      else resolve();
    }, 30000);
  });
}

export async function safeSendBinary(channel, packetBuffer) {
  if (!channel || channel.readyState !== 'open') throw new Error('Channel closed');
  if (channel.bufferedAmount >= FILE_BUFFER_HIGH_WATER) {
    await waitForBufferLow(channel, FILE_BUFFER_LOW_WATER);
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    if (!channel || channel.readyState !== 'open') throw new Error('Channel closed');
    try {
      channel.send(packetBuffer);
      return;
    } catch (err) {
      if (attempt === 15) throw err;
      try {
        if (channel.bufferedAmount > FILE_BUFFER_LOW_WATER) {
          await waitForBufferLow(channel, FILE_BUFFER_LOW_WATER);
        } else {
          await new Promise((r) => setTimeout(r, Math.min(400, 40 * (attempt + 1))));
        }
      } catch (waitErr) {
        throw waitErr;
      }
    }
  }
}

export function safeSendJson(channel, obj) {
  if (!channel || channel.readyState !== 'open') return false;
  try { channel.send(JSON.stringify(obj)); return true; } catch (_err) { return false; }
}
