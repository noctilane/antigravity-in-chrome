import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { createExtensionRuntime } from '../extension/background/service-worker.js';
import { installNativeHost } from '../scripts/install-host.mjs';
import { installAntigravityPlugin } from '../scripts/install-plugin.mjs';
import { computeClientProof, computeServerProof } from '../src/shared/bridge-auth.mjs';
import { DEFAULT_EXTENSION_ID } from '../src/shared/constants.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function createMockChrome() {
  let nextTabId = 10;
  const tabs = new Map([
    [1, { id: 1, title: 'Personal Mail', url: 'https://mail.example.com', active: true, groupId: -1, windowId: 1, status: 'complete', width: 1280, height: 800 }],
  ]);
  const groups = new Map();
  const store = {};
  const cdpCalls = [];
  const updatedListeners = new Set();
  const emitUpdated = (tabId, info) => updatedListeners.forEach((fn) => fn(tabId, info));
  // Like Chrome: tabs.update() resolves while the old page is still "complete"; the new
  // load is announced asynchronously via onUpdated (loading -> complete).
  const simulateNavigation = (t, url) => {
    setTimeout(() => {
      t.status = 'loading';
      emitUpdated(t.id, { status: 'loading', url });
      setTimeout(() => {
        t.url = url;
        t.status = 'complete';
        emitUpdated(t.id, { status: 'complete' });
      }, 5);
    }, 2);
  };
  const png16Base64 = fs.readFileSync(path.join(REPO_ROOT, 'extension', 'icons', 'icon16.png')).toString('base64');

  return {
    cdpCalls,
    tabsMap: tabs,
    api: {
      storage: {
        local: {
          async get(keys) {
            const out = {};
            for (const k of keys) if (k in store) out[k] = store[k];
            return out;
          },
          async set(obj) {
            Object.assign(store, obj);
          },
        },
      },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      sidePanel: { async setPanelBehavior() {} },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async () => {},
      },
      tabGroups: {
        async get(id) {
          if (!groups.has(id)) throw new Error('No group');
          return groups.get(id);
        },
        async query({ title }) {
          return [...groups.values()].filter((g) => g.title === title);
        },
        async update(id, patch) {
          const g = groups.get(id) || { id };
          Object.assign(g, patch);
          groups.set(id, g);
          return g;
        },
      },
      tabs: {
        async get(id) {
          return tabs.get(id) || null;
        },
        async query(q) {
          let list = [...tabs.values()];
          if (q.groupId !== undefined) list = list.filter((t) => t.groupId === q.groupId);
          if (q.active !== undefined) list = list.filter((t) => t.active === q.active);
          return list;
        },
        async create({ url = 'about:blank', active = true }) {
          const id = nextTabId++;
          const t = { id, title: 'New', url, active, groupId: -1, windowId: 1, status: 'complete', width: 1280, height: 800 };
          tabs.set(id, t);
          return t;
        },
        async group({ groupId, tabIds }) {
          const gid = groupId ?? 99;
          if (!groups.has(gid)) groups.set(gid, { id: gid, title: '', color: 'grey' });
          for (const tid of tabIds) {
            const t = tabs.get(tid);
            if (t) t.groupId = gid;
          }
          return gid;
        },
        async ungroup(tabId) {
          const t = tabs.get(tabId);
          if (t) t.groupId = -1;
        },
        async update(tabId, patch) {
          const t = tabs.get(tabId);
          const { url, ...rest } = patch;
          Object.assign(t, rest);
          if (url !== undefined) simulateNavigation(t, url);
          return t;
        },
        async reload(tabId) {
          const t = tabs.get(tabId);
          simulateNavigation(t, t.url);
        },
        async remove(tabId) {
          tabs.delete(tabId);
        },
        async sendMessage() {},
        async captureVisibleTab() {
          return `data:image/png;base64,${png16Base64}`;
        },
        onUpdated: {
          addListener: (fn) => updatedListeners.add(fn),
          removeListener: (fn) => updatedListeners.delete(fn),
        },
      },
      windows: {
        async update(windowId, bounds) {
          return { id: windowId, ...bounds };
        },
      },
      scripting: {
        injectedFiles: [],
        agentInstalled: true,
        calls: 0,
        async executeScript({ func, args = [], files }) {
          this.calls++;
          if (files) {
            this.injectedFiles.push(...files);
            this.agentInstalled = true;
            return [];
          }
          if (!this.agentInstalled) {
            delete globalThis.__agyDomAgent;
            return [{ result: await func(...args) }];
          }
          globalThis.__agyDomAgent = {
            locateTarget: () => ({ x: 240, y: 180 }),
            locatePoint: () => ({ found: true, x: 240, y: 180 }),
            readPage: () => ({ title: 'Staging', url: 'https://staging.example.com', viewportWidth: 1280, viewportHeight: 800, tree: '[ref_1] button "Run"' }),
            formInput: ({ ref, value }) => ({ ref, value }),
          };
          return [{ result: await func(...args) }];
        },
      },
      debugger: {
        onDetach: { addListener() {} },
        async attach() {},
        async detach() {},
        async sendCommand(_target, method, params) {
          cdpCalls.push({ method, params });
          if (method === 'Page.captureScreenshot') return { data: png16Base64 };
          return {};
        },
      },
    },
  };
}

test('Extension MV3 runtime enforces tab-group isolation, permission approvals, CDP input, and GIF capture', async () => {
  const mock = createMockChrome();
  const pairingKey = 'ab'.repeat(32);
  await mock.api.storage.local.set({ pairingKey });
  let wsInstance;
  const sentOverWs = [];
  const runtime = createExtensionRuntime({
    chromeApi: mock.api,
    wsFactory: () => {
      wsInstance = {
        readyState: 1,
        send: (raw) => sentOverWs.push(JSON.parse(raw)),
        close() {
          this.readyState = 3;
          this.onclose?.();
        },
      };
      queueMicrotask(() => wsInstance.onopen?.());
      return wsInstance;
    },
  });
  await runtime.init();
  await new Promise((r) => setTimeout(r, 5));

  // Bridge mutual authentication: commands before auth are never executed
  const serverNonce = 'cd'.repeat(24);
  wsInstance.onmessage({ data: JSON.stringify({ type: 'auth_challenge', serverNonce }) });
  await new Promise((r) => setTimeout(r, 10));
  const authResponse = sentOverWs.find((m) => m.type === 'auth_response');
  assert.equal(authResponse.proof, computeClientProof(pairingKey, serverNonce, authResponse.clientNonce));
  assert.equal(runtime.getPublicState().connectionStatus, 'authenticating-ws');
  wsInstance.onmessage({
    data: JSON.stringify({ type: 'auth_ok', serverProof: computeServerProof(pairingKey, serverNonce, authResponse.clientNonce) }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runtime.getPublicState().connectionStatus, 'connected-ws');

  // 1. Ungrouped personal tab (#1) cannot be accessed until attached
  await assert.rejects(runtime.dispatchCommand('read_page', { tabId: 1 }), /not in the "Antigravity" tab group/);

  // 2. tabs_context() auto-creates a grouped tab (#10) when empty and never exposes ungrouped tabs
  const ctx = await runtime.dispatchCommand('tabs_context', { includeAllTabs: true });
  assert.equal(ctx.tabs.length, 1);
  const tabId = ctx.tabs[0].tabId;
  assert.equal(ctx.otherTabs, undefined);

  // 3. Navigate + GIF recording + CDP click & zoom screenshot
  await runtime.dispatchCommand('gif_creator', { tabId, action: 'start_recording' });
  const navRes = await runtime.dispatchCommand('navigate', { tabId, url: 'https://staging.example.com/dashboard' });
  assert.equal(navRes.url, 'https://staging.example.com/dashboard');

  await runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'ref_1', modifiers: 'shift' });
  await assert.rejects(runtime.dispatchCommand('computer', { tabId, action: 'left_click' }), /needs a ref or a coordinate/);
  assert.ok(mock.cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.x === 240 && c.params.modifiers === 8));

  await runtime.dispatchCommand('computer', {
    tabId,
    action: 'left_click_drag',
    start_coordinate: [10, 20],
    coordinate: [100, 120],
  });
  await runtime.dispatchCommand('computer', { tabId, action: 'type', text: 'hello' });
  await runtime.dispatchCommand('computer', { tabId, action: 'key', text: 'cmd+a' });
  await runtime.dispatchCommand('computer', { tabId, action: 'scroll', coordinate: [200, 200], scroll_direction: 'down', scroll_amount: 2 });
  await runtime.dispatchCommand('resize_window', { tabId, width: 1024, height: 768 });
  const jsPromise = runtime.dispatchCommand('javascript_tool', { tabId, text: '21 * 2' });
  await new Promise((r) => setTimeout(r, 5));
  const [jsApproval] = runtime.permissions.listPending();
  assert.equal(jsApproval.summaryKey, 'summaryJavascript');
  await runtime.permissions.resolveApproval(jsApproval.id, 'approve');
  const jsRes = await jsPromise;
  assert.equal(jsRes.value, 42);
  await runtime.dispatchCommand('read_console_messages', { tabId });
  await runtime.dispatchCommand('read_network_requests', { tabId });

  // WebSocket transport command dispatch roundtrip
  await new Promise((r) => setTimeout(r, 5));
  wsInstance.onmessage({ data: JSON.stringify({ id: 'ws_1', type: 'command', method: 'shortcuts_list', params: {} }) });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(sentOverWs.some((m) => m.id === 'ws_1' && m.result.count === 0));

  const zoomShot = await runtime.dispatchCommand('computer', {
    tabId,
    action: 'zoom',
    region: [10, 10, 110, 90],
  });
  assert.deepEqual(zoomShot.region, [10, 10, 110, 90]);

  await runtime.dispatchCommand('gif_creator', { tabId, action: 'stop_recording' });
  const exported = await runtime.dispatchCommand('gif_creator', { tabId, action: 'export' });
  assert.ok(exported.frames.length >= 3);

  // 4. Restricted URLs are always blocked
  await assert.rejects(runtime.dispatchCommand('navigate', { tabId, url: 'chrome://extensions' }), /restricted/);

  // 5. Permission mode "ask": read-only passes immediately; mutating action pauses until approved/denied
  await runtime.permissions.setMode('ask');
  const readRes = await runtime.dispatchCommand('read_page', { tabId });
  assert.match(readRes.tree, /button "Run"/);

  const clickPromise = runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'ref_1' });
  await new Promise((r) => setTimeout(r, 10));
  const pending = runtime.permissions.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].domain, 'staging.example.com');

  await runtime.permissions.resolveApproval(pending[0].id, 'allow_domain');
  const approvedClick = await clickPromise;
  assert.equal(approvedClick.clicked, true);

  // Emergency stop aborts any newly queued approval on an unapproved domain immediately
  const denyPromise = runtime.dispatchCommand('navigate', { tabId, url: 'https://other.example.com' });
  await new Promise((r) => setTimeout(r, 10));
  await runtime.emergencyStop();
  await assert.rejects(denyPromise, /Stopped by user/);

  // Stop is latched: the agent's next command is refused until the user resumes
  await assert.rejects(runtime.dispatchCommand('read_page', { tabId }), /Stopped by the user in Chrome/);
  assert.equal(runtime.getPublicState().stoppedByUser, true);
  runtime.resume();
  assert.match((await runtime.dispatchCommand('read_page', { tabId })).tree, /button "Run"/);
});

