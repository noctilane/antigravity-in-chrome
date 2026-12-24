import fs from 'node:fs';
import http from 'node:http';

import { isExtensionNotConnectedError, launchChromeBrowser } from './browser-launcher.mjs';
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
  signal,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error(`Bridge HTTP ${method} ${path} cancelled`);
      err.code = 'ABORT_ERR';
      reject(err);
      return;
    }
    const endpoint = createConnection
      ? { createConnection }
      : socketPath
        ? { socketPath }
        : { hostname: host, port };
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      ...endpoint,
      ...(createConnection ? {} : { agent: false }),
      path,
      method,
      headers: {
        Host: host || 'localhost',
        Connection: 'close',
        ...(payload
          ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
          : {}),
        ...headers,
      },
    });

    const onAbort = () => {
      const err = new Error(`Bridge HTTP ${method} ${path} cancelled`);
      err.code = 'ABORT_ERR';
      req.destroy(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      req.destroy(new Error(`Bridge HTTP ${method} ${path} timed out`));
    }, timeoutMs);
    timer.unref?.();

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        cleanup();
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ statusCode: res.statusCode, data: parsed });
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on('error', (err) => {
      cleanup();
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
    this.autoLaunchBrowser = options.autoLaunchBrowser ?? false;
    this.browserLaunchTimeoutMs = options.browserLaunchTimeoutMs ?? 15_000;
    this.launchBrowser = options.launchBrowser ?? launchChromeBrowser;
    this.createConnection = options.createConnection;
    this._ownedHub = null;
    this._remoteState = null;
    this._ensurePromise = null;
    this._launchPromise = null;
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
    if (this._remoteState) return { mode: 'remote', state: this._remoteState };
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

  async _ensureBrowserLaunched() {
    if (!this._launchPromise) {
      this._launchPromise = Promise.resolve()
        .then(() => this.launchBrowser())
        .finally(() => {
          this._launchPromise = null;
        });
    }
    return this._launchPromise;
  }

  async _maybeAdoptRemoteHub() {
    if (!this._ownedHub || this._ownedHub.isExtensionConnected) return false;
    const existing = this.readExistingState();
    if (!existing || existing.pid === process.pid) return false;
    if (!(await this._probeExistingHub(existing))) return false;
    const staleHub = this._ownedHub;
    this._ownedHub = null;
    this._remoteState = existing;
    await staleHub.close().catch(() => {});
    return true;
  }

  async _callHub(method, params, { timeoutMs, waitForExtensionMs, signal } = {}) {
    if (signal?.aborted) {
      throw new Error(`Bridge RPC "${method}" cancelled`);
    }
    await this.ensureHub();
    await this._maybeAdoptRemoteHub();
    if (signal?.aborted) {
      throw new Error(`Bridge RPC "${method}" cancelled`);
    }

    if (this._ownedHub) {
      return this._ownedHub.callExtension(method, params, {
        timeoutMs,
        waitForExtensionMs,
        signal,
      });
    }

    const rpcHttpTimeoutMs = timeoutMs + waitForExtensionMs + 5000;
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
        body: { method, params, timeoutMs, waitForExtensionMs },
        timeoutMs: rpcHttpTimeoutMs,
        signal,
      });
      // Hub restarted on the same socket with a rotated token: refresh state and retry once
      if (rpcRes.statusCode === 401 && !signal?.aborted) {
        this._remoteState = null;
        await this.ensureHub();
        if (this._ownedHub) {
          return this._ownedHub.callExtension(method, params, {
            timeoutMs,
            waitForExtensionMs,
            signal,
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
          body: { method, params, timeoutMs, waitForExtensionMs },
          timeoutMs: rpcHttpTimeoutMs,
          signal,
        });
      }
    } catch (err) {
      // Only retry when the hub was unreachable (the command was never delivered). A timeout
      // or a reset after sending may mean it already ran: resending could click/submit twice.
      if (signal?.aborted || !CONNECT_FAILURE_CODES.has(err.code)) throw err;
      // Remote hub died; promote ourselves to hub owner and retry once
      this._remoteState = null;
      await this.ensureHub();
      if (this._ownedHub) {
        return this._ownedHub.callExtension(method, params, {
          timeoutMs,
          waitForExtensionMs,
          signal,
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
        body: { method, params, timeoutMs, waitForExtensionMs },
        timeoutMs: rpcHttpTimeoutMs,
        signal,
      });
      // Hub restarted on the same socket with a rotated token: refresh state and retry once
      if (rpcRes.statusCode === 401 && !signal?.aborted) {
        this._remoteState = null;
        await this.ensureHub();
        if (this._ownedHub) {
          return this._ownedHub.callExtension(method, params, {
            timeoutMs,
            waitForExtensionMs,
            signal,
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
          body: { method, params, timeoutMs, waitForExtensionMs },
          timeoutMs: rpcHttpTimeoutMs,
          signal,
        });
      }
    }

    if (!rpcRes.data?.ok) {
      throw new Error(rpcRes.data?.error || `Bridge RPC failed for "${method}"`);
    }
    return rpcRes.data.result;
  }

  async callExtension(
    method,
    params = {},
    { timeoutMs = 90_000, waitForExtensionMs = this.waitForExtensionMs, autoLaunch = this.autoLaunchBrowser, signal } = {},
  ) {
    try {
      return await this._callHub(method, params, {
        timeoutMs,
        waitForExtensionMs,
        signal,
      });
    } catch (err) {
      if (signal?.aborted || !autoLaunch || !isExtensionNotConnectedError(err)) {
        throw err;
      }
      try {
        await this._ensureBrowserLaunched();
      } catch (launchErr) {
        throw new Error(`${err.message} (auto-launch failed: ${launchErr.message})`);
      }
      return this._callHub(method, params, {
        timeoutMs,
        waitForExtensionMs: this.browserLaunchTimeoutMs,
        signal,
      });
    }
  }

  async listBrowsers({ timeoutMs = 5000 } = {}) {
    await this.ensureHub();
    await this._maybeAdoptRemoteHub();
    if (this._ownedHub) {
      return this._ownedHub.listBrowsers();
    }
    const state = this._remoteState;
    const res = await httpJsonRequest({
      createConnection: this.createConnection,
      socketPath: state.ipcSocketPath,
      host: state.host,
      port: state.port,
      path: '/browsers',
      method: 'GET',
      headers: { 'x-agy-bridge-token': state.token },
      timeoutMs,
    });
    if (!res.data?.ok) {
      throw new Error(res.data?.error || 'Failed to list connected browsers');
    }
    return res.data.browsers;
  }

  async switchBrowser(browserId, { timeoutMs = 5000 } = {}) {
    await this.ensureHub();
    await this._maybeAdoptRemoteHub();
    if (this._ownedHub) {
      return this._ownedHub.switchBrowser(browserId);
    }
    const state = this._remoteState;
    const res = await httpJsonRequest({
      createConnection: this.createConnection,
      socketPath: state.ipcSocketPath,
      host: state.host,
      port: state.port,
      path: '/switch',
      method: 'POST',
      headers: { 'x-agy-bridge-token': state.token },
      body: { browserId },
      timeoutMs,
    });
    if (!res.data?.ok) {
      throw new Error(res.data?.error || `Failed to switch browser to "${browserId}"`);
    }
    return res.data.result;
  }

  async close() {
    if (this._ownedHub) {
      await this._ownedHub.close();
      this._ownedHub = null;
    }
  }
}
