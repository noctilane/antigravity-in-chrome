import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Must stay in sync with extension/background/bridge-auth.js
export const CLIENT_PROOF_LABEL = 'agy-bridge-v1|extension';
export const SERVER_PROOF_LABEL = 'agy-bridge-v1|hub';

const PAIRING_KEY_RE = /^[0-9a-f]{64}$/;

export function isValidPairingKey(key) {
  return typeof key === 'string' && PAIRING_KEY_RE.test(key);
}

export function generatePairingKey() {
  return crypto.randomBytes(32).toString('hex');
}

export function loadOrCreatePairingKey(filePath, { rotate = false } = {}) {
  if (!rotate) {
    try {
      const existing = fs.readFileSync(filePath, 'utf8').trim();
      if (isValidPairingKey(existing)) return existing;
    } catch {
      // create below
    }
  }
  const key = generatePairingKey();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, key + '\n', { mode: 0o600 });
  fs.renameSync(tmpFile, filePath);
  return key;
}

function hmacHex(keyHex, message) {
  return crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update(message, 'utf8').digest('hex');
}

export function computeClientProof(keyHex, serverNonce, clientNonce) {
  return hmacHex(keyHex, `${CLIENT_PROOF_LABEL}|${serverNonce}|${clientNonce}`);
}

export function computeServerProof(keyHex, serverNonce, clientNonce) {
  return hmacHex(keyHex, `${SERVER_PROOF_LABEL}|${serverNonce}|${clientNonce}`);
}

export function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK_HOSTNAMES.has(host.toLowerCase());
}

export function isLoopbackAddress(addr) {
  if (!addr) return false;
  if (addr === '::1') return true;
  const v4 = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return /^127(?:\.\d{1,3}){3}$/.test(v4);
}

/** Host header check against DNS rebinding: only loopback names are accepted. */
export function isLocalHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return false;
  let hostname = hostHeader.trim().toLowerCase();
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']');
    if (end === -1) return false;
    hostname = hostname.slice(0, end + 1);
  } else {
    const colon = hostname.lastIndexOf(':');
    if (colon !== -1) hostname = hostname.slice(0, colon);
  }
  return isLoopbackHost(hostname);
}