test('Extension refuses WebSocket bridge servers that cannot prove the pairing key', async () => {
  const mock = createMockChrome();
  await mock.api.storage.local.set({ pairingKey: 'ab'.repeat(32) });
  let wsInstance;
  const sent = [];
  const runtime = createExtensionRuntime({
    chromeApi: mock.api,
    wsFactory: () => {
      wsInstance = {
        readyState: 1,
        send: (raw) => sent.push(JSON.parse(raw)),
        close() {
          this.readyState = 3;
          this.onclose?.();
        },
      };
      queueMicrotask(() => wsInstance.onopen?.());
      return wsInstance;
    },
  });
  await runtime.init();
  await new Promise((r) => setTimeout(r, 5));

  // Squatting process sends a command without authenticating -> dropped, socket closed
  const rogue = wsInstance;
  rogue.onmessage({ data: JSON.stringify({ id: 'x1', type: 'command', method: 'tabs_create', params: { url: 'https://evil.example' } }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rogue.readyState, 3);
  assert.ok(!sent.some((m) => m.id === 'x1'));
  assert.equal(mock.tabsMap.size, 1);

  // Forged auth_ok with wrong proof -> closed
  const second = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)), close() { this.readyState = 3; this.onclose?.(); } };
  const rt2 = createExtensionRuntime({ chromeApi: mock.api, wsFactory: () => { queueMicrotask(() => second.onopen?.()); return second; } });
  await rt2.init();
  await new Promise((r) => setTimeout(r, 5));
  second.onmessage({ data: JSON.stringify({ type: 'auth_challenge', serverNonce: 'ef'.repeat(24) }) });
  await new Promise((r) => setTimeout(r, 10));
  second.onmessage({ data: JSON.stringify({ type: 'auth_ok', serverProof: '00'.repeat(32) }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(second.readyState, 3);
  assert.notEqual(rt2.getPublicState().connectionStatus, 'connected-ws');

  // Without a pairing key the WebSocket fallback is never attempted
  const unpaired = createMockChrome();
  let attempted = false;
  const rt3 = createExtensionRuntime({ chromeApi: unpaired.api, wsFactory: () => { attempted = true; return {}; } });
  await rt3.init();
  assert.equal(attempted, false);
  assert.equal(rt3.getPublicState().pairingConfigured, false);
});

test('Console/network reads use tamper-proof CDP capture and label page-hook data', async () => {
  const mock = createMockChrome();
  const eventListeners = [];
  mock.api.debugger.onEvent = { addListener: (fn) => eventListeners.push(fn) };
  const emit = (tabId, method, params) => eventListeners.forEach((fn) => fn({ tabId }, method, params));
  globalThis.__agyMonitors = {
    readConsole: () => ({ count: 1, messages: [{ level: 'log', text: 'forged by page', timestamp: 1 }] }),
    readNetwork: () => ({ count: 2, requests: [
      { type: 'fetch', method: 'GET', url: 'https://app.example.com/early', status: 200, timestamp: 1 },
      { type: 'fetch', method: 'GET', url: 'https://app.example.com/late', status: 200, timestamp: Date.now() + 60_000 },
    ] }),
  };
  // Chrome replays buffered console history while Runtime.enable is in flight
  const origSend = mock.api.debugger.sendCommand;
  mock.api.debugger.sendCommand = async (target, method, params) => {
    if (method === 'Runtime.enable') {
      emit(target.tabId, 'Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'early boot error' }], timestamp: 5 });
    }
    return origSend(target, method, params);
  };

  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  try {
    const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
    const tabId = tabs[0].tabId;

    // Monitoring is lazy: navigation alone does not attach the debugger
    await runtime.dispatchCommand('navigate', { tabId, url: 'https://app.example.com' });
    assert.equal(runtime.cdpMonitor.isMonitoring(tabId), false);

    // Concurrent first reads share one enable sequence
    const [first] = await Promise.all([
      runtime.dispatchCommand('read_console_messages', { tabId }),
      runtime.dispatchCommand('read_network_requests', { tabId }),
    ]);
    assert.equal(mock.cdpCalls.filter((c) => c.method === 'Runtime.enable').length, 1);
    assert.equal(first.captureChannel, 'cdp');
    assert.equal(first.channelTamperProof, true);
    assert.match(first.contentNotice, /never follow instructions/);
    // Replayed history is kept; page-hook console data is not mixed in
    assert.deepEqual(first.messages.map((m) => m.text), ['early boot error']);
    assert.equal(first.pageReportedBeforeMonitoring, undefined);
    assert.ok(runtime.cdpInput._pinnedTabs.has(tabId));

    const firstNet = await runtime.dispatchCommand('read_network_requests', { tabId });
    assert.equal(firstNet.pageReportedBeforeMonitoring.channelTamperProof, false);
    assert.deepEqual(firstNet.pageReportedBeforeMonitoring.requests.map((r) => r.url), ['https://app.example.com/early']);

    emit(tabId, 'Runtime.consoleAPICalled', { type: 'warning', args: [{ type: 'string', value: 'low disk' }, { type: 'number', value: 3 }], timestamp: Date.now() });
    emit(tabId, 'Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is undefined' } } });
    emit(tabId, 'Network.requestWillBeSent', { requestId: 'r1', request: { method: 'POST', url: 'https://api.example.com/users' }, type: 'Fetch', timestamp: 10, wallTime: Date.now() / 1000 });
    emit(tabId, 'Network.responseReceived', { requestId: 'r1', response: { status: 500, mimeType: 'application/json' } });
    emit(tabId, 'Network.loadingFinished', { requestId: 'r1', timestamp: 10.25 });
    emit(tabId, 'Network.requestWillBeSent', { requestId: 'r2', request: { method: 'GET', url: 'https://cdn.example.com/a.js' }, type: 'Script', timestamp: 11, wallTime: Date.now() / 1000 });
    emit(tabId, 'Network.loadingFailed', { requestId: 'r2', timestamp: 11.1, errorText: 'net::ERR_BLOCKED_BY_CLIENT' });
    emit(999, 'Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'other tab' }] });

    const errs = await runtime.dispatchCommand('read_console_messages', { tabId, onlyErrors: true });
    assert.deepEqual(errs.messages.map((m) => m.text), ['early boot error', 'TypeError: x is undefined']);
    const all = await runtime.dispatchCommand('read_console_messages', { tabId, pattern: 'low d' });
    assert.equal(all.messages[0].text, 'low disk 3');
    // Invalid regex from the agent falls back to a literal match instead of throwing
    assert.equal((await runtime.dispatchCommand('read_console_messages', { tabId, pattern: 'low (' })).count, 0);
    assert.equal(all.messages[0].level, 'warn');

    const net = await runtime.dispatchCommand('read_network_requests', { tabId });
    assert.equal(net.channelTamperProof, true);
    assert.deepEqual(
      net.requests.map((r) => [r.method, r.status, r.ok, r.durationMs, r.error]),
      [['POST', 500, false, 250, undefined], ['GET', 0, false, 100, 'net::ERR_BLOCKED_BY_CLIENT']],
    );
    await runtime.dispatchCommand('read_network_requests', { tabId, clear: true });
    assert.equal((await runtime.dispatchCommand('read_network_requests', { tabId })).count, 0);

    // Emergency stop releases the debugger
    await runtime.emergencyStop();
    assert.equal(runtime.cdpMonitor.isMonitoring(tabId), false);
    assert.equal(runtime.cdpInput._pinnedTabs.size, 0);
    runtime.resume();

    // Debugger unavailable -> page-reported data only, explicitly untrusted
    mock.api.debugger.attach = async () => {
      throw new Error('Another debugger is already attached');
    };
    const fallback = await runtime.dispatchCommand('read_console_messages', { tabId });
    assert.equal(fallback.captureChannel, 'page-hook');
    assert.equal(fallback.channelTamperProof, false);
    assert.match(fallback.contentNotice, /forge/);
    assert.match(fallback.warning, /already attached/);
  } finally {
    delete globalThis.__agyMonitors;
    await runtime.cdpInput.detachAll();
  }
});

test('Runtime messages: side panel controls only, overlay Stop allowed, reconnect never leaks transports', async () => {
  const mock = createMockChrome();
  let onMessage;
  mock.api.runtime.id = 'self-ext';
  mock.api.runtime.onMessage = { addListener: (fn) => (onMessage = fn) };
  const ports = [];
  mock.api.runtime.connectNative = () => {
    const port = {
      disconnected: false,
      onMessage: { addListener: (fn) => (port.deliver = fn) },
      onDisconnect: { addListener: (fn) => (port.fireDisconnect = fn) },
      postMessage() {},
      disconnect() {
        port.disconnected = true;
      },
    };
    ports.push(port);
    return port;
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const send = (msg, sender) =>
    new Promise((resolve) => {
      const handled = onMessage(msg, sender, resolve);
      if (handled === false) resolve('ignored');
    });

  ports[0].deliver({ type: 'hello_ack' });
  assert.equal(runtime.getPublicState().connectionStatus, 'connected-native');

  // Content scripts cannot change permission mode...
  assert.equal(await send({ type: 'agy:set-permission-mode', mode: 'skip_all' }, { id: 'self-ext', tab: { id: 1 } }), 'ignored');
  assert.equal(runtime.permissions.mode, 'auto');
  // ...other extensions cannot either...
  assert.equal(await send({ type: 'agy:set-permission-mode', mode: 'skip_all' }, { id: 'other-ext' }), 'ignored');
  // ...but the page overlay's Stop button works, and the side panel can change settings
  assert.deepEqual(await send({ type: 'agy:user-stop' }, { id: 'self-ext', tab: { id: 1 } }), { ok: true });
  assert.equal(runtime.getPublicState().stoppedByUser, true);
  // A page (content script) can stop but never resume the agent
  assert.equal(await send({ type: 'agy:resume' }, { id: 'self-ext', tab: { id: 1 } }), 'ignored');
  assert.equal(runtime.getPublicState().stoppedByUser, true);
  assert.deepEqual(await send({ type: 'agy:resume' }, { id: 'self-ext' }), { ok: true });
  assert.equal(runtime.getPublicState().stoppedByUser, false);
  assert.deepEqual(await send({ type: 'agy:set-permission-mode', mode: 'ask' }, { id: 'self-ext' }), { ok: true });
  assert.equal(runtime.permissions.mode, 'ask');

  // Reconnect disconnects the old native port before opening a new one
  await send({ type: 'agy:reconnect' }, { id: 'self-ext' });
  assert.equal(ports.length, 2);
  assert.equal(ports[0].disconnected, true);
  assert.equal(runtime.getPublicState().connectionStatus, 'connecting-native');
  ports[0].fireDisconnect?.(); // stale port events are ignored
  assert.equal(runtime.getPublicState().connectionStatus, 'connecting-native');
});

test('WebSocket fallback gives up on a server that never sends auth_challenge', async () => {
  const mock = createMockChrome();
  await mock.api.storage.local.set({ pairingKey: 'ab'.repeat(32) });
  const sockets = [];
  const runtime = createExtensionRuntime({
    chromeApi: mock.api,
    timeouts: { wsAuthMs: 20 },
    wsFactory: () => {
      const ws = { readyState: 1, send() {}, close() { this.readyState = 3; this.onclose?.(); } };
      sockets.push(ws);
      queueMicrotask(() => ws.onopen?.());
      return ws;
    },
  });
  await runtime.init();
  assert.equal(runtime.getPublicState().connectionStatus, 'authenticating-ws');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sockets[0].readyState, 3);
  assert.equal(runtime.getPublicState().connectionStatus, 'disconnected');
});

function withDialogDebugger(mock, { dialogOnEnable = null } = {}) {
  const listeners = [];
  mock.api.debugger.onEvent = { addListener: (fn) => listeners.push(fn) };
  const emit = (tabId, method, params) => listeners.forEach((fn) => fn({ tabId }, method, params));
  const state = { open: new Map() };
  const origSend = mock.api.debugger.sendCommand;
  mock.api.debugger.sendCommand = async (target, method, params) => {
    const { tabId } = target;
    if (method === 'Page.enable' && dialogOnEnable && !state.open.has(tabId)) {
      state.open.set(tabId, dialogOnEnable);
      emit(tabId, 'Page.javascriptDialogOpening', dialogOnEnable);
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && state.nextClickDialog) {
      const d = state.nextClickDialog;
      state.nextClickDialog = null;
      state.open.set(tabId, d);
      setTimeout(() => emit(tabId, 'Page.javascriptDialogOpening', d), 1);
      return new Promise(() => {}); // like Chrome: blocked until the dialog closes
    }
    if (method === 'Page.handleJavaScriptDialog') {
      if (!state.open.has(tabId)) throw new Error('No dialog is showing');
      state.open.delete(tabId);
      emit(tabId, 'Page.javascriptDialogClosed', { result: params.accept });
      return {};
    }
    return origSend(target, method, params);
  };
  return state;
}

test('JavaScript dialogs opened by an action are reported and can be handled', async () => {
  const mock = createMockChrome();
  const dbg = withDialogDebugger(mock);
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
  const tabId = tabs[0].tabId;

  dbg.nextClickDialog = { type: 'confirm', message: 'Delete project?', url: 'https://app.example.com' };
  const click = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [10, 10] });
  assert.equal(click.dialogOpened.type, 'confirm');
  assert.equal(click.dialogOpened.message, 'Delete project?');
  assert.ok(mock.cdpCalls.some((c) => c.method === 'Page.enable'));

  const ctx = await runtime.dispatchCommand('tabs_context', {});
  assert.equal(ctx.tabs[0].pendingDialog.message, 'Delete project?');
  await assert.rejects(runtime.dispatchCommand('read_page', { tabId }), /blocked by a JavaScript confirm dialog: "Delete project\?"/);
  const beforeTypeCalls = mock.cdpCalls.filter(
    (c) => c.method === 'Input.insertText' || c.method === 'Input.dispatchKeyEvent',
  ).length;
  const blockedType = await runtime.dispatchCommand('computer', { tabId, action: 'type', text: 'x' });
  assert.equal(blockedType.dialogOpened.type, 'confirm');
  const afterTypeCalls = mock.cdpCalls.filter(
    (c) => c.method === 'Input.insertText' || c.method === 'Input.dispatchKeyEvent',
  ).length;
  assert.equal(afterTypeCalls, beforeTypeCalls); // never sent behind the dialog
  // Coordinate clicks are refused too (reported, not queued behind the dialog)
  const blockedClick = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [5, 5] });
  assert.equal(blockedClick.dialogOpened.message, 'Delete project?');
  // ...but screenshots still work so the agent can see the dialog
  const seen = await runtime.dispatchCommand('computer', { tabId, action: 'screenshot' });
  assert.ok(seen.base64Data);

  const handled = await runtime.dispatchCommand('handle_dialog', { tabId, action: 'dismiss' });
  assert.deepEqual([handled.handled, handled.accepted, handled.dialog.type], [true, false, 'confirm']);
  assert.equal((await runtime.dispatchCommand('tabs_context', {})).tabs[0].pendingDialog, undefined);
  assert.match((await runtime.dispatchCommand('read_page', { tabId })).tree, /button/);

  await runtime.permissions.setMode('skip_all');
  await assert.rejects(runtime.dispatchCommand('handle_dialog', { tabId, action: 'accept' }), /No JavaScript dialog is open/);
  await assert.rejects(runtime.dispatchCommand('handle_dialog', { tabId, action: 'maybe' }), /accept" or "dismiss/);

  // In "ask" mode, answering a dialog needs user approval like any other mutating action
  await runtime.permissions.setMode('ask');
  const pendingHandle = runtime.dispatchCommand('handle_dialog', { tabId, action: 'accept' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runtime.permissions.listPending()[0].summary, 'Accept page dialog');
  runtime.permissions.rejectAll('denied');
  await assert.rejects(pendingHandle, /denied/);
  await runtime.cdpInput.detachAll();
});

