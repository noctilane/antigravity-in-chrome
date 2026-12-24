import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);

import { BridgeHub, getDefaultIpcSocketPath } from '../src/bridge/hub.mjs';
import {
  computeClientProof,
  computeServerProof,
  isLocalHostHeader,
  isLoopbackAddress,
  loadOrCreatePairingKey,
} from '../src/shared/bridge-auth.mjs';
import { DEFAULT_EXTENSION_ID } from '../src/shared/constants.mjs';
import { connectWebSocket } from '../src/shared/ws.mjs';

const EXT_ORIGIN = `chrome-extension://${DEFAULT_EXTENSION_ID}`;
const PAIRING_KEY = '12'.repeat(32);

// Some agent sandboxes forbid binding sockets; skip rather than fail there.
async function canListenOnLoopback() {
  const server = http.createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return true;
  } catch {
    return false;
  } finally {
    server.close();
  }
}
const SKIP_TCP = (await canListenOnLoopback()) ? false : 'loopback TCP not permitted in this sandbox';

async function startHub(extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-'));
  const hub = new BridgeHub({
    port: 0,
    ipcSocketPath: null,
    stateFilePath: path.join(tmpDir, 'bridge.json'),
    pairingKey: PAIRING_KEY,
    authTimeoutMs: 300,
    unref: false,
    ...extra,
  });
  await hub.start();
  return { hub, tmpDir, url: `ws://127.0.0.1:${hub.port}/ws` };
}

async function connectExt(url, headers = { Origin: EXT_ORIGIN }) {
  // Patch emit so frames delivered together with the 101 response are not lost.
  const queue = [];
  const waiters = [];
  const conn = await connectWebSocket(url, { headers });
  conn.on('error', () => {}); // hub resets rejected sockets
  conn.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (waiters.length) waiters.shift().resolve(msg);
    else queue.push(msg);
  });
  conn.on('close', () => {
    while (waiters.length) waiters.shift().reject(new Error('closed'));
  });
  conn.next = () =>
    queue.length
      ? Promise.resolve(queue.shift())
      : conn.readyState === 3
        ? Promise.reject(new Error('closed'))
        : new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  return conn;
}

const nextMessage = (conn) => conn.next();

function waitClose(conn) {
  return new Promise((resolve) => {
    if (conn.readyState === 3) resolve();
    else conn.once('close', resolve);
  });
}

