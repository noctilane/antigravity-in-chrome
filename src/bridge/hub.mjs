import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  computeClientProof,
  computeServerProof,
  isLocalHostHeader,
  isLoopbackAddress,
  isLoopbackHost,
  isValidPairingKey,
  loadOrCreatePairingKey,
  safeEqualString,
} from '../shared/bridge-auth.mjs';
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT, DEFAULT_EXTENSION_ID } from '../shared/constants.mjs';
import { upgradeToWebSocket } from '../shared/ws.mjs';

export function getAllowedExtensionIds() {
  const fromEnv = (process.env.AGY_CHROME_EXTENSION_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return [DEFAULT_EXTENSION_ID, ...fromEnv];
}

export function getDefaultBridgePaths() {
  const baseDir =
    process.env.AGY_CHROME_STATE_DIR || path.join(os.homedir(), '.antigravity-in-chrome');
  const stateFilePath = path.join(baseDir, 'bridge.json');
  const pairingKeyPath = path.join(baseDir, 'pairing.key');
  return { baseDir, stateFilePath, pairingKeyPath, ipcSocketPath: getDefaultIpcSocketPath(baseDir) };
}

// sun_path is 104 bytes on macOS and 108 on Linux (including the NUL terminator).
const MAX_SOCKET_PATH = 100;

export function isNamedPipePath(p) {
  return typeof p === 'string' && /^\\\\\.\\pipe\\.+$/i.test(p);
}

export function getDefaultIpcSocketPath(baseDir, { platform = process.platform, env = process.env, user } = {}) {
  if (platform === 'win32') {
    const rawUser = user ?? env.USERNAME ?? env.USER ?? 'user';
    const sanitized = String(rawUser).replace(/[^a-zA-Z0-9._-]/g, '_') || 'user';
    return `\\\\.\\pipe\\antigravity-in-chrome-${sanitized}`;
  }
  const legacy = path.posix.join(os.tmpdir().replace(/\\/g, '/'), `agy-chrome-${process.getuid?.() ?? 'user'}.sock`);
  // macOS tmpdir is already a per-user 0700 directory. On Linux /tmp is shared, so prefer a
  // private 0700 directory to avoid the window between listen() and chmod().
  if (platform !== 'linux') return legacy;
  const candidates = [
    env.XDG_RUNTIME_DIR ? path.posix.join(env.XDG_RUNTIME_DIR, 'antigravity-in-chrome', 'hub.sock') : null,
    path.posix.join(baseDir, 'hub.sock'),
  ].filter(Boolean);
  return candidates.find((p) => Buffer.byteLength(p) <= MAX_SOCKET_PATH) ?? legacy;
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (dir !== os.tmpdir()) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore on filesystems without POSIX modes
    }
  }
}

export class BridgeHub extends EventEmitter {
  constructor(options = {}) {
    super();
    const defaults = getDefaultBridgePaths();
    this.host = options.host ?? DEFAULT_BRIDGE_HOST;
    if (!isLoopbackHost(this.host)) {
      throw new Error(`Refusing to bind bridge to non-loopback host "${this.host}"`);
    }
    this.port = options.port ?? Number(process.env.AGY_CHROME_PORT || DEFAULT_BRIDGE_PORT);
    this.stateFilePath = options.stateFilePath ?? defaults.stateFilePath;
    this.ipcSocketPath = options.ipcSocketPath !== undefined ? options.ipcSocketPath : defaults.ipcSocketPath;
    this.listenTcp = options.listenTcp ?? true;
    this.token = options.token ?? crypto.randomBytes(24).toString('hex');
    this.pairingKey = options.pairingKey ?? null;
    this.pairingKeyPath =
      options.pairingKeyPath ??
      (this.stateFilePath ? path.join(path.dirname(this.stateFilePath), 'pairing.key') : defaults.pairingKeyPath);
    this.allowedExtensionOrigins = new Set(
      (options.allowedExtensionIds ?? getAllowedExtensionIds()).map((id) => `chrome-extension://${id}`),
    );
    this.authTimeoutMs = options.authTimeoutMs ?? 5000;
    this.maxPendingAuth = options.maxPendingAuth ?? 8;
    this._pendingAuthConns = new Set();
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 90_000;
    this.unrefTimers = options.unref ?? false;

    this._ipcServer = null;
    this._tcpServer = null;
    this._heartbeatTimer = null;
    this._extensionConns = new Map();
    this._sidecarConns = new Set();
    this._pendingHandoffs = new Map();
    this._activeBrowserId = null;
    this._nextConnId = 1;
    this._nextReqId = 1;
    this._nextHandoffId = 1;
    this._pending = new Map();
    this._startedAt = Date.now();
    this._closed = false;
  }