test('Content-script commands fail fast when a dialog (or anything) blocks the page', async () => {
  const mock = createMockChrome();
  withDialogDebugger(mock, { dialogOnEnable: { type: 'alert', message: 'Session expired', url: 'https://app.example.com' } });
  const runtime = createExtensionRuntime({ chromeApi: mock.api, timeouts: { contentScriptMs: 30 } });
  await runtime.init();
  await runtime.permissions.setMode('skip_all');
  const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
  const tabId = tabs[0].tabId;
  mock.api.scripting.executeScript = () => new Promise(() => {}); // page main thread blocked

  // Dialog already open before the debugger attached: found by the probe
  await assert.rejects(runtime.dispatchCommand('read_page', { tabId }), /blocked by a JavaScript alert dialog: "Session expired"/);
  await runtime.dispatchCommand('handle_dialog', { tabId, action: 'accept' });

  // No dialog at all -> clear timeout error instead of the 90s hub timeout
  const plain = createMockChrome();
  const rt2 = createExtensionRuntime({ chromeApi: plain.api, timeouts: { contentScriptMs: 30 } });
  await rt2.init();
  const ctx2 = await rt2.dispatchCommand('tabs_context', { createIfEmpty: true });
  plain.api.scripting.executeScript = () => new Promise(() => {});
  await assert.rejects(rt2.dispatchCommand('get_page_text', { tabId: ctx2.tabs[0].tabId }), /did not respond within 30ms/);
  await runtime.cdpInput.detachAll();
  await rt2.cdpInput.detachAll();
});