function rawRequest(port, { method = 'GET', reqPath = '/health', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

test('Bridge auth helpers recognise loopback peers and Host headers', () => {
  assert.ok(isLoopbackAddress('127.0.0.1'));
  assert.ok(isLoopbackAddress('::ffff:127.0.0.1'));
  assert.ok(isLoopbackAddress('::1'));
  assert.ok(!isLoopbackAddress('192.168.0.5'));
  assert.ok(isLocalHostHeader('127.0.0.1:47321'));
  assert.ok(isLocalHostHeader('localhost'));
  assert.ok(isLocalHostHeader('[::1]:47321'));
  assert.ok(!isLocalHostHeader('evil.example:47321'));
  assert.ok(!isLocalHostHeader('127.0.0.1.evil.example'));
  assert.ok(!isLocalHostHeader(undefined));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-key-'));
  const keyPath = path.join(tmp, 'pairing.key');
  const key = loadOrCreatePairingKey(keyPath);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(loadOrCreatePairingKey(keyPath), key);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }
  assert.notEqual(loadOrCreatePairingKey(keyPath, { rotate: true }), key);
});

test('Linux IPC socket lives in a private directory, never shared /tmp when avoidable', () => {
  const base = '/home/u/.antigravity-in-chrome';
  assert.equal(
    getDefaultIpcSocketPath(base, { platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1000' } }),
    '/run/user/1000/antigravity-in-chrome/hub.sock',
  );
  assert.equal(getDefaultIpcSocketPath(base, { platform: 'linux', env: {} }), `${base}/hub.sock`);
  const longBase = `/home/${'x'.repeat(120)}`;
  assert.match(getDefaultIpcSocketPath(longBase, { platform: 'linux', env: {} }), /agy-chrome-.*\.sock$/);
  assert.equal(getDefaultIpcSocketPath(base, { platform: 'win32', env: {} }), '\\\\.\\pipe\\antigravity-in-chrome-user');
});

test('BridgeHub caps concurrent unauthenticated handshakes', { skip: SKIP_TCP }, async () => {
  const { hub, url } = await startHub({ maxPendingAuth: 2, authTimeoutMs: 2000 });
  try {
    const a = await connectExt(url);
    const b = await connectExt(url);
    assert.equal((await a.next()).type, 'auth_challenge');
    assert.equal((await b.next()).type, 'auth_challenge');
    const c = await connectExt(url);
    await waitClose(c); // rejected without a challenge
    assert.equal(hub._pendingAuthConns.size, 2);
    a.close();
    b.close();
    await Promise.all([waitClose(a), waitClose(b)]);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 35));
    await hub.close();
  }
  assert.equal(hub._pendingAuthConns.size, 0);
});

test('BridgeHub refuses to bind to non-loopback interfaces', () => {
  assert.throws(() => new BridgeHub({ host: '0.0.0.0' }), /non-loopback/);
});

test('BridgeHub blocks DNS rebinding, browser-originated RPC, and foreign extensions', { skip: SKIP_TCP }, async () => {
  const { hub, url } = await startHub();
  try {
    const auth = { 'x-agy-bridge-token': hub.token };
    assert.equal(await rawRequest(hub.port, { headers: auth }), 200);
    assert.equal(await rawRequest(hub.port), 401);
    assert.equal(await rawRequest(hub.port, { headers: { ...auth, Origin: 'https://attacker.example' } }), 401);
    assert.equal(await rawRequest(hub.port, { headers: { ...auth, Host: 'attacker.example:47321' } }), 403);
    assert.equal(
      await rawRequest(hub.port, {
        method: 'POST',
        reqPath: '/rpc',
        headers: { 'x-agy-bridge-token': hub.token, Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
      }),
      401,
    );

    // A different extension (or arbitrary origin) cannot even upgrade
    await assert.rejects(
      connectWebSocket(url, { headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }),
      /403/,
    );
    await assert.rejects(connectWebSocket(url, { headers: { Origin: 'https://attacker.example' } }), /403/);
    await assert.rejects(connectWebSocket(url, { headers: { Origin: EXT_ORIGIN, Host: 'attacker.example' } }), /403/);
  } finally {
    await hub.close();
  }
});

test('BridgeHub only routes commands to an extension that proves the pairing key', { skip: SKIP_TCP }, async () => {
  const { hub, url } = await startHub();
  try {
    // Wrong key -> rejected, hub never marks the extension connected
    const bad = await connectExt(url);
    const challenge = await nextMessage(bad);
    assert.equal(challenge.type, 'auth_challenge');
    const clientNonce = 'aa'.repeat(24);
    bad.send({ type: 'auth_response', clientNonce, proof: computeClientProof('34'.repeat(32), challenge.serverNonce, clientNonce) });
    await waitClose(bad);
    assert.equal(hub.isExtensionConnected, false);

    // Silent client (e.g. squatting probe) -> times out
    const silent = await connectExt(url);
    await nextMessage(silent);
    await waitClose(silent);
    assert.equal(hub.isExtensionConnected, false);

    // Correct key -> mutual auth succeeds and commands are routed
    const good = await connectExt(url);
    const ch = await nextMessage(good);
    good.send({ type: 'auth_response', clientNonce, proof: computeClientProof(PAIRING_KEY, ch.serverNonce, clientNonce) });
    const ok = await nextMessage(good);
    assert.equal(ok.type, 'auth_ok');
    assert.equal(ok.serverProof, computeServerProof(PAIRING_KEY, ch.serverNonce, clientNonce));
    assert.equal(hub.isExtensionConnected, true);

    good.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'command') good.send({ id: msg.id, result: { echoed: msg.method } });
    });
    assert.deepEqual(await hub.callExtension('tabs_context', {}), { echoed: 'tabs_context' });

    // An unauthenticated newcomer cannot replace the authenticated extension
    const intruder = await connectExt(url);
    await nextMessage(intruder);
    intruder.send({ type: 'hello', meta: {} });
    await waitClose(intruder);
    assert.equal(hub.isExtensionConnected, true);
    assert.deepEqual(await hub.callExtension('find', {}), { echoed: 'find' });
    good.close();
  } finally {
    await hub.close();
  }
});

test('BridgeClient never resends a command after a timeout, only when the hub is unreachable', async () => {
  const { BridgeClient } = await import('../src/bridge/client.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-retry-'));
  const client = new BridgeClient({
    stateFilePath: path.join(tmp, 'bridge.json'),
    ipcSocketPath: null,
    listenTcp: false,
    waitForExtensionMs: 0,
  });
  client.ensureHub = async () => {
    client._remoteState = client._remoteState ?? { host: '127.0.0.1', port: 1, token: 't' };
    return { mode: 'remote', state: client._remoteState };
  };
  let sends = 0;
  client.createConnection = () => {
    sends++;
    const { Duplex } = require('node:stream');
    const sock = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
    sock.setTimeout = () => sock;
    sock.setNoDelay = () => {};
    sock.setKeepAlive = () => {};
    return sock; // never answers -> request times out
  };
  // client.mjs unrefs its HTTP timeout timer, so keep the event loop alive until it fires.
  const keepAlive = setTimeout(() => {}, 10_000);
  try {
    await assert.rejects(client.callExtension('computer', { action: 'left_click' }, { timeoutMs: 1 }), /timed out/);
    assert.equal(sends, 1);
  } finally {
    clearTimeout(keepAlive);
  }
});
