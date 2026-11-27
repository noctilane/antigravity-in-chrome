import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from '../shared/constants.mjs';
import { upgradeToWebSocket } from '../shared/ws.mjs';

export function getDefaultBridgePaths() {
  const baseDir =
    process.env.AGY_CHROME_STATE_DIR || path.join(os.homedir(), '.antigravity-in-chrome');
  const stateFilePath = path.join(baseDir, 'bridge.json');
  const ipcSocketPath =
    process.platform === 'win32'
      ? null
      : path.join(os.tmpdir(), `agy-chrome-${process.getuid?.() ?? 'user'}.sock`);
  return { baseDir, stateFilePath, ipcSocketPath };
}

export class BridgeHub extends EventEmitter {
  constructor(options = {}) {
    super();
    const defaults = getDefaultBridgePaths();
    this.host = options.host ?? DEFAULT_BRIDGE_HOST;
    this.port = options.port ?? Number(process.env.AGY_CHROME_PORT || DEFAULT_BRIDGE_PORT);
    this.stateFilePath = options.stateFilePath ?? defaults.stateFilePath;
    this.ipcSocketPath = options.ipcSocketPath !== undefined ? options.ipcSocketPath : defaults.ipcSocketPath;
    this.listenTcp = options.listenTcp ?? true;
    this.token = options.token ?? crypto.randomBytes(24).toString('hex');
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
    const handler = (req, res) => this._handleHttp(req, res);
    const upgradeHandler = (req, socket, head) => this._handleUpgrade(req, socket, head);

    if (this.ipcSocketPath) {
      fs.mkdirSync(path.dirname(this.ipcSocketPath), { recursive: true });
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
    fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
    const tmpFile = `${this.stateFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(this.getState(), null, 2), { mode: 0o600 });
    fs.renameSync(tmpFile, this.stateFilePath);
  }

  _handleHttp(req, res) {
    if (req.method === 'GET' && req.url === '/health') {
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
      if (req.headers['x-agy-bridge-token'] !== this.token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
        return;
      }

      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const result = await this.callExtension(payload.method, payload.params, {
            timeoutMs: payload.timeoutMs,
            waitForExtensionMs: payload.waitForExtensionMs,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  _handleUpgrade(req, socket, head) {
    const conn = upgradeToWebSocket(req, socket, head, {
      verifyOrigin: (origin, upgradeReq) => {
        if (upgradeReq.headers['x-agy-bridge-token'] === this.token) return true;
        return origin.startsWith('chrome-extension://');
      },
    });
    if (!conn) return;

    const transport = req.headers['x-agy-role'] === 'native-host' ? 'native-messaging' : 'websocket';
    this._attachExtensionConnection(conn, {
      transport,
      origin: req.headers.origin || 'native-host',
    });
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
        this._extensionMeta = { ...this._extensionMeta, ...msg.meta };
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
    if (this.ipcSocketPath) {
      try {
        fs.unlinkSync(this.ipcSocketPath);
      } catch {
        // ignore
      }
    }
    if (this.stateFilePath) {
      try {
        const current = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        if (current.pid === process.pid) {
          fs.unlinkSync(this.stateFilePath);
        }
      } catch {
        // ignore
      }
    }
  }
}