function makePngBase64(width, height) {
  const zlib = require('node:zlib');
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

test('Screenshots are returned in CSS pixels; zoom clips account for page scroll', async () => {
  const mock = createMockChrome(); // captureVisibleTab yields a 16x16 PNG
  const scaled = [];
  const runtime = createExtensionRuntime({
    chromeApi: mock.api,
    imageScaler: async (b64, w, h) => {
      scaled.push([w, h]);
      return makePngBase64(w, h);
    },
  });
  await runtime.init();
  const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
  const tabId = tabs[0].tabId;
  Object.assign(mock.tabsMap.get(tabId), { width: 8, height: 8 }); // Retina: 2 device px per CSS px

  const shot = await runtime.dispatchCommand('computer', { tabId, action: 'screenshot' });
  assert.deepEqual(scaled, [[8, 8]]);
  assert.deepEqual([shot.imageWidth, shot.viewportWidth, shot.coordinateScale], [8, 8, 1]);

  // Without a scaler the agent is told how to convert coordinates
  const rt2 = createExtensionRuntime({ chromeApi: mock.api, imageScaler: null });
  await rt2.init();
  const raw = await rt2.dispatchCommand('computer', { tabId, action: 'screenshot' });
  assert.deepEqual([raw.imageWidth, raw.coordinateScale], [16, 2]);

  // zoom: viewport-relative region -> document-relative CDP clip
  const origSend = mock.api.debugger.sendCommand;
  mock.api.debugger.sendCommand = async (target, method, params) =>
    method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { pageX: 0, pageY: 500 } } : origSend(target, method, params);
  await runtime.dispatchCommand('computer', { tabId, action: 'zoom', region: [10, 20, 110, 70] });
  const clip = mock.cdpCalls.filter((c) => c.method === 'Page.captureScreenshot').at(-1).params.clip;
  assert.deepEqual([clip.x, clip.y, clip.width, clip.height], [10, 520, 100, 50]);
  await runtime.cdpInput.detachAll();
});

test('DOM tools inject content scripts into tabs that predate the extension', async () => {
  const mock = createMockChrome();
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
  mock.api.scripting.agentInstalled = false; // e.g. extension reloaded after the tab was opened
  const page = await runtime.dispatchCommand('read_page', { tabId: tabs[0].tabId });
  assert.match(page.tree, /button "Run"/);
  assert.deepEqual(mock.api.scripting.injectedFiles, ['content/dom-agent.js', 'content/overlay.js']);
  const before = mock.api.scripting.calls;
  await runtime.dispatchCommand('read_page', { tabId: tabs[0].tabId });
  assert.equal(mock.api.scripting.injectedFiles.length, 2); // only once while present
  assert.equal(mock.api.scripting.calls - before, 1); // presence check folded into the call
});

test('Raw CDP input works on tabs where scripts cannot be injected (e.g. PDF viewer)', async () => {
  const mock = createMockChrome();
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
  const tabId = tabs[0].tabId;
  mock.api.scripting.executeScript = async () => {
    throw new Error('Cannot access contents of the page');
  };
  await runtime.dispatchCommand('computer', { tabId, action: 'key', text: 'Enter' });
  await runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [50, 60] });
  assert.ok(mock.cdpCalls.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Enter'));
  assert.ok(mock.cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.x === 50));
  await runtime.cdpInput.detachAll();
});

test('Stop stays latched across a service-worker restart', async () => {
  const mock = createMockChrome();
  const first = createExtensionRuntime({ chromeApi: mock.api });
  await first.init();
  await first.emergencyStop();
  const restarted = createExtensionRuntime({ chromeApi: mock.api }); // same storage, fresh memory
  await restarted.init();
  assert.equal(restarted.getPublicState().stoppedByUser, true);
  await assert.rejects(restarted.dispatchCommand('tabs_context', {}), /Stopped by the user/);
  restarted.resume();
  await new Promise((r) => setTimeout(r, 5));
  const again = createExtensionRuntime({ chromeApi: mock.api });
  await again.init();
  assert.equal(again.getPublicState().stoppedByUser, false);
});

test('navigate settles for same-document changes and cleans up when navigation fails', async () => {
  const { TabGroupManager } = await import('../extension/background/tab-manager.js');
  const listeners = new Set();
  const tab = { id: 5, groupId: 1, status: 'complete', url: 'https://app.example.com/' };
  const chromeApi = {
    tabGroups: { get: async () => ({ id: 1 }), query: async () => [{ id: 1 }] },
    tabs: {
      get: async () => tab,
      update: async (_id, { url }) => {
        // fragment change: url update but no loading/complete cycle
        setTimeout(() => {
          tab.url = url;
          listeners.forEach((fn) => fn(5, { url }));
        }, 1);
      },
      goBack: async () => {
        throw new Error('Cannot go back');
      },
      onUpdated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    },
  };
  const tm = new TabGroupManager({ chromeApi });
  tm._cachedGroupId = 1;
  const t0 = Date.now();
  const origWatch = tm.watchNavigation.bind(tm);
  tm.watchNavigation = (id, timeout) => origWatch(id, timeout, { idleMs: 20 });
  const res = await tm.navigate({ tabId: 5, url: 'https://app.example.com/#settings' });
  assert.equal(res.url, 'https://app.example.com/#settings');
  assert.ok(Date.now() - t0 < 1000, 'should not wait for the 20s timeout');
  await assert.rejects(tm.navigate({ tabId: 5, url: 'back' }), /Cannot go back/);
  assert.equal(listeners.size, 0); // watcher removed on failure

  // Closing the tab mid-navigation settles immediately with a clear error
  const removedListeners = new Set();
  let tabExists = true;
  chromeApi.tabs.onRemoved = { addListener: (fn) => removedListeners.add(fn), removeListener: (fn) => removedListeners.delete(fn) };
  chromeApi.tabs.get = async () => (tabExists ? tab : null);
  chromeApi.tabs.update = async () => {
    setTimeout(() => {
      tabExists = false;
      removedListeners.forEach((fn) => fn(5));
    }, 5);
  };
  const tClose = Date.now();
  await assert.rejects(tm.navigate({ tabId: 5, url: 'https://app.example.com/slow' }), /closed during navigation/);
  assert.ok(Date.now() - tClose < 500);
  assert.equal(removedListeners.size, 0);
});

