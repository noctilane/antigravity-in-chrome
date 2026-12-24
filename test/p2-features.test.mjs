import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

function createRuntimeMock() {
  const tabs = new Map([[10, { id: 10, url: 'https://example.com', groupId: 5, windowId: 1, status: 'complete', active: true }]]);
  const msgListeners = [];
  const removedListeners = [];
  const sentMessages = [];
  const cdpCalls = [];
  const api = {
    runtime: {
      id: 'ckbboikabkmdigmlfbejkkcefbahifjc',
      sendMessage: async () => {},
      onMessage: { addListener(fn) { msgListeners.push(fn); } },
    },
    storage: { local: { async get() { return {}; }, async set() {}, async remove() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get() { return { id: 1, type: 'normal' }; }, async update() {} },
    tabs: {
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async update(id, props) { Object.assign(tabs.get(id) || {}, props); return tabs.get(id); },
      async sendMessage(tabId, msg) { sentMessages.push({ tabId, msg }); },
      onCreated: { addListener() {} },
      onRemoved: { addListener(fn) { removedListeners.push(fn); } },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_t, method, params = {}) {
        cdpCalls.push({ method, params });
        if (method === 'Page.printToPDF') return { data: Buffer.from('%PDF-1.4\n%%EOF').toString('base64') };
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  };
  return { api, tabs, msgListeners, removedListeners, sentMessages, cdpCalls };
}

test('P2-10: request_user_action sends overlay prompt, ignores mismatched tabId, resolves Continue/Cancel/Stop', async () => {
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const mock = createRuntimeMock();
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  const p1 = rt.dispatchCommand('request_user_action', { tabId: 10, message: 'Complete 2FA login', timeout_ms: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  const promptMsg = mock.sentMessages.find((m) => m.msg.type === 'agy:overlay-prompt');
  assert.ok(promptMsg);
  const { requestId } = promptMsg.msg;

  // Mismatched tabId must be ignored
  for (const fn of mock.msgListeners) {
    fn({ type: 'agy:user-action-response', requestId, action: 'continue' }, { id: mock.api.runtime.id, tab: { id: 99 } }, () => {});
  }
  // Matching tabId resolves as 'continued'
  for (const fn of mock.msgListeners) {
    fn({ type: 'agy:user-action-response', requestId, action: 'continue' }, { id: mock.api.runtime.id, tab: { id: 10 } }, () => {});
  }
  const res1 = await p1;
  assert.equal(res1.status, 'continued');
  assert.ok(mock.sentMessages.some((m) => m.msg.type === 'agy:overlay-prompt-clear'));

  // Emergency stop resolves pending prompt as 'stopped'
  const p2 = rt.dispatchCommand('request_user_action', { tabId: 10, message: 'Confirm checkout', timeout_ms: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  await rt.emergencyStop();
  const res2 = await p2;
  assert.equal(res2.status, 'stopped');
  rt.resume();

  // Tab close resolves pending prompt as 'tab_closed'
  const p3 = rt.dispatchCommand('request_user_action', { tabId: 10, message: 'Sign doc', timeout_ms: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  for (const fn of mock.removedListeners) fn(10);
  const res3 = await p3;
  assert.equal(res3.status, 'tab_closed');
});

test('P2-11: emulate applies viewport, media, timezone, locale overrides and resets cleanly', async () => {
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const mock = createRuntimeMock();
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  const res = await rt.dispatchCommand('emulate', {
    tabId: 10,
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
    color_scheme: 'dark',
    reduced_motion: 'reduce',
    timezone: 'Asia/Seoul',
    locale: 'ko-KR',
  });
  assert.equal(res.emulated, true);
  assert.deepEqual(res.applied.viewport, { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  assert.equal(mock.cdpCalls.some((c) => c.method === 'Emulation.setDeviceMetricsOverride'), true);
  assert.equal(mock.cdpCalls.some((c) => c.method === 'Emulation.setEmulatedMedia'), true);
  assert.equal(mock.cdpCalls.some((c) => c.method === 'Emulation.setTimezoneOverride'), true);
  assert.equal(mock.cdpCalls.some((c) => c.method === 'Emulation.setLocaleOverride'), true);

  mock.cdpCalls.length = 0;
  const resetRes = await rt.dispatchCommand('emulate', { tabId: 10, reset: true });
  assert.equal(resetRes.reset, true);
  assert.equal(mock.cdpCalls.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride'), true);
  await assert.rejects(() => rt.dispatchCommand('emulate', { tabId: 10 }), /at least one override/);
});

test('P2-12: save_as_pdf exports PDF inside workspace roots and rejects escapes or non-.pdf paths', async () => {
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const { executeMcpTool } = await import('../src/mcp/tools.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pdf-test-'));
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    const mock = createRuntimeMock();
    const rt = createExtensionRuntime({ chromeApi: mock.api });
    await rt.init();
    const bridge = { callExtension: (method, params) => rt.dispatchCommand(method, params) };
    const getClientRoots = async () => [{ uri: pathToFileURL(wsDir).href, name: 'ws' }];

    const outPath = path.join(wsDir, 'out', 'invoice.pdf');
    const res = JSON.parse(
      (await executeMcpTool(bridge, 'save_as_pdf', { tabId: 10, outputPath: outPath, landscape: true, scale: 0.9 }, { getClientRoots }))[0].text,
    );
    assert.equal(res.saved, true);
    assert.equal(fs.readFileSync(outPath, 'utf8'), '%PDF-1.4\n%%EOF');
    const call = mock.cdpCalls.find((c) => c.method === 'Page.printToPDF');
    assert.equal(call.params.landscape, true);
    assert.equal(call.params.scale, 0.9);

    await assert.rejects(
      () => executeMcpTool(bridge, 'save_as_pdf', { tabId: 10, outputPath: path.join(wsDir, 'bad.txt') }, { getClientRoots }),
      /\.pdf/,
    );
    await assert.rejects(
      () => executeMcpTool(bridge, 'save_as_pdf', { tabId: 10, outputPath: path.join(tmpDir, 'escape.pdf') }, { getClientRoots }),
      /only writes inside the project directory/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


