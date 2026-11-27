// Must stay in sync with src/shared/bridge-auth.mjs
const CLIENT_PROOF_LABEL = 'agy-bridge-v1|extension';
const SERVER_PROOF_LABEL = 'agy-bridge-v1|hub';

export function isValidPairingKey(key) {
  return typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(keyHex, message) {
  const key = await crypto.subtle.importKey('raw', hexToBytes(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToHex(sig);
}

export function randomNonce() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(24)));
}

export function computeClientProof(keyHex, serverNonce, clientNonce) {
  return hmacHex(keyHex, `${CLIENT_PROOF_LABEL}|${serverNonce}|${clientNonce}`);
}

export function computeServerProof(keyHex, serverNonce, clientNonce) {
  return hmacHex(keyHex, `${SERVER_PROOF_LABEL}|${serverNonce}|${clientNonce}`);
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