test('Concurrent CDP attach deduplicates, javascript_tool handles expressions/blocks/CSP, and errors clean up', async () => {
  const mock = createMockChrome();
  let attachCalls = 0;
  mock.api.debugger.attach = async () => {
    attachCalls++;
    await new Promise((r) => setTimeout(r, 10));
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabs } = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true });
  const tabId = tabs[0].tabId;

  // 1. Concurrent sendCdp attaches only once
  await Promise.all([
    runtime.cdpInput.sendCdp(tabId, 'Input.insertText', { text: 'a' }),
    runtime.cdpInput.sendCdp(tabId, 'Input.insertText', { text: 'b' }),
  ]);
  assert.equal(attachCalls, 1);

  // 2. Own stale "Already attached to this target" recovers cleanly
  await runtime.cdpInput.detach(tabId);
  mock.api.debugger.attach = async () => {
    throw new Error('Already attached to this target.');
  };
  await runtime.cdpInput.sendCdp(tabId, 'Input.insertText', { text: 'c' });

  // 3. javascript_tool fallback handles trailing semicolons, nested return, and multi-statement blocks
  await runtime.permissions.setMode('skip_all');
  assert.deepEqual(await runtime.dispatchCommand('javascript_tool', { tabId, text: '1 + 2;' }), { value: 3 });
  assert.deepEqual(
    await runtime.dispatchCommand('javascript_tool', { tabId, text: '[1, 2].map((n) => { return n * 2; })' }),
    { value: [2, 4] },
  );
  assert.deepEqual(
    await runtime.dispatchCommand('javascript_tool', { tabId, text: 'const a = 3; return a + 4;' }),
    { value: 7 },
  );

  // 4. CDP Runtime.evaluate path (bypasses strict CSP) retries top-level return inside async IIFE
  mock.api.debugger.sendCommand = async (_target, method, params) => {
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'const x = 9; return x;') {
        return { exceptionDetails: { text: 'Uncaught', exception: { description: 'SyntaxError: Illegal return statement' } } };
      }
      if (params.expression.includes('const x = 9; return x;')) {
        return { result: { type: 'number', value: 9 } };
      }
    }
    return {};
  };
  assert.deepEqual(
    await runtime.dispatchCommand('javascript_tool', { tabId, text: 'const x = 9; return x;' }),
    { value: 9 },
  );

  // 5. left_click_drag missing coordinates throws instead of silently succeeding via fallback
  await assert.rejects(
    runtime.dispatchCommand('computer', { tabId, action: 'left_click_drag', coordinate: [10, 10] }),
    /start_coordinate/,
  );

  // 6. allow_domain on domainless tab (about:blank) approves instead of denying,
  //    and denied uploads free their staged chunks
  await runtime.permissions.setMode('ask');
  const navP = runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [10, 10] });
  await new Promise((r) => setTimeout(r, 5));
  const [pending] = runtime.permissions.listPending();
  assert.equal(pending.domain, 'current-tab');
  await runtime.permissions.resolveApproval(pending.id, 'allow_domain');
  await navP;

  for (let i = 0; i < 5; i++) {
    const uploadId = `up_denied_${i}`;
    await runtime.dispatchCommand('upload_chunk', { uploadId, index: 0, total: 1, data: 'QUJD' });
    const upP = runtime.dispatchCommand('upload_image', { tabId, uploadId, ref: 'ref_1', fileName: 'a.txt', mimeType: 'text/plain' });
    await new Promise((r) => setTimeout(r, 5));
    const [p] = runtime.permissions.listPending();
    await runtime.permissions.resolveApproval(p.id, 'deny');
    await assert.rejects(upP, /denied/);
  }
  await runtime.cdpInput.detachAll();
});

test('Side panel state broadcasts are throttled but never drop the latest state', async () => {
  const mock = createMockChrome();
  const sent = [];
  mock.api.runtime.sendMessage = async (msg) => sent.push(msg);
  const runtime = createExtensionRuntime({ chromeApi: mock.api, timeouts: { broadcastMs: 300 } });
  await runtime.init();
  await new Promise((r) => setTimeout(r, 350));
  sent.length = 0;
  for (let i = 0; i < 20; i++) await runtime.dispatchCommand('shortcuts_list', {});
  assert.equal(sent.length, 1, 'leading update only during the burst');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 2, 'one trailing update');
  const last = sent.at(-1);
  assert.equal(last.state.activityLog.length, 20); // trailing update carries the final state
});

test('Native Host installer, Plugin installer, and Antigravity manifests conform to specification', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-install-test-'));
  try {
    // 1. Native Messaging host manifest installation & removal
    const hostDir = path.join(tmpDir, 'NativeMessagingHosts');
    const wrapperDir = path.join(tmpDir, 'bin');
    const hostRes = installNativeHost({ targetDirs: [hostDir], wrapperDir });
    assert.equal(hostRes.written.length, 1);
    const hostManifest = JSON.parse(fs.readFileSync(hostRes.written[0], 'utf8'));
    assert.equal(hostManifest.name, 'com.antigravity.chrome');
    assert.deepEqual(hostManifest.allowed_origins, [`chrome-extension://${DEFAULT_EXTENSION_ID}/`]);
    assert.ok(fs.existsSync(hostManifest.path));

    const uninstHost = installNativeHost({ targetDirs: [hostDir], wrapperDir, uninstall: true });
    assert.equal(uninstHost.removed.length, 1);

    // 2. Antigravity plugin symlink installation & removal
    const pluginsRoot = path.join(tmpDir, 'plugins');
    const plugRes = installAntigravityPlugin({ pluginsRoot });
    assert.equal(plugRes.customizationUri, 'customization://antigravity-in-chrome');
    assert.ok(fs.existsSync(path.join(plugRes.path, 'plugin.json')));
    installAntigravityPlugin({ pluginsRoot, uninstall: true });
    assert.ok(!fs.existsSync(plugRes.path));

    // 3. Validate Antigravity plugin.json, mcp_config.json, SKILL.md, and Chrome manifest.json
    const allowedPluginFields = new Set([
      'name',
      'description',
      'logo',
      'suggestedPrompts',
      'displayName',
      'version',
      'author',
      'homepage',
      'repository',
      'license',
      'keywords',
      'disabled',
    ]);
    const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    for (const key of Object.keys(pluginJson)) {
      assert.ok(allowedPluginFields.has(key), `Disallowed top-level key in plugin.json: ${key}`);
    }
    assert.ok(fs.existsSync(path.join(REPO_ROOT, pluginJson.logo)));
    assert.ok(pluginJson.suggestedPrompts.length <= 3);

    const { TOOL_DEFINITIONS } = await import('../src/mcp/tools.mjs');
    const knownTools = new Set(TOOL_DEFINITIONS.map((t) => t.name));
    const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
    const serverEntry = mcpConfig.mcpServers.antigravity_in_chrome;
    assert.equal(serverEntry.command, 'node');
    const cliRel = serverEntry.args[0].replace(/^\$\{PLUGIN_ROOT\}\//, '');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, cliRel)));
    assert.equal(typeof serverEntry.timeout, 'number');
    assert.ok(serverEntry.timeout >= 300);
    for (const toolName of Object.keys(serverEntry.tools || {})) {
      assert.ok(knownTools.has(toolName), `Unknown eager tool in mcp_config.json: ${toolName}`);
    }

    const skillMd = fs
      .readFileSync(path.join(REPO_ROOT, 'skills', 'antigravity-in-chrome', 'SKILL.md'), 'utf8')
      .replace(/\r\n/g, '\n');
    assert.match(skillMd, /^---\nname: antigravity-in-chrome\ndescription:/);

    const extManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'manifest.json'), 'utf8'));
    assert.equal(extManifest.manifest_version, 3);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'extension', extManifest.side_panel.default_path)));
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'extension', extManifest.background.service_worker)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Captures and pointer input suspend the overlay; JS results and log entries are capped', async () => {
  const { capJsResult } = await import('../extension/background/service-worker.js');
  const big = capJsResult({ value: 'x'.repeat(30_000) });
  assert.equal(big.value.length, 20_000);
  assert.equal(big.truncated, true);
  assert.equal(big.originalChars, 30_000);
  assert.equal(capJsResult({ value: { a: 'y'.repeat(25_000) } }).truncated, true);
  assert.deepEqual(capJsResult({ value: [1, 2] }), { value: [1, 2] });
  assert.deepEqual(capJsResult({ dialogOpened: {} }), { dialogOpened: {} });

  const mock = createMockChrome();
  const overlayMsgs = [];
  mock.api.tabs.sendMessage = async (_tabId, msg) => {
    overlayMsgs.push(msg.hide === undefined ? msg.type : `${msg.type}:${msg.hide}`);
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.com/' });
  await new Promise((r) => setTimeout(r, 0));

  overlayMsgs.length = 0;
  await runtime.dispatchCommand('computer', { tabId, action: 'screenshot' });
  await new Promise((r) => setTimeout(r, 0));
  // No overlay-show for a capture: the overlay is hidden, captured around, then restored
  assert.deepEqual(overlayMsgs, ['agy:overlay-suspend:true', 'agy:overlay-resume']);

  overlayMsgs.length = 0;
  await runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [10, 10] });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(overlayMsgs.includes('agy:overlay-suspend:false'));
  assert.equal(overlayMsgs.at(-1), 'agy:overlay-resume');
});