  _getActiveEntry() {
    if (this._activeBrowserId) {
      const active = this._extensionConns.get(this._activeBrowserId);
      if (active && active.conn.readyState === 1) return active;
    }
    for (const [id, entry] of this._extensionConns) {
      if (entry.conn.readyState === 1) {
        this._activeBrowserId = id;
        return entry;
      }
    }
    return null;
  }

  get _extensionConn() {
    return this._getActiveEntry()?.conn ?? null;
  }

  get _extensionMeta() {
    return this._getActiveEntry()?.meta ?? null;
  }

  get isExtensionConnected() {
    return Boolean(this._getActiveEntry());
  }

  listBrowsers() {
    const activeId = this._getActiveEntry()?.browserId ?? null;
    const browsers = [];
    for (const entry of this._extensionConns.values()) {
      if (entry.conn.readyState !== 1) continue;
      browsers.push({
        browserId: entry.browserId,
        browserName: entry.meta.browserName || 'Chrome',
        active: entry.browserId === activeId,
        connectedAt: entry.meta.connectedAt,
        transport: entry.meta.transport,
        ...(entry.meta.extensionVersion ? { extensionVersion: entry.meta.extensionVersion } : {}),
      });
    }
    return browsers;
  }

  switchBrowser(browserId) {
    if (typeof browserId !== 'string' || !browserId.trim()) {
      throw new Error('browserId is required');
    }
    const entry = this._extensionConns.get(browserId);
    if (!entry || entry.conn.readyState !== 1) {
      throw new Error(`Browser not found or not connected: ${browserId}`);
    }
    this._activeBrowserId = entry.browserId;
    return {
      switched: true,
      browserId: entry.browserId,
      browserName: entry.meta.browserName || 'Chrome',
    };
  }

  async start() {
    if (!this.pairingKey && this.pairingKeyPath) {
      this.pairingKey = loadOrCreatePairingKey(this.pairingKeyPath);
    }
    if (this.pairingKey && !isValidPairingKey(this.pairingKey)) {
      throw new Error('Invalid bridge pairing key (expected 64 hex chars)');
    }
    const handler = (req, res) => this._handleHttp(req, res);
    const upgradeHandler = (req, socket, head) => this._handleUpgrade(req, socket, head);

    if (this.ipcSocketPath) {
      const isPipe = isNamedPipePath(this.ipcSocketPath);
      if (!isPipe) {
        ensurePrivateDir(path.dirname(this.ipcSocketPath));
        try {
          fs.unlinkSync(this.ipcSocketPath);
        } catch {
          // ignore missing socket file
        }
      }
      this._ipcServer = http.createServer(handler);
      this._ipcServer.on('upgrade', upgradeHandler);
      await new Promise((resolve, reject) => {
        this._ipcServer.once('error', reject);
        this._ipcServer.listen(this.ipcSocketPath, () => {
          if (!isPipe) {
            try {
              fs.chmodSync(this.ipcSocketPath, 0o600);
            } catch {
              // ignore chmod failure on unsupported filesystems
            }
          }
          resolve();
        });
      });
      if (this.unrefTimers) this._ipcServer.unref();
    } else if (!this.listenTcp) {
      // In-process HTTP server for custom stream transport tests
      this._ipcServer = http.createServer(handler);
      this._ipcServer.on('upgrade', upgradeHandler);
    }

    let boundPort = null;
    if (this.listenTcp) {
      const tcpServer = http.createServer(handler);
      tcpServer.on('upgrade', upgradeHandler);
      try {
        await new Promise((resolve, reject) => {
          tcpServer.once('error', reject);
          tcpServer.listen(this.port, this.host, resolve);
        });
        this._tcpServer = tcpServer;
        boundPort = tcpServer.address()?.port ?? this.port;
        if (this.unrefTimers) this._tcpServer.unref();
      } catch (err) {
        try {
          tcpServer.close();
        } catch {
          // ignore
        }
        if (!this._ipcServer) throw err;
      }
    }

    this.port = boundPort;
    this._writeStateFile();

    this._heartbeatTimer = setInterval(() => {
      for (const entry of this._extensionConns.values()) {
        if (entry.conn.readyState === 1) {
          entry.conn.ping('hb');
        }
      }
      // Also probes sidecars, so one that died without closing is noticed by the failed write.
      for (const conn of this._sidecarConns) {
        if (conn.readyState === 1) {
          conn.ping('hb');
        }
      }
    }, this.heartbeatIntervalMs);
    if (this.unrefTimers) this._heartbeatTimer.unref();

    return this.getState();
  }

