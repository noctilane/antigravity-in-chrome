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

export function getDefaultIpcSocketPath(baseDir, { platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') return null;
  const legacy = path.join(os.tmpdir(), `agy-chrome-${process.getuid?.() ?? 'user'}.sock`);
  // macOS tmpdir is already a per-user 0700 directory. On Linux /tmp is shared, so prefer a
  // private 0700 directory to avoid the window between listen() and chmod().
  if (platform !== 'linux') return legacy;
  const candidates = [
    env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, 'antigravity-in-chrome', 'hub.sock') : null,
    path.join(baseDir, 'hub.sock'),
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
    this._extensionConn = null;
    this._extensionMeta = null;
    this._nextReqId = 1;
    this._pending = new Map();
    this._startedAt = Date.now();
    this._closed = false;
  }

  get isExtensionConnected() {
    return Boolean(this._extensionConn && this._extensionConn.readyState === 1);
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
      ensurePrivateDir(path.dirname(this.ipcSocketPath));
      try {
        fs.unlinkSync(this.ipcSocketPath);
      } catch {
        // ignore missing socket file
      }
      this._ipcServer = http.createServer(handler);
      this._ipcServer.on('upgrade', upgradeHandler);
      await new Promise((resolve, reject) => {
        this._ipcServer.once('error', reject);
        this._ipcServer.listen(this.ipcSocketPath, () => {
          try {
            fs.chmodSync(this.ipcSocketPath, 0o600);
          } catch {
            // ignore chmod failure on unsupported filesystems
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
      if (this.isExtensionConnected) {
        this._extensionConn.ping('hb');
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
        extensionMeta: this._extensionMeta,
        uptimeMs: Date.now() - this._startedAt,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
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
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const result = await this.callExtension(payload.method, payload.params, {
            timeoutMs: payload.timeoutMs,
            waitForExtensionMs: payload.waitForExtensionMs,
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

    const isNativeHost = this._isNativeHostToken(req);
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
    if (this._extensionConn && this._extensionConn !== conn) {
      // Prefer native-messaging or newer connection cleanly
      try {
        this._extensionConn.close(1000, 'Replaced by newer extension connection');
      } catch {
        // ignore
      }
    }

    this._extensionConn = conn;
    this._extensionMeta = { ...meta, connectedAt: Date.now() };
    this.emit('extension:connected', this._extensionMeta);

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
          this._extensionMeta = { ...this._extensionMeta, extensionVersion: version };
        }
        conn.send({ type: 'hello_ack', serverPid: process.pid });
        return;
      }

      if (msg.type === 'ping') {
        conn.send({ type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.id !== undefined && this._pending.has(msg.id)) {
        const entry = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(typeof msg.error === 'string' ? msg.error : msg.error.message || 'Extension error'));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    conn.on('close', () => {
      if (this._extensionConn === conn) {
        this._extensionConn = null;
        this._rejectAllPending('Chrome extension disconnected during command execution');
        this.emit('extension:disconnected');
      }
    });
  }

  _rejectAllPending(reason) {
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this._pending.delete(id);
    }
  }

  async waitForExtension(timeoutMs = 1500) {
    if (this.isExtensionConnected) return true;
    if (timeoutMs <= 0) return false;
    return new Promise((resolve) => {
      const onConn = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.off('extension:connected', onConn);
        resolve(this.isExtensionConnected);
      }, timeoutMs);
      if (this.unrefTimers) timer.unref();
      this.once('extension:connected', onConn);
    });
  }

  async callExtension(method, params = {}, { timeoutMs, waitForExtensionMs = 1500 } = {}) {
    if (!this.isExtensionConnected) {
      const connected = await this.waitForExtension(waitForExtensionMs);
      if (!connected) {
        throw new Error(
          'Antigravity in Chrome extension is not connected. Open Chrome with the Antigravity extension enabled (or click Reconnect in the Antigravity Side Panel).',
        );
      }
    }

    const id = `req_${this._nextReqId++}`;
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`Timed out waiting for Chrome extension response to "${method}" (${effectiveTimeout}ms)`));
      }, effectiveTimeout);
      if (this.unrefTimers) timer.unref();

      this._pending.set(id, { resolve, reject, timer });
      try {
        this._extensionConn.send({ id, type: 'command', method, params });
      } catch (err) {
        clearTimeout(timer);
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
    for (const conn of this._pendingAuthConns) {
      try {
        conn.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
      conn.socket?.destroy();
    }
    this._pendingAuthConns.clear();

    if (this._extensionConn) {
      const sock = this._extensionConn.socket;
      try {
        this._extensionConn.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
      sock?.destroy();
      this._extensionConn = null;
    }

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
    if (this.ipcSocketPath && ownsSharedFiles) {
      try {
        fs.unlinkSync(this.ipcSocketPath);
      } catch {
        // ignore
      }
    }
  }
}