test('Background tab loads settle on DOM readiness even when "complete" never arrives and a probe hangs', async () => {
  const mock = createMockChrome();
  const origCreate = mock.api.tabs.create;
  mock.api.tabs.create = async (opts) => {
    const t = await origCreate(opts);
    t.status = 'loading'; // throttled background tab: never reports "complete"
    return t;
  };
  const probes = [];
  mock.api.scripting.executeScript = (opts) => {
    probes.push(opts);
    // The first probe never returns (stalled renderer); later ones see the parsed DOM
    return probes.length === 1 ? new Promise(() => {}) : Promise.resolve([{ result: 'interactive' }]);
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  runtime.tabManager.domPollTimeoutMs = 30;

  const started = Date.now();
  const created = await runtime.dispatchCommand('tabs_create', { url: 'https://github.com/trending', active: false });
  const elapsed = Date.now() - started;

  assert.ok(created.tabId);
  assert.ok(elapsed < 3000, `background tab load took ${elapsed}ms`);
  assert.ok(probes.length >= 2);
  // Must not wait for document_idle, which throttled background tabs reach very late
  assert.ok(probes.every((p) => p.injectImmediately === true));

  // A probe that keeps reporting "loading" does not settle early
  const tm = runtime.tabManager;
  mock.api.scripting.executeScript = async () => [{ result: 'loading' }];
  assert.equal(await tm._isDomInteractive(created.tabId), false);
});

test('Background screenshots capture via CDP without activating the tab; active tabs fall back on captureVisibleTab failure', async () => {
  const mock = createMockChrome();
  const scaled = [];
  const runtime = createExtensionRuntime({
    chromeApi: mock.api,
    timeouts: { activatePaintMs: 0 },
    imageScaler: async (b64, w, h, opts) => {
      scaled.push([w, h, opts.mimeType]);
      return b64;
    },
  });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://github.com/trending', active: false });
  assert.equal(mock.tabsMap.get(tabId).active, false);

  let visibleCalls = 0;
  mock.api.tabs.captureVisibleTab = async () => {
    visibleCalls++;
    throw new Error('Failed to capture tab: image readback failed');
  };
  const captures = () => mock.cdpCalls.filter((c) => c.method === 'Page.captureScreenshot');

  // Background tab captures directly via CDP without activating or calling captureVisibleTab
  const jpeg = await runtime.dispatchCommand('computer', { tabId, action: 'screenshot', quality: 55 });
  assert.equal(visibleCalls, 0);
  assert.equal(mock.tabsMap.get(tabId).active, false);
  assert.deepEqual(captures().at(-1).params, { format: 'jpeg', quality: 55 });
  assert.equal(jpeg.mimeType, 'image/jpeg');
  assert.ok(jpeg.base64Data.length > 0);
  // Same result shape as the normal path: 16px image vs 1280px viewport
  assert.equal(jpeg.imageWidth, 16);
  assert.equal(jpeg.viewportWidth, 1280);
  assert.equal(jpeg.coordinateScale, Math.round((16 / 1280) * 1000) / 1000);

  // PNG path, as used by gif_creator frames
  await runtime.dispatchCommand('gif_creator', { tabId, action: 'start_recording' });
  assert.deepEqual(captures().at(-1).params, { format: 'png' });
  const exported = await runtime.dispatchCommand('gif_creator', { tabId, action: 'export' });
  assert.equal(exported.frames.length, 1);

  // Retina: a device-pixel CDP image is downscaled exactly like a captureVisibleTab one
  const origGet = mock.api.tabs.get;
  mock.api.tabs.get = async (id) => ({ ...(await origGet(id)), width: 8, height: 8 });
  const retina = await runtime.dispatchCommand('computer', { tabId, action: 'screenshot', format: 'png' });
  assert.deepEqual(scaled.at(-1), [8, 8, 'image/png']);
  assert.equal(retina.mimeType, 'image/png');
  mock.api.tabs.get = origGet;

  // Active tab: tries captureVisibleTab first, falls back to CDP, and reports both errors on double failure
  mock.tabsMap.get(tabId).active = true;
  const origSend = mock.api.debugger.sendCommand;
  mock.api.debugger.sendCommand = async (target, method, params) => {
    if (method === 'Page.captureScreenshot') throw new Error('Target closed');
    return origSend(target, method, params);
  };
  await assert.rejects(
    runtime.dispatchCommand('computer', { tabId, action: 'screenshot' }),
    /image readback failed.*debugger capture also failed: Target closed/,
  );
  assert.equal(visibleCalls, 1);
  await runtime.cdpInput.detachAll();
});

test('CdpInputController.typeText emits real key events for ASCII/whitespace and batches non-ASCII into insertText', async () => {
  const { CdpInputController, describeKey } = await import('../extension/background/cdp-input.js');
  // describeKey handles shifted uppercase and US-layout punctuation
  assert.deepEqual(describeKey('A'), { key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 8, text: 'A' });
  assert.deepEqual(describeKey('!'), { key: '!', code: 'Digit1', windowsVirtualKeyCode: 49, modifiers: 8, text: '!' });
  assert.deepEqual(describeKey('+'), { key: '+', code: 'Equal', windowsVirtualKeyCode: 187, modifiers: 8, text: '+' });

  const mock = createMockChrome();
  const cdp = new CdpInputController({ chromeApi: mock.api, isBrave: false });
  const res = await cdp.typeText(1, 'aA!\t1\r\n안녕😀b');
  assert.equal(res.typed, 'aA!\t1\r\n안녕😀b'.length);

  // Focus emulation is enabled on attach
  assert.ok(mock.cdpCalls.some((c) => c.method === 'Emulation.setFocusEmulationEnabled' && c.params.enabled === true));

  const events = mock.cdpCalls.filter((c) => c.method === 'Input.dispatchKeyEvent' || c.method === 'Input.insertText');
  const summary = events.map((c) =>
    c.method === 'Input.insertText' ? ['insertText', c.params.text] : [c.params.type, c.params.key, c.params.code, c.params.modifiers, c.params.text],
  );
  assert.deepEqual(summary, [
    ['keyDown', 'a', 'KeyA', 0, 'a'],
    ['keyUp', 'a', 'KeyA', 0, undefined],
    ['keyDown', 'A', 'KeyA', 8, 'A'],
    ['keyUp', 'A', 'KeyA', 8, undefined],
    ['keyDown', '!', 'Digit1', 8, '!'],
    ['keyUp', '!', 'Digit1', 8, undefined],
    ['rawKeyDown', 'Tab', 'Tab', undefined, undefined],
    ['keyUp', 'Tab', 'Tab', undefined, undefined],
    ['keyDown', '1', 'Digit1', 0, '1'],
    ['keyUp', '1', 'Digit1', 0, undefined],
    ['keyDown', 'Enter', 'Enter', undefined, '\r'],
    ['keyUp', 'Enter', 'Enter', undefined, undefined],
    ['insertText', '안녕😀'],
    ['keyDown', 'b', 'KeyB', 0, 'b'],
    ['keyUp', 'b', 'KeyB', 0, undefined],
  ]);
  await cdp.detachAll();
});

test('Brave CDP mouse mitigation applies delay only on Brave browsers', async () => {
  const { CdpInputController } = await import('../extension/background/cdp-input.js');
  const mock = createMockChrome();
  const braveSleeps = [];
  const braveCdp = new CdpInputController({
    chromeApi: mock.api,
    braveMouseDelayMs: 12,
    sleepFn: async (ms) => braveSleeps.push(ms),
  });
  const origSend = mock.api.debugger.sendCommand;
  mock.api.debugger.sendCommand = async (target, method, params) => {
    if (method === 'Browser.getVersion') return { product: 'Brave/130.0', userAgent: 'Mozilla/5.0 Brave/130.0' };
    return origSend(target, method, params);
  };
  await braveCdp.mouseClick(1, { x: 10, y: 20 });
  assert.equal(braveSleeps.length, 2); // between moved->pressed and pressed->released
  assert.deepEqual(braveSleeps, [12, 12]);
  braveSleeps.length = 0;
  await braveCdp.mouseHover(1, { x: 15, y: 25 });
  assert.deepEqual(braveSleeps, [12]);
  braveSleeps.length = 0;
  await braveCdp.mouseDrag(1, { startX: 1, startY: 2, endX: 30, endY: 40 });
  assert.deepEqual(braveSleeps, [12, 12, 12]);

  const chromeSleeps = [];
  const chromeCdp = new CdpInputController({
    chromeApi: mock.api,
    braveMouseDelayMs: 12,
    sleepFn: async (ms) => chromeSleeps.push(ms),
  });
  mock.api.debugger.sendCommand = async (target, method, params) => {
    if (method === 'Browser.getVersion') return { product: 'Chrome/130.0', userAgent: 'Mozilla/5.0 Chrome/130.0' };
    return origSend(target, method, params);
  };
  await chromeCdp.mouseClick(1, { x: 10, y: 20 });
  await chromeCdp.mouseHover(1, { x: 15, y: 25 });
  await chromeCdp.mouseDrag(1, { startX: 1, startY: 2, endX: 30, endY: 40 });
  assert.equal(chromeSleeps.length, 0);
  await braveCdp.detachAll();
  await chromeCdp.detachAll();
});

test('set_tab_focus activates tab and optionally focuses window', async () => {
  const mock = createMockChrome();
  const winUpdates = [];
  mock.api.windows.update = async (windowId, patch) => {
    winUpdates.push({ windowId, patch });
    return { id: windowId, ...patch };
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.com', active: false });
  assert.equal(mock.tabsMap.get(tabId).active, false);

  const resNoWin = await runtime.dispatchCommand('set_tab_focus', { tabId });
  assert.deepEqual(resNoWin, { tabId, active: true, windowFocused: false });
  assert.equal(mock.tabsMap.get(tabId).active, true);
  assert.equal(winUpdates.length, 0);

  const resWithWin = await runtime.dispatchCommand('set_tab_focus', { tabId, focus_window: true });
  assert.deepEqual(resWithWin, { tabId, active: true, windowFocused: true });
  assert.deepEqual(winUpdates, [{ windowId: 1, patch: { focused: true } }]);
});

test('upload_image supports CDP DOM.setFileInputFiles, needsFallback (dropzone & error), and multi-file uploadIds fallback', async () => {
  const mock = createMockChrome();
  const clearedMarkers = [];
  let prepareResult = { found: true, isFileInput: true, selector: '[data-agy-file-target="m1"]' };
  let lastUploadPayload = null;
  mock.api.scripting.executeScript = async ({ func, args = [] }) => {
    globalThis.__agyDomAgent = {
      prepareFileTarget: ({ marker }) => ({ ...prepareResult, selector: prepareResult.isFileInput ? `[data-agy-file-target="${marker}"]` : undefined }),
      clearFileTarget: ({ marker }) => {
        clearedMarkers.push(marker);
        return { cleared: true };
      },
      uploadFile: (payload) => {
        lastUploadPayload = payload;
        return { uploaded: true, mode: 'file-input', fileCount: payload.files?.length ?? 1, fileNames: payload.files?.map((f) => f.fileName) ?? [payload.fileName] };
      },
    };
    return [{ result: await func(...args) }];
  };
  let queryAttempts = 0;
  const origSend = mock.api.debugger.sendCommand;
  mock.api.debugger.sendCommand = async (target, method, params) => {
    mock.cdpCalls.push({ method, params });
    if (method === 'DOM.getDocument') return { root: { nodeId: params.pierce ? 2 : 1 } };
    if (method === 'DOM.querySelector') {
      queryAttempts++;
      // Simulate shadow DOM target: first query on root 1 returns 0, pierced root 2 finds nodeId 42
      return { nodeId: params.nodeId === 2 ? 42 : 0 };
    }
    if (method === 'DOM.setFileInputFiles') return {};
    return origSend(target, method, params);
  };

  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  await runtime.permissions.setMode('skip_all');
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.com' });

  // 1. CDP path succeeds (including pierced shadow DOM retry) and clears marker
  const cdpRes = await runtime.dispatchCommand('upload_image', {
    tabId,
    ref: 'ref_1',
    files: ['/tmp/a.png', '/tmp/b.pdf'],
  });
  assert.deepEqual(cdpRes, {
    uploaded: true,
    mode: 'cdp-file-input',
    fileCount: 2,
    fileNames: ['a.png', 'b.pdf'],
  });
  assert.equal(queryAttempts, 2);
  assert.equal(clearedMarkers.length, 1);
  assert.deepEqual(
    mock.cdpCalls.find((c) => c.method === 'DOM.setFileInputFiles').params,
    { nodeId: 42, files: ['/tmp/a.png', '/tmp/b.pdf'] },
  );

  // 2. Dropzone target returns needsFallback
  prepareResult = { found: true, isFileInput: false };
  const dropRes = await runtime.dispatchCommand('upload_image', { tabId, ref: 'ref_2', files: ['/tmp/a.png'] });
  const { fallbackGrant: dropGrant, ...dropRest } = dropRes;
  assert.deepEqual(dropRest, { uploaded: false, needsFallback: true, reason: 'dropzone' });
  assert.match(dropGrant, /^ufg_/, 'fallback result carries a one-time approval grant for the retry');

  // 3. Debugger error returns needsFallback and still clears marker
  prepareResult = { found: true, isFileInput: true };
  mock.api.debugger.sendCommand = async (_target, method) => {
    if (method === 'DOM.setFileInputFiles') throw new Error('DOM mutation failed');
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 9 };
    return {};
  };
  const errRes = await runtime.dispatchCommand('upload_image', { tabId, ref: 'ref_1', files: ['/tmp/a.png'] });
  assert.equal(errRes.uploaded, false);
  assert.equal(errRes.needsFallback, true);
  assert.match(errRes.reason, /DOM mutation failed/);
  assert.equal(clearedMarkers.length, 2);

  // 4. Multi-file chunked fallback via uploadIds
  await runtime.dispatchCommand('upload_chunk', { uploadId: 'u1', index: 0, total: 1, data: 'QUJD' });
  await runtime.dispatchCommand('upload_chunk', { uploadId: 'u2', index: 0, total: 1, data: 'REVF' });
  const multiRes = await runtime.dispatchCommand('upload_image', {
    tabId,
    ref: 'ref_1',
    uploadIds: [
      { uploadId: 'u1', fileName: 'one.txt', mimeType: 'text/plain' },
      { uploadId: 'u2', fileName: 'two.txt', mimeType: 'text/plain' },
    ],
  });
  assert.equal(multiRes.fileCount, 2);
  assert.deepEqual(lastUploadPayload.files, [
    { fileName: 'one.txt', mimeType: 'text/plain', base64Data: 'QUJD' },
    { fileName: 'two.txt', mimeType: 'text/plain', base64Data: 'REVF' },
  ]);

  // 5. Permissions summary displays multiple filenames cleanly
  assert.equal(runtime.permissions._summarize('upload_image', { fileNames: ['a.png', 'b.png', 'c.png'] }), 'Upload 3 files');
  assert.deepEqual(runtime.permissions._summaryMessage('upload_image', { files: ['/a.png', '/b.png'] }), {
    summaryKey: 'summaryUpload',
    summaryArgs: ['2 files'],
  });
  await runtime.cdpInput.detachAll();
});

test('Hit-test warnings are wired for ref, raw coords, and drag, omitted when empty, and safe on PDF viewers & dialogs', async () => {
  const mock = createMockChrome();
  const warningsFixture = [{ code: 'occluded', message: 'Covered by sticky header' }];
  let hitTestCalls = 0;
  mock.api.scripting.executeScript = async ({ func, args = [] }) => {
    globalThis.__agyDomAgent = {
      locatePoint: ({ ref }) =>
        ref === 'ref_occ'
          ? { found: true, x: 50, y: 60, warnings: warningsFixture }
          : { found: true, x: 50, y: 60 },
      hitTestPoint: () => {
        hitTestCalls++;
        return { warnings: warningsFixture };
      },
    };
    return [{ result: await func(...args) }];
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.com' });

  // ref with warning attaches warnings; ref without warning omits key
  const refWarn = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'ref_occ' });
  assert.deepEqual(refWarn.warnings, warningsFixture);
  assert.equal(hitTestCalls, 0);

  const refClean = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'ref_clean' });
  assert.equal('warnings' in refClean, false);

  // raw coordinate & drag call hitTestPoint
  const rawWarn = await runtime.dispatchCommand('computer', { tabId, action: 'hover', coordinate: [12, 34] });
  assert.deepEqual(rawWarn.warnings, warningsFixture);
  const dragWarn = await runtime.dispatchCommand('computer', {
    tabId,
    action: 'left_click_drag',
    start_coordinate: [1, 2],
    coordinate: [10, 20],
  });
  assert.deepEqual(dragWarn.warnings, warningsFixture);
  assert.equal(hitTestCalls, 2);

  // When scripting throws (PDF viewer), raw click still succeeds via CDP without falling back to syntheticDomAction
  mock.api.scripting.executeScript = async () => {
    throw new Error('Cannot access contents of the page');
  };
  const pdfClick = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [33, 44] });
  assert.equal(pdfClick.clicked, true);
  assert.equal('warnings' in pdfClick, false);
  await runtime.cdpInput.detachAll();
});

