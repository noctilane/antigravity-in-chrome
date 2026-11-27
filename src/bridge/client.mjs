import fs from 'node:fs';
import http from 'node:http';

import { BridgeHub, getDefaultBridgePaths } from './hub.mjs';

function httpJsonRequest({
  socketPath,
  createConnection,
  host,
  port,
  path,
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 5000,
}) {
  return new Promise((resolve, reject) => {
    const endpoint = createConnection
      ? { createConnection }
      : socketPath
        ? { socketPath }
        : { hostname: host, port };
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      ...endpoint,
      path,
      method,
      headers: {
        Host: host || 'localhost',
        Connection: createConnection ? 'close' : undefined,
        ...(payload
          ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
          : {}),
        ...headers,
      },
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Bridge HTTP ${method} ${path} timed out`));
    }, timeoutMs);
    timer.unref?.();

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ statusCode: res.statusCode, data: parsed });
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    if (payload) req.write(payload);
    req.end();
  });
}

const CONNECT_FAILURE_CODES = new Set(['ECONNREFUSED', 'ENOENT', 'EADDRNOTAVAIL', 'EHOSTUNREACH']);

export class BridgeClient {
  constructor(options = {}) {
    const defaults = getDefaultBridgePaths();
    this.stateFilePath = options.stateFilePath ?? defaults.stateFilePath;
    this.hubOptions = {
      stateFilePath: this.stateFilePath,
      ipcSocketPath: options.ipcSocketPath !== undefined ? options.ipcSocketPath : defaults.ipcSocketPath,
      host: options.host,
      port: options.port,
      listenTcp: options.listenTcp ?? true,
      pairingKey: options.pairingKey,
      pairingKeyPath: options.pairingKeyPath,
      allowedExtensionIds: options.allowedExtensionIds,
      unref: options.unref ?? true,
    };
    this.waitForExtensionMs = options.waitForExtensionMs ?? 1500;
    this.createConnection = options.createConnection;
    this._ownedHub = null;
    this._remoteState = null;
    this._ensurePromise = null;
  }

  readExistingState() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
    } catch {
      return null;
    }
  }

  async _probeExistingHub(state) {
    if (!state) return false;
    try {
      const res = await httpJsonRequest({
        createConnection: this.createConnection,
        socketPath: state.ipcSocketPath,
        host: state.host,
        port: state.port,
        path: '/health',
        headers: { 'x-agy-bridge-token': state.token },
        timeoutMs: 1200,
      });
      return res.statusCode === 200 && res.data?.ok === true;
    } catch {
      return false;
    }
  }

  async ensureHub() {
    if (this._ownedHub) return { mode: 'in-process', state: this._ownedHub.getState() };
    if (this._ensurePromise) return this._ensurePromise;

    this._ensurePromise = (async () => {
      const existing = this.readExistingState();
      if (await this._probeExistingHub(existing)) {
        this._remoteState = existing;
        return { mode: 'remote', state: existing };
      }

      const hub = new BridgeHub(this.hubOptions);
      const state = await hub.start();
      this._ownedHub = hub;
      this._remoteState = null;
      return { mode: 'in-process', state };
    })();

    try {
      return await this._ensurePromise;
    } finally {
      this._ensurePromise = null;
    }
  }

  async callExtension(method, params = {}, { timeoutMs = 90_000 } = {}) {
    await this.ensureHub();

    if (this._ownedHub) {
      return this._ownedHub.callExtension(method, params, {
        timeoutMs,
        waitForExtensionMs: this.waitForExtensionMs,
      });
    }

    let state = this._remoteState;
    let rpcRes;
    try {
      rpcRes = await httpJsonRequest({
        createConnection: this.createConnection,
        socketPath: state.ipcSocketPath,
        host: state.host,
        port: state.port,
        path: '/rpc',
        method: 'POST',
        headers: { 'x-agy-bridge-token': state.token },
        body: { method, params, timeoutMs, waitForExtensionMs: this.waitForExtensionMs },
        timeoutMs: timeoutMs + 5000,
      });
    } catch (err) {
      // Only retry when the hub was unreachable (the command was never delivered). A timeout
      // or a reset after sending may mean it already ran: resending could click/submit twice.
      if (!CONNECT_FAILURE_CODES.has(err.code)) throw err;
      // Remote hub died; promote ourselves to hub owner and retry once
      this._remoteState = null;
      await this.ensureHub();
      if (this._ownedHub) {
        return this._ownedHub.callExtension(method, params, {
          timeoutMs,
          waitForExtensionMs: this.waitForExtensionMs,
        });
      }
      state = this._remoteState;
      rpcRes = await httpJsonRequest({
        createConnection: this.createConnection,
        socketPath: state.ipcSocketPath,
        host: state.host,
        port: state.port,
        path: '/rpc',
        method: 'POST',
        headers: { 'x-agy-bridge-token': state.token },
        body: { method, params, timeoutMs, waitForExtensionMs: this.waitForExtensionMs },
        timeoutMs: timeoutMs + 5000,
      });
    }

    if (!rpcRes.data?.ok) {
      throw new Error(rpcRes.data?.error || `Bridge RPC failed for "${method}"`);
    }
    return rpcRes.data.result;
  }

  async close() {
    if (this._ownedHub) {
      await this._ownedHub.close();
      this._ownedHub = null;
    }
  }
}
