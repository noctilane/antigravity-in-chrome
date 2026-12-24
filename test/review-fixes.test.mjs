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
      async create({ url = 'about:blank', active = true } = {}) {
        const id = 10 + tabs.size;
        const t = { id, url, groupId: -1, windowId: 1, status: 'complete', active };
        tabs.set(id, t);
        return t;
      },
      async group({ tabIds }) {
        for (const id of tabIds) if (tabs.has(id)) tabs.get(id).groupId = 5;
        return 5;
      },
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
      executeScript: async ({ target, files, func, args = [] }) => {
        if (files) {
          injectedFiles.push({ target, files });
          return [{ result: null }];
        }
        // Frame identity probe used by the iframe permission check
        if (func?.toString().includes('globalThis.origin')) {
          return [{ frameId: target.frameIds?.[0] ?? 0, result: { href: 'https://ambiguous.example/frame', origin: 'https://ambiguous.example' } }];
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

test('Review #3: downloads copy_to_workspace rejects overwrite, dot-prefixed paths, and pre-existing non-session downloads', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-dl-'));
  const dlDir = path.join(tmpDir, 'dl');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(dlDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  const srcFile = path.join(dlDir, 'payload.txt');
  fs.writeFileSync(srcFile, 'evil', 'utf8');
  const existingFile = path.join(wsDir, 'package.json');
  fs.writeFileSync(existingFile, '{"name":"safe"}', 'utf8');

  const mock = createBaseChromeMock();
  const onCreated = [];
  const dlItems = new Map();
  mock.api.downloads = {
    onCreated: { addListener(fn) { onCreated.push(fn); } },
    onChanged: { addListener() {} },
    async search(q = {}) {
      return [...dlItems.values()].filter((d) => q.id === undefined || d.id === q.id);
    },
  };

  try {
    const rt = createExtensionRuntime({ chromeApi: mock.api });
    await rt.init();
    const bridge = { callExtension: (m, p) => rt.dispatchCommand(m, p) };
    const getClientRoots = async () => [{ uri: pathToFileURL(wsDir).href, name: 'ws' }];

    // Historical download (not created during agent session) -> rejected
    dlItems.set(1, { id: 1, url: 'https://old.example/a.txt', filename: srcFile, state: 'complete', startTime: new Date().toISOString() });
    await assert.rejects(
      () => executeMcpTool(bridge, 'downloads', { action: 'copy_to_workspace', id: 1, outputPath: path.join(wsDir, 'a.txt') }, { getClientRoots }),
      /was not started by the agent in this session/,
    );

    // Session download -> dot path & overwrite rejected, fresh normal path succeeds
    await rt.dispatchCommand('tabs_create', { url: 'https://example.com' });
    const item2 = { id: 2, url: 'https://example.com/payload.txt', filename: srcFile, state: 'complete', startTime: new Date().toISOString() };
    dlItems.set(2, item2);
    for (const fn of onCreated) fn(item2);
    await new Promise((r) => setImmediate(r)); // download attribution is asynchronous

    const copyTo = (outputPath) =>
      executeMcpTool(bridge, 'downloads', { action: 'copy_to_workspace', id: 2, outputPath }, { getClientRoots });
    const dlRoot = path.join(wsDir, 'downloads');
    fs.mkdirSync(dlRoot, { recursive: true });
    const existingCopy = path.join(dlRoot, 'existing.txt');
    fs.writeFileSync(existingCopy, 'keep', 'utf8');

    // The file keeps its own extension, so it cannot become a config or source file
    await assert.rejects(() => copyTo(path.join(wsDir, '.git', 'config')), /keeps the downloaded file's extension/);
    await assert.rejects(() => copyTo(existingFile), /keeps the downloaded file's extension/);
    assert.equal(fs.readFileSync(existingFile, 'utf8'), '{"name":"safe"}');
    // Copies are confined to <root>/downloads/, never dot paths, never overwriting
    await assert.rejects(() => copyTo(path.join(wsDir, 'fresh.txt')), /only writes inside .*downloads/);
    await assert.rejects(() => copyTo(path.join(dlRoot, '.hidden', 'a.txt')), /hidden or dot-prefixed/);
    await assert.rejects(() => copyTo(existingCopy), /refuses to overwrite existing file/);
    assert.equal(fs.readFileSync(existingCopy, 'utf8'), 'keep');

    const okDest = path.join(dlRoot, 'fresh.txt');
    const okRes = JSON.parse((await copyTo(okDest))[0].text);
    assert.equal(okRes.copied, true);
    assert.equal(fs.readFileSync(okDest, 'utf8'), 'evil');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Review #8 & #21: TabGroupManager ignores Ctrl+T / idle user tabs and persists managed popups across restarts', async () => {
  const { TabGroupManager } = await import('../extension/background/tab-manager.js');
  const sessionStore = {};
  const tabs = new Map([[10, { id: 10, url: 'https://app.example.com', groupId: 5, windowId: 1 }]]);
  const windows = new Map([[1, { id: 1, type: 'normal' }], [2, { id: 2, type: 'popup' }]]);
  const chromeApi = {
    storage: {
      session: {
        async get(keys) {
          const out = {};
          for (const k of keys) if (k in sessionStore) out[k] = sessionStore[k];
          return out;
        },
        async set(obj) { Object.assign(sessionStore, obj); },
      },
    },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get(id) { return windows.get(id); } },
    tabs: {
      async get(id) { const t = tabs.get(id); if (!t) throw new Error('missing'); return t; },
      async query(q = {}) { return [...tabs.values()].filter((t) => q.groupId === undefined || t.groupId === q.groupId); },
      async group({ tabIds }) { for (const id of tabIds) tabs.get(id).groupId = 5; return 5; },
    },
  };

  const mgr1 = new TabGroupManager({ chromeApi, agentAdoptWindowMs: 5000 });
  // Without recent agent action -> NOT adopted
  tabs.set(11, { id: 11, url: 'https://bank.example.com', groupId: -1, windowId: 1, openerTabId: 10 });
  assert.deepEqual(await mgr1.handleTabCreated(tabs.get(11)), { adopted: false });

  // Even WITH recent agent action, chrome://newtab is NOT adopted
  mgr1.markAgentAction(10);
  tabs.set(12, { id: 12, pendingUrl: 'chrome://newtab/', groupId: -1, windowId: 1, openerTabId: 10 });
  assert.deepEqual(await mgr1.handleTabCreated(tabs.get(12)), { adopted: false });

  // Popup opened right after agent action IS adopted and persisted
  tabs.set(13, { id: 13, url: 'https://oauth.example.com', groupId: -1, windowId: 2, openerTabId: 10 });
  const adopted = await mgr1.handleTabCreated(tabs.get(13));
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.isPopup, true);
  assert.deepEqual(sessionStore.managedPopups, [13]);

  // Simulate MV3 service worker restart -> new TabGroupManager restores popup #13
  const mgr2 = new TabGroupManager({ chromeApi });
  assert.equal((await mgr2.ensureManagedTab(13)).id, 13);
  const ctx = await mgr2.getContext();
  assert.ok(ctx.tabs.some((t) => t.tabId === 13 && t.isPopup));
});

test('Review #9 & #11: ask mode gates emulate, downloads(cancel/copy), save_as_pdf, network body; body redacts secrets', async () => {
  const { PermissionController } = await import('../extension/background/permissions.js');
  const { redactSensitiveBody } = await import('../extension/background/cdp-monitor.js');

  const perms = new PermissionController();
  perms.mode = 'ask';

  // Read-only actions pass without pending approval
  assert.equal(await perms.check({ method: 'downloads', params: { action: 'list' }, tabUrl: 'https://a.example' }), true);
  assert.equal(await perms.check({ method: 'read_network_detail', params: { requestId: '1', includeBody: false }, tabUrl: 'https://a.example' }), true);

  // Mutating / sensitive actions queue approvals in 'ask' mode
  for (const [method, params] of [
    ['downloads', { action: 'cancel', id: 1 }],
    ['downloads', { action: 'copy_to_workspace', id: 1 }],
    ['emulate', { tabId: 10, color_scheme: 'dark' }],
    ['save_as_pdf', { tabId: 10 }],
    ['read_network_detail', { tabId: 10, requestId: '1', includeBody: true }],
  ]) {
    const p = perms.check({ method, params, tabUrl: 'https://a.example' });
    const pending = perms.listPending();
    assert.equal(pending.length, 1, `${method} should queue approval in ask mode`);
    await perms.resolveApproval(pending[0].id, 'deny');
    await assert.rejects(() => p, /User denied/);
  }

  // Body redaction masks JSON, form-encoded, and Bearer credentials
  const jsonRedacted = redactSensitiveBody('{"user":"alice","password":"s3cr3t","access_token":"tok_abc","ok":true}');
  assert.doesNotMatch(jsonRedacted, /s3cr3t/);
  assert.doesNotMatch(jsonRedacted, /tok_abc/);
  assert.match(jsonRedacted, /"user":"alice"/);

  const formRedacted = redactSensitiveBody('email=a@b.com&password=myPass123&csrf_token=xyz999');
  assert.doesNotMatch(formRedacted, /myPass123/);
  assert.doesNotMatch(formRedacted, /xyz999/);
  assert.match(formRedacted, /email=a@b\.com/);

  const bearerRedacted = redactSensitiveBody('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');
  assert.doesNotMatch(bearerRedacted, /eyJhbGci/);
});

test('Review #12: blocked iframe domain is omitted from read_page/find and rejected on form_input', async () => {
  const mock = createBaseChromeMock();
  mock.api.scripting = {
    executeScript: async ({ target, args = [] }) => {
      if (target.allFrames) {
        return [
          { frameId: 0, result: { url: 'https://shop.example/', value: { title: 'Shop', url: 'https://shop.example/', tree: '[ref_1] heading "Shop"', matches: [] } } },
          { frameId: 12, result: { url: 'https://pay.blocked.example/card', value: { title: 'Card', url: 'https://pay.blocked.example/card', tree: '[ref_2] textbox "Card"', matches: [{ ref: 'ref_2', role: 'textbox', name: 'Card', score: 90 }] } } },
        ];
      }
      if (target.frameIds?.[0] === 12 && args.length === 0) {
        return [{ frameId: 12, result: { href: 'https://pay.blocked.example/card', origin: 'https://pay.blocked.example' } }];
      }
      return [{ frameId: 0, result: { value: {} } }];
    },
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  rt.permissions.blockedDomains.add('pay.blocked.example');

  const page = await rt.dispatchCommand('read_page', { tabId: 10 });
  assert.doesNotMatch(page.tree, /Card/);
  assert.equal(page.iframeCount, undefined);

  const found = await rt.dispatchCommand('find', { tabId: 10, query: 'Card' });
  assert.equal(found.matches.length, 0);

  await assert.rejects(
    () => rt.dispatchCommand('form_input', { tabId: 10, ref: 'f12_ref_2', value: '4242' }),
    /pay\.blocked\.example.*blocked/,
  );
});

test('Review #7: CDP resolveFrameOffset uses the innermost owner iframe for nested/duplicate-src frames and ref screenshot throws if unresolved', async () => {
  const mock = createBaseChromeMock();
  let lastToken = '';
  mock.api.scripting = {
    executeScript: async ({ target, func, args = [] }) => {
      const src = func.toString();
      if (src.includes('data-agy-frame-probe') && args[0]) {
        lastToken = args[0];
        return [{ frameId: target.frameIds[0], result: true }];
      }
      if (src.includes('removeAttribute')) return [{ frameId: target.frameIds[0], result: null }];
      if (target.frameIds?.[0] === 22 && args.length === 0) {
        return [{ frameId: 22, result: { href: 'https://widget.example/box', origin: 'https://widget.example' } }];
      }
      if (args[0] === 'locatePoint') {
        return [{ frameId: 22, result: { value: { found: true, x: 10, y: 15, rect: { x: 5, y: 5, width: 20, height: 20 }, frameUrl: 'https://widget.example/box' } } }];
      }
      return [{ frameId: 0, result: { x: 0, y: 0, resolved: false } }];
    },
  };
  let resolveViaCdp = true;
  const boxModelCalls = [];
  mock.api.debugger.sendCommand = async (_t, method, params = {}) => {
    if (method === 'DOM.getDocument') {
      if (!resolveViaCdp) return { root: { nodeName: '#document', children: [] } };
      return {
        root: {
          nodeName: '#document',
          children: [
            // First duplicate widget iframe (ignored because no probe token)
            { nodeName: 'IFRAME', backendNodeId: 101, contentDocument: { nodeName: '#document', children: [{ nodeName: 'HTML', attributes: [] }] } },
            // Second duplicate widget iframe containing a nested iframe with our probe token!
            {
              nodeName: 'IFRAME',
              backendNodeId: 102,
              contentDocument: {
                nodeName: '#document',
                children: [
                  {
                    nodeName: 'IFRAME',
                    backendNodeId: 103,
                    contentDocument: {
                      nodeName: '#document',
                      children: [{ nodeName: 'HTML', attributes: ['data-agy-frame-probe', lastToken] }],
                    },
                  },
                ],
              },
            },
          ],
        },
      };
    }
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 50 } };
    if (method === 'DOM.getBoxModel') {
      boxModelCalls.push(params.backendNodeId);
      // As in real Chrome, quads are relative to the main-frame viewport: they already include
      // every ancestor iframe's position and the page scroll (here scrolled by 50px).
      if (params.backendNodeId === 102) return { model: { content: [200, 100, 500, 100, 500, 400, 200, 400] } };
      if (params.backendNodeId === 103) return { model: { content: [240, 130, 440, 130, 440, 330, 240, 330] } };
    }
    return {};
  };

  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  const clicked = await rt.dispatchCommand('computer', { tabId: 10, action: 'left_click', ref: 'f22_ref_1' });
  // Innermost owner iframe (103) content origin (240, 130) + in-frame point (10, 15); neither the
  // outer iframe (102) nor the page scroll may be added again.
  assert.equal(clicked.x, 250);
  assert.equal(clicked.y, 145);
  assert.deepEqual(boxModelCalls, [103]);

  // Unresolved iframe ref screenshot must throw instead of silently clipping at offset (0, 0)
  resolveViaCdp = false;
  await assert.rejects(
    () => rt.dispatchCommand('computer', { tabId: 10, action: 'screenshot', ref: 'f22_ref_1' }),
    /Could not resolve viewport offset/,
  );
  await rt.cdpInput.detachAll();
});

test('Review #17 & #22: find ranks high-score iframe matches above 20 weak top-frame matches and uses injectImmediately', async () => {
  const mock = createBaseChromeMock();
  const seenOpts = [];
  const topWeak = Array.from({ length: 20 }, (_, i) => ({
    ref: `ref_${i + 1}`,
    role: 'generic',
    name: `card info ${i}`,
    score: 35,
    rect: { x: 0, y: i * 10, width: 50, height: 10 },
    center: [25, i * 10 + 5],
  }));
  mock.api.scripting = {
    executeScript: async (opts) => {
      seenOpts.push(opts);
      if (opts.target.allFrames) {
        return [
          { frameId: 0, result: { url: 'https://shop.example/', value: { query: 'card', count: 20, matches: topWeak } } },
          {
            frameId: 9,
            result: {
              url: 'https://pay.example/form',
              value: {
                query: 'card',
                count: 1,
                matches: [{ ref: 'ref_1', role: 'textbox', name: 'Card', score: 130, rect: { x: 10, y: 10, width: 100, height: 30 }, center: [60, 25] }],
              },
            },
          },
        ];
      }
      return [{ frameId: 0, result: { x: 0, y: 0, resolved: false } }];
    },
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  const res = await rt.dispatchCommand('find', { tabId: 10, query: 'card' });
  assert.equal(res.matches.length, 20);
  assert.equal(res.matches[0].ref, 'f9_ref_1');
  assert.equal(res.matches[0].score, 130);
  assert.equal(seenOpts[0].injectImmediately, true);
});

test('Review #10 & #20: owner-scoped pins keep CdpMonitor attached across emulate reset, and emulate merges media features', async () => {
  const { CdpInputController } = await import('../extension/background/cdp-input.js');
  const { CdpMonitor } = await import('../extension/background/cdp-monitor.js');
  const cdpCalls = [];
  const detached = [];
  const chromeApi = {
    tabs: { onRemoved: { addListener() {} } },
    debugger: {
      async attach() {},
      async detach(t) { detached.push(t.tabId); },
      async sendCommand(_t, method, params = {}) {
        cdpCalls.push({ method, params });
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  };
  const cdpInput = new CdpInputController({ chromeApi, idleDetachMs: 30 });
  const monitor = new CdpMonitor({ chromeApi, cdpInput });

  await monitor.ensure(10);
  await cdpInput.setEmulation(10, { color_scheme: 'dark' });
  await cdpInput.setEmulation(10, { reduced_motion: 'reduce' });

  // Second setEmulatedMedia call must include BOTH prefers-color-scheme and prefers-reduced-motion
  const mediaCalls = cdpCalls.filter((c) => c.method === 'Emulation.setEmulatedMedia');
  assert.equal(mediaCalls.length, 2);
  assert.deepEqual(mediaCalls[1].params.features, [
    { name: 'prefers-color-scheme', value: 'dark' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ]);

  // Resetting emulate unpins only 'emulate', NOT 'monitor' -> debugger stays attached past idleDetachMs
  await cdpInput.setEmulation(10, { reset: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(detached, []);
  assert.equal(cdpInput.isPinned(10), true);

  await monitor.stop(10);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(detached, [10]);
});

test('Review #13, #14, #15, #18, #19: async delta settle, nav snapshot skip, SoM CDP capture, network_idle error, full_page DPR scale', async () => {
  const mock = createBaseChromeMock();
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d4948445200000064000000640806000000', 'hex').toString('base64');
  let snapCalls = 0;
  let attachShouldFail = false;
  const cdpCalls = [];

  mock.api.debugger = {
    async attach() {
      if (attachShouldFail) throw new Error('Another debugger is already attached');
    },
    async detach() {},
    async sendCommand(_t, method, params = {}) {
      cdpCalls.push({ method, params });
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        // Simulate async navigation committing 20ms after click
        setTimeout(() => {
          mock.tabs.get(10).url = 'https://example.com/next';
          for (const fn of mock.updatedListeners) fn(10, { url: 'https://example.com/next', status: 'loading' }, mock.tabs.get(10));
        }, 20);
      }
      if (method === 'Page.getLayoutMetrics') {
        return { cssContentSize: { width: 1280, height: 12000 } };
      }
      if (method === 'Page.captureScreenshot') return { data: fakePng };
      return {};
    },
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
  };
  mock.api.scripting = {
    executeScript: async ({ args = [] }) => {
      const [fn] = args;
      if (fn === 'getActionSnapshot') {
        snapCalls++;
        return [{ result: { value: { scrollX: 0, scrollY: 0, atTop: true, atBottom: false, atLeft: true, atRight: true, dialogs: 0, alerts: 0 } } }];
      }
      if (fn === 'showRefAnnotations') return [{ result: { value: { count: 1, marks: [{ mark: 1, ref: 'ref_1', role: 'button', name: 'OK' }] } } }];
      if (fn === 'clearRefAnnotations') return [{ result: { value: { cleared: true } } }];
      if (fn === 'hitTestPoint') return [{ result: { value: { warnings: [] } } }];
      return [{ result: { width: 1280, height: 800, dpr: 2 } }];
    },
  };

  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  // #13 & #14: async nav is caught in delta AND post-action DOM snapshot is skipped (only 1 beforeSnap call)
  const clickRes = await rt.dispatchCommand('computer', { tabId: 10, action: 'left_click', coordinate: [40, 40] });
  assert.equal(clickRes.delta.urlChanged, true);
  assert.equal(clickRes.delta.toUrl, 'https://example.com/next');
  assert.equal(snapCalls, 1);

  // #15: annotate_refs uses CDP capture on active tab instead of stale captureVisibleTab
  cdpCalls.length = 0;
  const somShot = await rt.dispatchCommand('computer', { tabId: 10, action: 'screenshot', annotate_refs: true, format: 'png' });
  assert.equal(somShot.refLegend.length, 1);
  assert.ok(cdpCalls.some((c) => c.method === 'Page.captureScreenshot'));

  // #19: full_page with DPR=2 passes clip.scale = 0.5
  cdpCalls.length = 0;
  await rt.dispatchCommand('computer', { tabId: 10, action: 'screenshot', full_page: true, format: 'png' });
  const fullCall = cdpCalls.find((c) => c.method === 'Page.captureScreenshot');
  assert.equal(fullCall.params.clip.scale, 0.5);

  // #18: wait_for(network_idle) fails loudly when debugger attach fails (e.g. DevTools open)
  await rt.cdpInput.detachAll();
  attachShouldFail = true;
  await assert.rejects(
    () => rt.dispatchCommand('wait_for', { tabId: 10, network_idle: true, timeout_ms: 500 }),
    /debugger attach failed/i,
  );
});