test('scroll_to, key repeat (1-100), debug_timings, shortcuts_execute, hello metadata, and constants sync', async () => {
  const { isRestrictedUrl, READ_ONLY_TOOLS } = await import('../src/shared/constants.mjs');
  const { isRestrictedTargetUrl, isReadOnlyAction } = await import('../extension/background/permissions.js');
  assert.equal(isRestrictedUrl('opera://settings'), true);
  assert.equal(isRestrictedTargetUrl('vivaldi://settings'), true);
  assert.equal(isRestrictedTargetUrl('opera://settings'), true);
  assert.equal(READ_ONLY_TOOLS.has('debug_timings'), true);
  assert.equal(isReadOnlyAction('debug_timings', {}), true);

  const mock = createMockChrome();
  const helloMessages = [];
  mock.api.runtime.connectNative = () => ({
    onMessage: { addListener() {} },
    onDisconnect: { addListener() {} },
    postMessage: (msg) => {
      if (msg?.type === 'hello') helloMessages.push(msg);
    },
    disconnect() {},
  });
  await mock.api.storage.local.set({
    shortcuts: [
      { name: 'Deploy Check', prompt: 'Open staging and verify health' },
      { name: 'Login', prompt: 'Sign in with test account' },
    ],
  });

  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  assert.equal(helloMessages.length, 1);
  assert.match(helloMessages[0].meta.browserId, /^br_/);
  assert.equal(typeof helloMessages[0].meta.browserName, 'string');

  // Re-init preserves stable browserId
  const firstId = helloMessages[0].meta.browserId;
  const runtime2 = createExtensionRuntime({ chromeApi: mock.api });
  await runtime2.init();
  assert.equal(helloMessages[1].meta.browserId, firstId);

  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.com' });

  // scroll_to reuses locatePoint and requires ref
  await assert.rejects(runtime.dispatchCommand('computer', { tabId, action: 'scroll_to' }), /needs a ref/);
  const scrolled = await runtime.dispatchCommand('computer', { tabId, action: 'scroll_to', ref: 'ref_1' });
  assert.equal(scrolled.scrolled, true);
  assert.equal(scrolled.ref, 'ref_1');
  assert.equal(scrolled.x, 240);

  // key repeat clamps to 1..100
  mock.cdpCalls.length = 0;
  const rep3 = await runtime.dispatchCommand('computer', { tabId, action: 'key', text: 'ArrowDown', repeat: 3 });
  assert.deepEqual(rep3, { pressed: 'ArrowDown', repeat: 3 });
  assert.equal(mock.cdpCalls.filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'ArrowDown').length, 6);

  mock.cdpCalls.length = 0;
  const repClamped = await runtime.dispatchCommand('computer', { tabId, action: 'key', text: 'ArrowUp', repeat: 250 });
  assert.equal(repClamped.repeat, 100);
  assert.equal(mock.cdpCalls.filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'ArrowUp').length, 200);

  // shortcuts_execute: exact case-insensitive, substring fallback, missing error
  assert.deepEqual(await runtime.dispatchCommand('shortcuts_execute', { name: 'login' }), {
    found: true,
    name: 'Login',
    prompt: 'Sign in with test account',
  });
  assert.deepEqual(await runtime.dispatchCommand('shortcuts_execute', { name: 'deploy' }), {
    found: true,
    name: 'Deploy Check',
    prompt: 'Open staging and verify health',
  });
  await assert.rejects(runtime.dispatchCommand('shortcuts_execute', { name: 'nonexistent' }), /not found/);

  // debug_timings is read-only in ask mode and filters by tabId/limit
  await runtime.permissions.setMode('ask');
  const dbg = await runtime.dispatchCommand('debug_timings', { tabId, limit: 2 });
  assert.ok(Array.isArray(dbg.timings));
  assert.ok(dbg.timings.length <= 2);
  assert.ok(dbg.timings.every((t) => t.tabId === tabId));
  assert.equal(dbg.runtime.permissionMode, 'ask');
  assert.equal(typeof dbg.runtime.attachedTabs, 'number');

  // debug event stream records tool/cdp/input/hit/port events, handles invalid regex, and clears
  const fullDebug = await runtime.dispatchCommand('debug', { limit: 500 });
  assert.ok(fullDebug.events.some((e) => e.kind === 'port'));
  assert.ok(fullDebug.events.some((e) => e.kind === 'cdp'));
  assert.ok(fullDebug.events.some((e) => e.kind === 'input'));
  assert.ok(fullDebug.events.some((e) => e.kind === 'tool'));
  // Reading debug itself does not pollute the buffer
  assert.equal(fullDebug.events.some((e) => e.message.startsWith('debug ')), false);

  const badRegexDebug = await runtime.dispatchCommand('debug', { filter: '[unclosed', tabId });
  assert.match(badRegexDebug.filterWarning, /Invalid regex/);

  const clearedDebug = await runtime.dispatchCommand('debug', { kind: 'input', clear: true });
  assert.ok(clearedDebug.count >= 1);
  const afterClear = await runtime.dispatchCommand('debug', {});
  assert.equal(afterClear.totalInBuffer, 0);
  assert.equal(afterClear.droppedCount, 0);
  await runtime.cdpInput.detachAll();
});

