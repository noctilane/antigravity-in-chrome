import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { BridgeClient } from '../src/bridge/client.mjs';
import { startNativeMessagingBridge } from '../src/bridge/native-host.mjs';
import { McpServer } from '../src/mcp/server.mjs';
import { attachNativeStream } from '../src/shared/native-framing.mjs';
import { createExtensionRuntime } from '../extension/background/service-worker.js';
import { createInProcessConnector } from './helpers/inproc-net.mjs';

function makeJsonRpcClient(serverInput, serverOutput) {
  let nextId = 1;
  const pending = new Map();
  const received = [];
  let buf = '';
  serverOutput.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });
  return {
    received,
    sendRaw(obj) {
      serverInput.write(JSON.stringify(obj) + '\n');
    },
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, { resolve });
        serverInput.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    startRequest(method, params = {}) {
      const id = nextId++;
      serverInput.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return id;
    },
  };
}

test('MCP notifications/cancelled aborts in-flight bridge RPCs (owned & remote hub), sends cancel to extension, and suppresses response', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cancel-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  const pairingKeyPath = path.join(tmpDir, 'pairing.key');

  let hubServer = null;
  const createConnection = createInProcessConnector(() => hubServer);

  const client1 = new BridgeClient({
    stateFilePath,
    ipcSocketPath: null,
    listenTcp: false,
    pairingKeyPath,
    createConnection,
  });
  const serverIn = new PassThrough();
  const serverOut = new PassThrough();
  const mcp = new McpServer({ bridgeClient: client1, input: serverIn, output: serverOut }).start();
  const rpc = makeJsonRpcClient(serverIn, serverOut);

  let nativeBridge;
  let client2;
  let mcp2;
  try {
    await rpc.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    await client1.ensureHub();
    hubServer = client1._ownedHub._ipcServer;

    // Connect a fake extension via native host and record received cancel messages
    const extToHost = new PassThrough();
    const hostToExt = new PassThrough();
    const receivedByExt = [];
    const extChannel = attachNativeStream(hostToExt, extToHost, {
      onMessage(msg) {
        receivedByExt.push(msg);
        if (msg.type === 'command' && msg.method === 'tabs_context') {
          extChannel.send({ id: msg.id, result: { tabs: [{ tabId: 1 }] } });
        }
        // Intentionally never answer wait_for so we can cancel it in flight
      },
    });
    nativeBridge = await startNativeMessagingBridge({
      readable: extToHost,
      writable: hostToExt,
      clientOptions: {
        stateFilePath,
        ipcSocketPath: null,
        listenTcp: false,
        pairingKeyPath,
        createConnection,
      },
    });
    extChannel.send({ type: 'hello', meta: { browserId: 'br_cancel', browserName: 'Chrome' } });
    await new Promise((r) => setTimeout(r, 40));

    // 1. Owned hub: start long wait_for, then send notifications/cancelled
    const waitReqId = rpc.startRequest('tools/call', {
      name: 'wait_for',
      arguments: { tabId: 1, text: 'never-appears', timeout_ms: 30_000 },
    });
    await new Promise((r) => setTimeout(r, 40));
    const sentCmd = receivedByExt.find((m) => m.type === 'command' && m.method === 'wait_for');
    assert.ok(sentCmd, 'Extension should receive wait_for command');

    rpc.sendRaw({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: waitReqId, reason: 'User pressed stop' },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(
      receivedByExt.some((m) => m.type === 'cancel' && m.id === sentCmd.id),
      'Extension must receive { type: "cancel", id } for aborted command',
    );
    const pingRes = await rpc.request('ping');
    assert.deepEqual(pingRes.result, {});
    assert.equal(
      rpc.received.some((m) => m.id === waitReqId),
      false,
      'Cancelled JSON-RPC request must not emit a response',
    );

    // 2. Remote hub client (POST /rpc over IPC): aborting HTTP /rpc also propagates cancel to extension
    client2 = new BridgeClient({
      stateFilePath,
      ipcSocketPath: null,
      listenTcp: false,
      pairingKeyPath,
      createConnection,
    });
    const serverIn2 = new PassThrough();
    const serverOut2 = new PassThrough();
    mcp2 = new McpServer({ bridgeClient: client2, input: serverIn2, output: serverOut2 }).start();
    const rpc2 = makeJsonRpcClient(serverIn2, serverOut2);
    await rpc2.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });

    const beforeCount = receivedByExt.filter((m) => m.type === 'cancel').length;
    const remoteReqId = rpc2.startRequest('tools/call', {
      name: 'wait_for',
      arguments: { tabId: 1, text: 'remote-never', timeout_ms: 30_000 },
    });
    await new Promise((r) => setTimeout(r, 50));
    const remoteCmd = receivedByExt.filter((m) => m.type === 'command' && m.method === 'wait_for')[1];
    assert.ok(remoteCmd, 'Remote hub should forward second wait_for');

    rpc2.sendRaw({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: remoteReqId },
    });
    await new Promise((r) => setTimeout(r, 60));

    assert.ok(
      receivedByExt.filter((m) => m.type === 'cancel').length > beforeCount,
      'Remote /rpc disconnect must propagate cancel to extension',
    );
    assert.ok(receivedByExt.some((m) => m.type === 'cancel' && m.id === remoteCmd.id));
    assert.equal(rpc2.received.some((m) => m.id === remoteReqId), false);

    // 3. Local computer(wait) and execute_code worker both cancel immediately
    const startedAt = Date.now();
    const sleepReqId = rpc.startRequest('tools/call', {
      name: 'computer',
      arguments: { tabId: 1, action: 'wait', duration: 30 },
    });
    const codeReqId = rpc.startRequest('tools/call', {
      name: 'execute_code',
      arguments: { code: 'await sleep(25000); return 1;' },
    });
    await new Promise((r) => setTimeout(r, 80));
    rpc.sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: sleepReqId } });
    rpc.sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: codeReqId } });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(Date.now() - startedAt < 2000, 'Cancellation should finish promptly');
    assert.equal(rpc.received.some((m) => m.id === sleepReqId), false);
    assert.equal(rpc.received.some((m) => m.id === codeReqId), false);
    assert.equal(mcp._inFlight.size, 0);
  } finally {
    await nativeBridge?.shutdown();
    await mcp2?.close();
    await mcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Extension cancels wait_for, downloads(wait), request_user_action overlay, and pending approvals immediately on AbortSignal / bridge cancel', async () => {
  const sentTabMessages = [];
  const tabs = new Map([[10, { id: 10, windowId: 1, groupId: 1, active: true, url: 'https://app.example.com/', title: 'App' }]]);
  const storageData = {};
  let nativePort = null;

  const chromeApi = {
    runtime: {
      id: 'ext-cancel-test',
      lastError: null,
      onMessage: { addListener() {} },
      sendMessage: async () => {},
      connectNative: () => {
        nativePort = {
          onMessage: { addListener: (fn) => (nativePort.deliver = fn) },
          onDisconnect: { addListener() {} },
          postMessage() {},
          disconnect() {},
        };
        return nativePort;
      },
    },
    storage: {
      local: {
        get: async () => ({ ...storageData }),
        set: async (obj) => Object.assign(storageData, obj),
      },
      session: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    tabs: {
      query: async () => [...tabs.values()],
      get: async (id) => tabs.get(id),
      update: async (id, props) => Object.assign(tabs.get(id), props),
      sendMessage: async (tabId, msg) => {
        sentTabMessages.push({ tabId, msg });
        if (msg?.type === 'agy:overlay-prompt') return { ok: true };
        return { ok: true };
      },
      onCreated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
    },
    tabGroups: {
      query: async () => [{ id: 1, title: 'Antigravity', color: 'blue', windowId: 1 }],
      update: async () => ({}),
    },
    windows: { update: async () => ({}) },
    scripting: {
      executeScript: async () => [{ frameId: 0, result: { ok: false, hasText: false, goneOk: true, hasSel: true } }],
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    downloads: {
      search: async () => [],
      onCreated: { addListener() {} },
      onChanged: { addListener() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };

  const rt = createExtensionRuntime({ chromeApi });
  await rt.init();

  // 1. wait_for wakes and rejects promptly on AbortSignal
  const waitAc = new AbortController();
  const waitStart = Date.now();
  const waitP = rt.dispatchCommand(
    'wait_for',
    { tabId: 10, text: 'never', timeout_ms: 10_000, poll_ms: 500 },
    { signal: waitAc.signal },
  );
  setTimeout(() => waitAc.abort(), 30);
  await assert.rejects(() => waitP, /Cancelled during wait_for/);
  assert.ok(Date.now() - waitStart < 400);

  // 2. downloads(wait) wakes and rejects promptly on AbortSignal
  const dlAc = new AbortController();
  const dlStart = Date.now();
  const dlP = rt.dispatchCommand('downloads', { action: 'wait', timeout_ms: 30_000 }, { signal: dlAc.signal });
  setTimeout(() => dlAc.abort(), 30);
  await assert.rejects(() => dlP, /Cancelled during downloads wait/);
  assert.ok(Date.now() - dlStart < 400);

  // 3. request_user_action resolves cancelled and clears the overlay prompt card
  sentTabMessages.length = 0;
  const uaAc = new AbortController();
  const uaP = rt.dispatchCommand(
    'request_user_action',
    { tabId: 10, message: 'Complete 2FA', timeout_ms: 60_000 },
    { signal: uaAc.signal },
  );
  await new Promise((r) => setTimeout(r, 30));
  uaAc.abort();
  await assert.rejects(() => uaP, /Cancelled during request_user_action/);
  assert.ok(
    sentTabMessages.some((m) => m.tabId === 10 && m.msg?.type === 'agy:overlay-prompt-clear'),
    'Cancelling request_user_action must clear the overlay card',
  );

  // 4. Bridge { type: 'cancel', id } aborts an in-flight command waiting for Side Panel approval and removes stale card
  await rt.permissions.setMode('ask');
  nativePort.deliver({ type: 'hello_ack' });
  nativePort.deliver({ id: 'cmd_99', type: 'command', method: 'navigate', params: { tabId: 10, url: 'https://other.example' } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(rt.permissions.listPending().length, 1);

  nativePort.deliver({ type: 'cancel', id: 'cmd_99' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(rt.permissions.listPending().length, 0, 'Stale approval card must be removed on cancel');
});
