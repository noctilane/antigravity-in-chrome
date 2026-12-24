import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

import { executeMcpTool } from '../src/mcp/tools.mjs';
import { createExtensionRuntime } from '../extension/background/service-worker.js';

function createBaseChromeMock() {
  const tabs = new Map([[10, { id: 10, url: 'https://example.com', groupId: 5, windowId: 1, status: 'complete', active: true }]]);
  const msgListeners = [];
  const updatedListeners = [];
  const removedListeners = [];
  const sentMessages = [];
  const windowUpdates = [];
  const injectedFiles = [];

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
    windows: {
      async get() { return { id: 1, type: 'normal' }; },
      async update(id, props) { windowUpdates.push({ id, props }); },
    },
    tabs: {
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async update(id, props) { Object.assign(tabs.get(id) || {}, props); return tabs.get(id); },
      async sendMessage(tabId, msg) { sentMessages.push({ tabId, msg }); },
      onCreated: { addListener() {} },
      onRemoved: { addListener(fn) { removedListeners.push(fn); } },
      onUpdated: { addListener(fn) { updatedListeners.push(fn); }, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand() { return {}; },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: {
      executeScript: async ({ target, files, args = [] }) => {
        if (files) {
          injectedFiles.push({ target, files });
          return [{ result: null }];
        }
        const [fn] = args;
        if (fn === 'locatePoint') {
          return [{ frameId: target.frameIds?.[0] ?? 0, result: { value: { found: true, x: 50, y: 20, rect: { x: 10, y: 10, width: 80, height: 20 }, frameUrl: 'https://ambiguous.example/frame' } } }];
        }
        if (fn === 'syntheticDomAction') {
          return [{ frameId: target.frameIds?.[0] ?? 0, result: { value: { synthetic: true, action: args[1]?.action } } }];
        }
        return [{ result: { x: 0, y: 0, resolved: false } }];
      },
    },
  };
  return { api, tabs, msgListeners, updatedListeners, removedListeners, sentMessages, windowUpdates, injectedFiles };
}

test('Review #1: unresolved iframe offset falls back to syntheticDomAction without withWarnings TDZ error', async () => {
  const mock = createBaseChromeMock();
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  const res = await rt.dispatchCommand('computer', { tabId: 10, action: 'left_click', ref: 'f12_ref_3' });
  assert.equal(res.synthetic, true);
  assert.equal(res.action, 'left_click');
});

test('Review #2: <select multiple> does not invoke value setter that clears other selected options', () => {
  const src = fs.readFileSync(new URL('../extension/content/dom-agent.js', import.meta.url), 'utf8');
  const sandbox = { Event: class { constructor(type, opts) { this.type = type; this.opts = opts; } } };
  vm.runInNewContext(src, sandbox);

  const opts = [
    { value: 'a', textContent: 'A', selected: false },
    { value: 'b', textContent: 'B', selected: false },
    { value: 'c', textContent: 'C', selected: false },
  ];
  // Simulate real browser HTMLSelectElement.value setter clearing all other options
  const multiSelect = {
    nodeType: 1,
    tagName: 'SELECT',
    multiple: true,
    options: opts,
    get value() { return opts.find((o) => o.selected)?.value ?? ''; },
    set value(v) { for (const o of opts) o.selected = o.value === v; },
    getAttribute: (k) => (k === 'multiple' ? '' : null),
    dispatchEvent() {},
    scrollIntoView() {},
    focus() {},
  };
  const body = { nodeType: 1, tagName: 'BODY', children: [multiSelect] };
  const doc = {
    body,
    documentElement: { nodeType: 1, tagName: 'HTML', clientWidth: 1280, clientHeight: 800, children: [body] },
    defaultView: { Event: sandbox.Event, innerWidth: 1280, innerHeight: 800, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
  };
  const agent = sandbox.__agyCreateDomAgent(doc);
  agent.readPage({});
  const res = agent.formInput({ ref: 'ref_1', value: ['a', 'c'] });
  assert.deepEqual([...res.values], ['a', 'c']);
  assert.equal(opts[0].selected, true);
  assert.equal(opts[1].selected, false);
  assert.equal(opts[2].selected, true);
});

test('Review #4: executeMcpTool passes extended timeoutMs to bridgeClient for request_user_action and downloads(wait)', async () => {
  const calls = [];
  const bridge = {
    async callExtension(method, params, opts) {
      calls.push({ method, params, opts });
      return { ok: true };
    },
  };
  await executeMcpTool(bridge, 'request_user_action', { tabId: 1, message: 'Login' });
  assert.equal(calls[0].opts.timeoutMs, 135_000);

  await executeMcpTool(bridge, 'request_user_action', { tabId: 1, message: 'Login', timeout_ms: 300_000 });
  assert.equal(calls[1].opts.timeoutMs, 315_000);

  await executeMcpTool(bridge, 'downloads', { action: 'wait', timeout_ms: 120_000 });
  assert.equal(calls[2].opts.timeoutMs, 135_000);
});

test('Review #5 & #6: request_user_action focuses window, injects overlay on demand, and re-displays prompt on navigation', async () => {
  const mock = createBaseChromeMock();
  let failFirst = true;
  mock.api.tabs.sendMessage = async (tabId, msg) => {
    if (msg.type === 'agy:overlay-prompt' && failFirst) {
      failFirst = false;
      throw new Error('Receiving end does not exist');
    }
    mock.sentMessages.push({ tabId, msg });
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  const p = rt.dispatchCommand('request_user_action', { tabId: 10, message: 'Sign in', timeout_ms: 5000 });
  await new Promise((r) => setTimeout(r, 25));

  // #5: window actually focused via focus_window: true
  assert.ok(mock.windowUpdates.some((w) => w.id === 1 && w.props.focused === true));
  // #6: overlay.js injected when initial sendMessage failed, then prompt sent
  assert.ok(mock.injectedFiles.some((i) => i.files.includes('content/overlay.js')));
  const firstPrompt = mock.sentMessages.find((m) => m.msg.type === 'agy:overlay-prompt');
  assert.ok(firstPrompt);

  // #6: navigation completes -> prompt re-sent
  for (const fn of mock.updatedListeners) fn(10, { status: 'complete' }, { id: 10, url: 'https://example.com/2fa' });
  await new Promise((r) => setTimeout(r, 20));
  const prompts = mock.sentMessages.filter((m) => m.msg.type === 'agy:overlay-prompt');
  assert.equal(prompts.length, 2);

  // Complete handoff
  for (const fn of mock.msgListeners) {
    fn({ type: 'agy:user-action-response', requestId: firstPrompt.msg.requestId, action: 'continue' }, { id: mock.api.runtime.id, tab: { id: 10 } }, () => {});
  }
  const res = await p;
  assert.equal(res.status, 'continued');
});