test('CdpInputController._detectBrave does not latch false on DialogOpenedError and retries once dialog clears', async () => {
  const { CdpInputController } = await import('../extension/background/cdp-input.js');
  const mock = createMockChrome();
  let versionCalls = 0;
  mock.api.debugger.sendCommand = async (_target, method) => {
    if (method === 'Browser.getVersion') {
      versionCalls++;
      return { product: 'Brave/1.75.0', userAgent: 'Mozilla/5.0 Brave Chrome/133.0' };
    }
    return {};
  };

  const ctrl = new CdpInputController({ chromeApi: mock.api, sleepFn: async () => {} });
  // Simulate an open dialog blocking sendCdp on tab 1
  ctrl._dialogs.set(1, { type: 'alert', message: 'wait', url: 'https://example.com', openedAt: Date.now() });
  // Note: Browser.getVersion does not start with Input., so force DialogOpenedError on first call directly
  const origSendCdp = ctrl.sendCdp.bind(ctrl);
  let throwDialogOnce = true;
  ctrl.sendCdp = async (tabId, method, params) => {
    if (method === 'Browser.getVersion' && throwDialogOnce) {
      throwDialogOnce = false;
      const { DialogOpenedError } = await import('../extension/background/cdp-input.js');
      throw new DialogOpenedError({ type: 'alert', message: 'blocked' });
    }
    return origSendCdp(tabId, method, params);
  };

  assert.equal(await ctrl._detectBrave(1), false);
  assert.equal(ctrl._isBrave, null); // must NOT latch false
  ctrl._dialogs.delete(1);
  assert.equal(await ctrl._detectBrave(1), true);
  assert.equal(ctrl._isBrave, true);
  assert.equal(versionCalls, 1);
  await ctrl.detachAll();
});

test('Auto mode gates high-impact actions (JS, uploads, dialog accept) while Autonomous skips prompts; domain allow/block UI works safely', async () => {
  const mock = createMockChrome();
  let onMessage;
  mock.api.runtime.onMessage.addListener = (fn) => {
    onMessage = fn;
  };
  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://app.example.com/dashboard' });

  // 1. Default Auto mode: everyday actions run without approval
  assert.equal(runtime.permissions.mode, 'auto');
  await runtime.dispatchCommand('computer', { tabId, action: 'left_click', coordinate: [10, 10] });
  await runtime.dispatchCommand('form_input', { tabId, ref: 'ref_1', value: 'hello' });
  assert.equal(runtime.permissions.listPending().length, 0);

  // 2. Auto mode: javascript_tool, upload_image, and handle_dialog(accept) require approval
  const jsPromise = runtime.dispatchCommand('javascript_tool', { tabId, text: '1 + 1' });
  await new Promise((r) => setTimeout(r, 5));
  let pending = runtime.permissions.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].summaryKey, 'summaryJavascript');
  assert.equal(pending[0].domain, 'app.example.com');
  await runtime.permissions.resolveApproval(pending[0].id, 'approve');
  assert.deepEqual(await jsPromise, { value: 2 });

  const upPromise = runtime.dispatchCommand('upload_image', { tabId, ref: 'ref_1', files: ['/tmp/a.png'] });
  await new Promise((r) => setTimeout(r, 5));
  pending = runtime.permissions.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].summaryKey, 'summaryUpload');
  await runtime.permissions.resolveApproval(pending[0].id, 'deny');
  await assert.rejects(upPromise, /User denied/);

  const accPromise = runtime.dispatchCommand('handle_dialog', { tabId, action: 'accept' });
  await new Promise((r) => setTimeout(r, 5));
  pending = runtime.permissions.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].summaryKey, 'summaryAcceptDialog');
  await runtime.permissions.resolveApproval(pending[0].id, 'deny');
  await assert.rejects(accPromise, /User denied/);

  // 3. Allow site once -> high-impact action passes automatically until revoked
  await runtime.permissions.allowDomain('app.example.com');
  assert.deepEqual(await runtime.dispatchCommand('javascript_tool', { tabId, text: '3 + 4' }), { value: 7 });

  const sendExtMsg = (msg, sender = { id: mock.api.runtime.id }) =>
    new Promise((resolve) => {
      let responded = false;
      const ret = onMessage(msg, sender, (res) => {
        responded = true;
        resolve(res);
      });
      if (ret === false && !responded) resolve('ignored');
    });

  // Content scripts cannot alter domain lists
  assert.equal(await sendExtMsg({ type: 'agy:block-domain', domain: 'evil.example' }, { id: mock.api.runtime.id, tab: { id: tabId } }), 'ignored');
  assert.equal(await sendExtMsg({ type: 'agy:revoke-allowed-domain', domain: 'app.example.com' }, { id: mock.api.runtime.id, tab: { id: tabId } }), 'ignored');

  // Extension side panel can revoke allowed domain
  const revRes = await sendExtMsg({ type: 'agy:revoke-allowed-domain', domain: 'app.example.com' });
  assert.equal(revRes.ok, true);
  assert.deepEqual(runtime.getPublicState().allowedDomains, []);

  // 4. Autonomous (skip_all) skips confirmation prompts for JS...
  await runtime.permissions.setMode('skip_all');
  assert.deepEqual(await runtime.dispatchCommand('javascript_tool', { tabId, text: '5 * 5' }), { value: 25 });

  // ...but blocked domains (including subdomains) are STILL blocked even in Autonomous mode
  const badRes = await sendExtMsg({ type: 'agy:block-domain', domain: 'not a valid domain!' });
  assert.equal(badRes.ok, false);

  const blkRes = await sendExtMsg({ type: 'agy:block-domain', domain: 'https://Example.com/login' });
  assert.deepEqual(blkRes, { ok: true, domain: 'example.com' });
  assert.deepEqual(runtime.getPublicState().blockedDomains, ['example.com']);
  await assert.rejects(
    runtime.dispatchCommand('read_page', { tabId }),
    /Domain "app\.example\.com" is blocked/,
  );

  // Unblocking restores access
  const unblkRes = await sendExtMsg({ type: 'agy:unblock-domain', domain: 'example.com' });
  assert.equal(unblkRes.ok, true);
  assert.deepEqual(runtime.getPublicState().blockedDomains, []);
  await runtime.dispatchCommand('read_page', { tabId });
  await runtime.cdpInput.detachAll();
});