  getState() {
    return {
      pid: process.pid,
      host: this.host,
      port: this.port,
      ipcSocketPath: this.ipcSocketPath,
      token: this.token,
      startedAt: this._startedAt,
    };
  }

  _writeStateFile() {
    if (!this.stateFilePath) return;
    ensurePrivateDir(path.dirname(this.stateFilePath));
    const tmpFile = `${this.stateFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(this.getState(), null, 2), { mode: 0o600 });
    fs.renameSync(tmpFile, this.stateFilePath);
  }

  _isTrustedLocalRequest(req) {
    // TCP peers must be loopback; Unix socket / in-process peers have no remoteAddress.
    const addr = req.socket?.remoteAddress;
    if (addr && !isLoopbackAddress(addr)) return false;
    // Reject DNS-rebinding attempts (attacker hostname resolving to 127.0.0.1).
    return isLocalHostHeader(req.headers.host);
  }

  _isNativeHostToken(req) {
    return safeEqualString(req.headers['x-agy-bridge-token'], this.token);
  }

  _handleHttp(req, res) {
    if (!this._isTrustedLocalRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden: bridge accepts local agents only' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      if (req.headers.origin || !this._isNativeHostToken(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
        return;
      }
      const body = JSON.stringify({
        ok: true,
        pid: process.pid,
        extensionConnected: this.isExtensionConnected,
        browserCount: this._extensionConns.size,
        reverseHandoffAvailable: this._sidecarConns.size > 0,
        extensionMeta: this._extensionMeta,
        uptimeMs: Date.now() - this._startedAt,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && req.url === '/browsers') {
      if (req.headers.origin || !this._isNativeHostToken(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, browsers: this.listBrowsers() }));
      return;
    }

    if (req.method === 'POST' && req.url === '/switch') {
      if (req.headers.origin || !this._isNativeHostToken(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('error', () => {
        aborted = true;
      });
      req.on('data', (c) => {
        if (aborted) return;
        totalBytes += c.length;
        if (totalBytes > 64 * 1024) {
          aborted = true;
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Switch payload too large' }));
          }
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const result = this.switchBrowser(payload?.browserId);
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
          }
        } catch (err) {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
          }
        }
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/rpc') {
      // Agent CLIs never send Origin; browsers always do on cross-origin POST.
      if (req.headers.origin || !this._isNativeHostToken(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
        return;
      }

      const MAX_RPC_BODY_BYTES = 64 * 1024 * 1024;
      const chunks = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('error', () => {
        aborted = true;
      });
      req.on('data', (c) => {
        if (aborted) return;
        totalBytes += c.length;
        if (totalBytes > MAX_RPC_BODY_BYTES) {
          aborted = true;
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'RPC payload too large' }));
          }
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', async () => {
        if (aborted) return;
        const rpcAbort = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) {
            rpcAbort.abort(new Error('Bridge RPC client disconnected'));
          }
        };
        res.on('close', onResClose);
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const result = await this.callExtension(payload.method, payload.params, {
            timeoutMs: payload.timeoutMs,
            waitForExtensionMs: payload.waitForExtensionMs,
            signal: rpcAbort.signal,
          });
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
          }
        } catch (err) {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
          }
        } finally {
          res.off('close', onResClose);
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  _handleUpgrade(req, socket, head) {
    if (!this._isTrustedLocalRequest(req) || req.url !== '/ws') {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const role = String(req.headers['x-agy-role'] || '').toLowerCase();
    const isNativeHost = this._isNativeHostToken(req);

    if (role === 'sidecar') {
      if (req.headers.origin || !isNativeHost) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const conn = upgradeToWebSocket(req, socket, head, {
        verifyOrigin: () => true,
      });
      if (!conn) return;
      this._attachSidecarConnection(conn);
      return;
    }

    const conn = upgradeToWebSocket(req, socket, head, {
      verifyOrigin: (origin) => isNativeHost || this.allowedExtensionOrigins.has(origin),
    });
    if (!conn) return;

    if (isNativeHost) {
      this._attachExtensionConnection(conn, { transport: 'native-messaging', origin: 'native-host' });
      return;
    }
    this._authenticateExtensionConnection(conn, req.headers.origin);
  }

  _broadcastBridgeCapabilities() {
    const capabilities = { reverseHandoff: this._sidecarConns.size > 0 };
    for (const entry of this._extensionConns.values()) {
      if (entry.conn.readyState === 1) {
        try {
          entry.conn.send({ type: 'bridge_capabilities', capabilities });
        } catch {
          // ignore
        }
      }
    }
  }

  _attachSidecarConnection(conn) {
    const hadSidecar = this._sidecarConns.size > 0;
    this._sidecarConns.add(conn);
    conn.on('error', () => {
      // The socket is destroyed by the connection itself; 'close' below does the bookkeeping.
    });
    conn.send({ type: 'sidecar_ack', serverPid: process.pid });
    if (!hadSidecar) {
      this._broadcastBridgeCapabilities();
    }
    this.emit('sidecar:connected');

    conn.on('message', (raw) => {
      let msg;
      try {
        msg = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        conn.send({ type: 'pong', ts: Date.now() });
        return;
      }
      if (msg.type === 'reverse_handoff_ack' && msg.id !== undefined && this._pendingHandoffs.has(msg.id)) {
        const entry = this._pendingHandoffs.get(msg.id);
        this._pendingHandoffs.delete(msg.id);
        clearTimeout(entry.timer);
        if (entry.sourceConn.readyState === 1) {
          entry.sourceConn.send({
            type: 'reverse_handoff_ack',
            id: entry.originalId,
            ok: Boolean(msg.ok),
            ...(msg.output ? { output: msg.output } : {}),
            ...(msg.error ? { error: msg.error } : {}),
          });
        }
      }
    });

    conn.on('close', () => {
      if (!this._sidecarConns.delete(conn)) return;
      for (const [id, entry] of [...this._pendingHandoffs.entries()]) {
        if (entry.sidecarConn === conn) {
          this._pendingHandoffs.delete(id);
          clearTimeout(entry.timer);
          if (entry.sourceConn.readyState === 1) {
            entry.sourceConn.send({
              type: 'reverse_handoff_ack',
              id: entry.originalId,
              ok: false,
              error: 'Antigravity handoff sidecar disconnected.',
            });
          }
        }
      }
      if (this._sidecarConns.size === 0) {
        this._broadcastBridgeCapabilities();
        this.emit('sidecar:disconnected');
      }
    });
  }

  _forwardReverseHandoff(sourceConn, originalId, payload) {
    const sidecarConn = [...this._sidecarConns].find((c) => c.readyState === 1 && !c.socket?.destroyed);
    if (!sidecarConn) {
      sourceConn.send({
        type: 'reverse_handoff_ack',
        id: originalId,
        ok: false,
        error: 'Antigravity handoff sidecar is not connected.',
      });
      return;
    }
    const safePayload = payload && typeof payload === 'object' ? { ...payload } : {};
    // Tool calls go to the hub's active browser, which need not be the one the user clicked in:
    // name the sender so the new conversation can switch to it.
    delete safePayload.browserId;
    delete safePayload.browserName;
    delete safePayload.browserCount;
    const sourceEntry = [...this._extensionConns.values()].find((entry) => entry.conn === sourceConn);
    if (sourceEntry) {
      safePayload.browserId = sourceEntry.browserId;
      safePayload.browserName = sourceEntry.meta?.browserName || 'Chrome';
      safePayload.browserCount = this._extensionConns.size;
    }
    const payloadBytes = Buffer.byteLength(JSON.stringify(safePayload), 'utf8');
    if (payloadBytes > 128 * 1024) {
      sourceConn.send({
        type: 'reverse_handoff_ack',
        id: originalId,
        ok: false,
        error: 'Antigravity handoff payload exceeds 128 KB limit.',
      });
      return;
    }
    const hubId = `handoff_${this._nextHandoffId++}`;
    const timer = setTimeout(() => {
      if (!this._pendingHandoffs.delete(hubId)) return;
      if (sourceConn.readyState === 1) {
        sourceConn.send({
          type: 'reverse_handoff_ack',
          id: originalId,
          ok: false,
          error: 'Antigravity handoff timed out.',
        });
      }
    }, 15_000);
    if (this.unrefTimers) timer.unref();
    this._pendingHandoffs.set(hubId, { sourceConn, sidecarConn, originalId, timer });
    try {
      sidecarConn.send({
        type: 'reverse_handoff',
        id: hubId,
        payload: safePayload,
      });
    } catch {
      this._pendingHandoffs.delete(hubId);
      clearTimeout(timer);
      if (sourceConn.readyState === 1) {
        sourceConn.send({
          type: 'reverse_handoff_ack',
          id: originalId,
          ok: false,
          error: 'Antigravity handoff sidecar is not connected.',
        });
      }
    }
  }

  /**
   * Mutual HMAC challenge-response over the shared pairing key. Until it succeeds the
   * connection is never routed commands and cannot replace the active extension link.
   */
  _authenticateExtensionConnection(conn, origin) {
    if (!this.pairingKey) {
      conn.close(4401, 'Bridge pairing key not configured');
      return;
    }
    if (this._pendingAuthConns.size >= this.maxPendingAuth) {
      conn.close(1013, 'Too many pending bridge handshakes');
      return;
    }
    this._pendingAuthConns.add(conn);
    const serverNonce = crypto.randomBytes(24).toString('hex');
    let done = false;
    const fail = (reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this._pendingAuthConns.delete(conn);
      conn.off('message', onMessage);
      // close() flushes the 4401 frame, then ends and destroys the socket itself.
      try {
        conn.close(4401, reason);
      } catch {
        conn.socket?.destroy();
      }
      this.emit('extension:auth-failed', { origin, reason });
    };
    const timer = setTimeout(() => fail('Authentication timeout'), this.authTimeoutMs);
    if (this.unrefTimers) timer.unref();

    const onMessage = (raw) => {
      let msg;
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
      } catch {
        fail('Malformed auth message');
        return;
      }
      if (msg?.type !== 'auth_response' || typeof msg.clientNonce !== 'string' || msg.clientNonce.length < 32) {
        fail('Expected auth_response');
        return;
      }
      const expected = computeClientProof(this.pairingKey, serverNonce, msg.clientNonce);
      if (!safeEqualString(msg.proof, expected)) {
        fail('Invalid pairing proof');
        return;
      }
      done = true;
      clearTimeout(timer);
      this._pendingAuthConns.delete(conn);
      conn.off('message', onMessage);
      conn.send({ type: 'auth_ok', serverProof: computeServerProof(this.pairingKey, serverNonce, msg.clientNonce) });
      this._attachExtensionConnection(conn, { transport: 'websocket', origin });
    };
    conn.on('message', onMessage);
    conn.on('close', () => {
      done = true;
      clearTimeout(timer);
      this._pendingAuthConns.delete(conn);
    });
    conn.send({ type: 'auth_challenge', serverNonce });
  }

  _attachExtensionConnection(conn, meta) {
    const initialId = `conn_${this._nextConnId++}`;
    const entry = {
      browserId: initialId,
      conn,
      meta: {
        ...meta,
        browserId: initialId,
        browserName: meta.browserName || 'Chrome',
        connectedAt: Date.now(),
      },
    };
    this._extensionConns.set(initialId, entry);
    if (!this._activeBrowserId || !this._extensionConns.has(this._activeBrowserId)) {
      this._activeBrowserId = initialId;
    }
    this.emit('extension:connected', entry.meta);

    conn.on('message', (raw) => {
      let msg;
      try {
        msg = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        const version = msg.meta?.extensionVersion;
        if (typeof version === 'string' && version.length <= 32) {
          entry.meta = { ...entry.meta, extensionVersion: version };
        }
        const browserName = msg.meta?.browserName;
        if (typeof browserName === 'string' && browserName.trim() && browserName.length <= 64) {
          entry.meta = { ...entry.meta, browserName: browserName.trim() };
        }
        const declaredId = msg.meta?.browserId;
        if (typeof declaredId === 'string' && declaredId.trim() && declaredId.length <= 128) {
          const newId = declaredId.trim();
          const oldId = entry.browserId;
          if (newId !== oldId) {
            const wasActive = this._activeBrowserId === newId || this._activeBrowserId === oldId;
            const existing = this._extensionConns.get(newId);
            if (existing && existing.conn !== conn) {
              this._rejectPendingForBrowser(newId, 'Replaced by newer extension connection');
            }
            this._extensionConns.delete(oldId);
            entry.browserId = newId;
            entry.meta = { ...entry.meta, browserId: newId };
            this._extensionConns.set(newId, entry);
            // Update any in-flight pending entries for this connection
            for (const p of this._pending.values()) {
              if (p.browserId === oldId) p.browserId = newId;
            }
            if (wasActive) {
              this._activeBrowserId = newId;
            }
            if (existing && existing.conn !== conn) {
              try {
                existing.conn.close(1000, 'Replaced by newer extension connection');
              } catch {
                // ignore
              }
            }
          }
        }
        conn.send({
          type: 'hello_ack',
          serverPid: process.pid,
          capabilities: { reverseHandoff: this._sidecarConns.size > 0 },
        });
        return;
      }

      if (msg.type === 'ping') {
        conn.send({ type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.type === 'reverse_handoff') {
        this._forwardReverseHandoff(conn, msg.id, msg.payload);
        return;
      }

      if (msg.id !== undefined && this._pending.has(msg.id)) {
        const pending = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        pending.cleanup?.();
        if (msg.error) {
          pending.reject(new Error(typeof msg.error === 'string' ? msg.error : msg.error.message || 'Extension error'));
        } else {
          pending.resolve(msg.result);
        }
      }
    });

    conn.on('close', () => {
      for (const [id, pending] of [...this._pendingHandoffs.entries()]) {
        if (pending.sourceConn === conn) {
          this._pendingHandoffs.delete(id);
          clearTimeout(pending.timer);
        }
      }
      const current = this._extensionConns.get(entry.browserId);
      if (current?.conn !== conn) return;
      this._extensionConns.delete(entry.browserId);
      this._rejectPendingForBrowser(entry.browserId, 'Chrome extension disconnected during command execution');
      if (this._activeBrowserId === entry.browserId) {
        this._activeBrowserId = null;
        this._getActiveEntry();
      }
      if (!this.isExtensionConnected) {
        this.emit('extension:disconnected');
      }
    });
  }

  _rejectPendingForBrowser(browserId, reason) {
    for (const [id, entry] of this._pending.entries()) {
      if (entry.browserId === browserId) {
        entry.cleanup?.();
        entry.reject(new Error(reason));
        this._pending.delete(id);
      }
    }
  }

  _rejectAllPending(reason) {
    for (const [id, entry] of this._pending.entries()) {
      entry.cleanup?.();
      entry.reject(new Error(reason));
      this._pending.delete(id);
    }
  }

  async waitForExtension(timeoutMs = 1500, { signal } = {}) {
    if (this.isExtensionConnected) return true;
    if (signal?.aborted) return false;
    if (timeoutMs <= 0) return false;
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off('extension:connected', onConn);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const onConn = () => {
        cleanup();
        resolve(true);
      };
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(this.isExtensionConnected);
      }, timeoutMs);
      if (this.unrefTimers) timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.once('extension:connected', onConn);
    });
  }

  async callExtension(method, params = {}, { timeoutMs, waitForExtensionMs = 1500, signal } = {}) {
    if (signal?.aborted) {
      throw new Error(`Command "${method}" cancelled`);
    }
    let activeEntry = this._getActiveEntry();
    if (!activeEntry) {
      const connected = await this.waitForExtension(waitForExtensionMs, { signal });
      if (signal?.aborted) {
        throw new Error(`Command "${method}" cancelled`);
      }
      activeEntry = connected ? this._getActiveEntry() : null;
      if (!activeEntry) {
        throw new Error(
          'Antigravity in Chrome extension is not connected. Open Chrome with the Antigravity extension enabled (or click Reconnect in the Antigravity Side Panel).',
        );
      }
    }

    const id = `req_${this._nextReqId++}`;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;
    const browserId = activeEntry.browserId;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this._pending.has(id)) return;
        const entry = this._pending.get(id);
        this._pending.delete(id);
        entry.cleanup?.();
        try {
          if (activeEntry.conn.readyState === 1) {
            activeEntry.conn.send({ type: 'cancel', id });
          }
        } catch {
          // ignore transport send error during cancel
        }
        reject(new Error(`Command "${method}" cancelled`));
      };

      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        const entry = this._pending.get(id);
        this._pending.delete(id);
        entry.cleanup?.();
        // The caller stops waiting here, so the extension must stop too: otherwise an approval
        // card or a long wait stays live and can still run the action after the agent moved on.
        try {
          if (activeEntry.conn.readyState === 1) {
            activeEntry.conn.send({ type: 'cancel', id });
          }
        } catch {
          // ignore transport send error during timeout cancel
        }
        reject(new Error(`Timed out waiting for Chrome extension response to "${method}" (${effectiveTimeout}ms)`));
      }, effectiveTimeout);
      if (this.unrefTimers) timer.unref();

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this._pending.set(id, { resolve, reject, timer, cleanup, browserId });
      try {
        activeEntry.conn.send({ id, type: 'command', method, params });
      } catch (err) {
        cleanup();
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._rejectAllPending('Bridge hub shutting down');
    for (const [, entry] of this._pendingHandoffs.entries()) {
      clearTimeout(entry.timer);
    }
    this._pendingHandoffs.clear();
    for (const conn of this._sidecarConns) {
      try {
        conn.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
      conn.socket?.destroy();
    }
    this._sidecarConns.clear();
    for (const conn of this._pendingAuthConns) {
      try {
        conn.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
      conn.socket?.destroy();
    }
    this._pendingAuthConns.clear();

    for (const entry of this._extensionConns.values()) {
      const sock = entry.conn.socket;
      try {
        entry.conn.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
      sock?.destroy();
    }
    this._extensionConns.clear();
    this._activeBrowserId = null;

    if (this._tcpServer) {
      this._tcpServer.closeAllConnections?.();
      await new Promise((resolve) => this._tcpServer.close(resolve));
      this._tcpServer = null;
    }
    if (this._ipcServer) {
      this._ipcServer.closeAllConnections?.();
      if (this._ipcServer.listening) {
        await new Promise((resolve) => this._ipcServer.close(resolve));
      }
      this._ipcServer = null;
    }
    let ownsSharedFiles = true;
    if (this.stateFilePath) {
      try {
        const current = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        ownsSharedFiles = current.pid === process.pid;
        if (ownsSharedFiles) {
          fs.unlinkSync(this.stateFilePath);
        }
      } catch {
        // ignore
      }
    }
    if (this.ipcSocketPath && ownsSharedFiles && !isNamedPipePath(this.ipcSocketPath)) {
      try {
        fs.unlinkSync(this.ipcSocketPath);
      } catch {
        // ignore
      }
    }
  }
}
