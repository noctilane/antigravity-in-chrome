import assert from 'node:assert/strict';
import test from 'node:test';

import { TabGroupManager } from '../extension/background/tab-manager.js';

function createTabsChromeMock() {
  let nextId = 100;
  const groupId = 5;
  let groupExists = false;
  const tabs = new Map();
  const windows = new Map([[1, { id: 1, type: 'normal' }]]);
  const createdListeners = [];
  const removedListeners = [];

  const api = {
    tabGroups: {
      async get(id) {
        if (groupExists && id === groupId) return { id: groupId, title: 'Antigravity' };
        throw new Error('group missing');
      },
      async query({ title }) {
        return groupExists && title === 'Antigravity' ? [{ id: groupId, title }] : [];
      },
      async update() {},
    },
    windows: {
      async get(id) {
        return windows.get(id) ?? null;
      },
      async update() {},
    },
    tabs: {
      async create({ url = 'about:blank', active = true, windowId = 1, openerTabId } = {}) {
        const id = nextId++;
        const tab = { id, url, title: '', active, groupId: -1, windowId, status: 'complete', openerTabId };
        tabs.set(id, tab);
        return { ...tab };
      },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} not found`);
        return { ...t };
      },
      async query(q = {}) {
        const all = [...tabs.values()];
        if (q.groupId !== undefined) return all.filter((t) => t.groupId === q.groupId);
        return all;
      },
      async group({ tabIds }) {
        for (const tid of tabIds) {
          const t = tabs.get(tid);
          const win = windows.get(t?.windowId);
          if (win?.type === 'popup') throw new Error('Tabs in popup windows cannot be grouped');
          groupExists = true;
          if (t) t.groupId = groupId;
        }
        return groupId;
      },
      async ungroup(tid) {
        const t = tabs.get(tid);
        if (t) t.groupId = -1;
      },
      async remove(tid) {
        tabs.delete(tid);
      },
      onCreated: {
        addListener(fn) {
          createdListeners.push(fn);
        },
      },
      onRemoved: {
        addListener(fn) {
          removedListeners.push(fn);
        },
      },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  return { api, tabs, windows, createdListeners, removedListeners };
}

test('P0-1: TabGroupManager auto-adopts child tabs and popups from managed tabs while ignoring unmanaged openers', async () => {
  const mock = createTabsChromeMock();
  const adopted = [];
  const mgr = new TabGroupManager({
    chromeApi: mock.api,
    onChildTabAdopted: (info) => adopted.push(info),
  });

  // Create managed tab #100 and unmanaged personal tab #101
  const managed = await mgr.createTab({ url: 'https://shop.example.com' });
  const personal = await mock.api.tabs.create({ url: 'https://personal.example.com' });

  // Child tab from unmanaged tab must NOT be adopted
  const personalChild = await mock.api.tabs.create({ url: 'https://news.example.com', openerTabId: personal.id });
  assert.deepEqual(await mgr.handleTabCreated(personalChild), { adopted: false });
  assert.equal((await mock.api.tabs.get(personalChild.id)).groupId, -1);

  // target="_blank" child tab from managed tab auto-joins Antigravity group after agent action
  mgr.markAgentAction(managed.tabId);
  const childTab = await mock.api.tabs.create({ url: 'https://item.example.com', openerTabId: managed.tabId });
  const childRes = await mgr.handleTabCreated(childTab);
  assert.equal(childRes.adopted, true);
  assert.equal(childRes.isPopup, false);
  assert.equal((await mock.api.tabs.get(childTab.id)).groupId, managed.groupId);

  // window.open() popup window cannot be tab-grouped, so it is tracked as a managed popup
  mock.windows.set(2, { id: 2, type: 'popup' });
  const popup = await mock.api.tabs.create({
    url: 'https://auth.example.com/oauth',
    windowId: 2,
    openerTabId: managed.tabId,
  });
  const popupRes = await mgr.handleTabCreated(popup);
  assert.equal(popupRes.adopted, true);
  assert.equal(popupRes.isPopup, true);

  const ctx = await mgr.getContext({ includeAllTabs: true });
  assert.equal(ctx.tabs.length, 3);
  const popupEntry = ctx.tabs.find((t) => t.tabId === popup.id);
  assert.equal(popupEntry.managed, true);
  assert.equal(popupEntry.isPopup, true);
  assert.equal(ctx.otherTabs.some((t) => t.tabId === popup.id), false);

  // ensureManagedTab allows popup tab
  assert.equal((await mgr.ensureManagedTab(popup.id)).id, popup.id);

  // getRecentChildTabs filters by sinceTs and openerTabId
  assert.equal(mgr.getRecentChildTabs({ openerTabId: managed.tabId }).length, 2);
  assert.equal(adopted.length, 2);

  // detachOnly removes popup from managed set; handleTabRemoved cleans up too
  await mgr.detachTab(popup.id);
  await assert.rejects(() => mgr.ensureManagedTab(popup.id), /not in the "Antigravity"/);
  mgr.handleTabRemoved(popup.id);
});

test('P0-2: read_page, find, form_input, and computer click pierce iframes with f<frameId>_ref_<n> namespacing and offsets', async () => {
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const mock = createTabsChromeMock();
  const cdpCalls = [];
  const formCalls = [];

  mock.api.runtime = { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } };
  mock.api.storage = { local: { async get() { return {}; }, async set() {}, async remove() {} } };
  mock.api.alarms = { create() {}, onAlarm: { addListener() {} } };
  mock.api.sidePanel = { setPanelBehavior: async () => {} };
  mock.api.action = { setBadgeText() {}, setBadgeBackgroundColor() {} };
  mock.api.tabs.sendMessage = async () => {};
  mock.api.debugger = {
    async attach() {},
    async detach() {},
    async sendCommand(target, method, params = {}) {
      cdpCalls.push({ tabId: target.tabId, method, params });
      return {};
    },
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
  };

  mock.api.scripting = {
    executeScript: async ({ target, func, args = [] }) => {
      if (target.allFrames) {
        return [
          {
            frameId: 0,
            result: {
              url: 'https://checkout.example.com/',
              value: {
                title: 'Checkout',
                url: 'https://checkout.example.com/',
                viewportWidth: 1280,
                viewportHeight: 800,
                tree: '[ref_1] heading "Pay Now"',
                matches: [{ ref: 'ref_1', role: 'heading', name: 'Pay Now', rect: { x: 10, y: 10, width: 100, height: 30 }, center: [60, 25] }],
              },
            },
          },
          {
            frameId: 12,
            result: {
              url: 'https://pay.vendor.example/card',
              value: {
                title: 'Card Frame',
                url: 'https://pay.vendor.example/card',
                tree: '[ref_2] textbox "Card Number"',
                matches: [{ ref: 'ref_2', role: 'textbox', name: 'Card Number', rect: { x: 15, y: 20, width: 200, height: 40 }, center: [115, 40] }],
              },
            },
          },
        ];
      }
      // Single-frame call (either frame 0 offset query or frame 12 interaction)
      if (target.frameIds?.[0] === 12) {
        const [fnName, params] = args;
        if (fnName === 'formInput') {
          formCalls.push({ frameId: 12, params });
          return [{ frameId: 12, result: { value: { ref: params.ref, tag: 'input', value: params.value } } }];
        }
        if (fnName === 'locatePoint') {
          return [{
            frameId: 12,
            result: {
              value: {
                found: true,
                x: 115,
                y: 40,
                rect: { x: 15, y: 20, width: 200, height: 40 },
                frameUrl: 'https://pay.vendor.example/card',
              },
            },
          }];
        }
        if (fnName === 'readPage') {
          return [{ frameId: 12, result: { value: { title: 'Card Frame', url: 'https://pay.vendor.example/card', tree: '[ref_2] textbox "Card Number"' } } }];
        }
        // Frame identity probe used by the iframe permission check
        if (func.toString().includes('globalThis.origin')) {
          return [{ frameId: 12, result: { href: 'https://pay.vendor.example/card', origin: 'https://pay.vendor.example' } }];
        }
      }
      // Frame 0 offset probe
      const src = func.toString();
      if (src.includes('iframe, frame')) {
        return [{ frameId: 0, result: { x: 300, y: 200, resolved: true } }];
      }
      return [{ frameId: 0, result: { width: 1280, height: 800 } }];
    },
  };

  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://checkout.example.com/' });

  const page = await runtime.dispatchCommand('read_page', { tabId });
  assert.equal(page.iframeCount, 1);
  assert.match(page.tree, /\[f12_ref_2\] textbox "Card Number"/);
  assert.match(page.tree, /--- iframe \[frameId=12\] Card Frame ---/);

  const found = await runtime.dispatchCommand('find', { tabId, query: 'Card' });
  const iframeMatch = found.matches.find((m) => m.ref === 'f12_ref_2');
  assert.ok(iframeMatch);
  assert.equal(iframeMatch.frameId, 12);
  assert.deepEqual(iframeMatch.center, [415, 240]); // shifted by frame offset (300, 200)

  const filled = await runtime.dispatchCommand('form_input', { tabId, ref: 'f12_ref_2', value: '4242' });
  assert.equal(filled.ref, 'f12_ref_2');
  assert.equal(filled.frameId, 12);
  assert.equal(formCalls[0].params.ref, 'ref_2');

  const clicked = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'f12_ref_2' });
  assert.equal(clicked.x, 415);
  assert.equal(clicked.y, 240);
  await runtime.cdpInput.detachAll();
});

test('P0-3: wait_for waits for text, text_gone, url_includes, and network_idle, and reports timeout cleanly', async () => {
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const mock = createTabsChromeMock();
  let pageState = { body: 'Loading...', url: 'https://app.example.com/start', ready: false };
  mock.api.runtime = { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } };
  mock.api.storage = { local: { async get() { return {}; }, async set() {}, async remove() {} } };
  mock.api.alarms = { create() {}, onAlarm: { addListener() {} } };
  mock.api.sidePanel = { setPanelBehavior: async () => {} };
  mock.api.action = { setBadgeText() {}, setBadgeBackgroundColor() {} };
  mock.api.tabs.sendMessage = async () => {};
  mock.api.debugger = {
    async attach() {},
    async detach() {},
    async sendCommand() { return {}; },
    onEvent: { addListener() {} },
    onDetach: { addListener() {} },
  };
  mock.api.scripting = {
    executeScript: async ({ args = [] }) => {
      const cond = args[0] || {};
      const hasText = !cond.text || pageState.body.includes(cond.text);
      const goneOk = !cond.text_gone || !pageState.body.includes(cond.text_gone);
      const hasSel = !cond.selector || pageState.ready;
      return [{ result: { hasText, goneOk, hasSel, ok: hasText && goneOk && hasSel } }];
    },
  };

  const runtime = createExtensionRuntime({ chromeApi: mock.api });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://app.example.com/start' });
  mock.tabs.get(tabId).url = pageState.url;

  setTimeout(() => {
    pageState = { body: 'Welcome Dashboard', url: 'https://app.example.com/dashboard', ready: true };
    mock.tabs.get(tabId).url = pageState.url;
  }, 60);

  const okRes = await runtime.dispatchCommand('wait_for', {
    tabId,
    text: 'Welcome',
    text_gone: 'Loading',
    selector: '.ready',
    url_includes: '/dashboard',
    timeout_ms: 2000,
    poll_ms: 50,
  });
  assert.equal(okRes.satisfied, true);
  assert.equal(okRes.textFound, true);
  assert.equal(okRes.textGone, true);
  assert.equal(okRes.selectorFound, true);
  assert.equal(okRes.urlOk, true);

  const timeoutRes = await runtime.dispatchCommand('wait_for', {
    tabId,
    text: 'Never appears',
    timeout_ms: 150,
    poll_ms: 50,
  });
  assert.equal(timeoutRes.satisfied, false);
  assert.equal(timeoutRes.timedOut, true);
  await assert.rejects(() => runtime.dispatchCommand('wait_for', { tabId }), /at least one condition/);
  await runtime.cdpInput.detachAll();
});

test('P0-4: downloads tracks lifecycle, waits, cancels, and copies safely inside workspace roots', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const { executeMcpTool } = await import('../src/mcp/tools.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dl-test-'));
  const dlDir = path.join(tmpDir, 'browser-downloads');
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dlDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const srcFile = path.join(dlDir, 'report.csv');
  fs.writeFileSync(srcFile, 'col1,col2\n1,2\n', 'utf8');
  const symlinkFile = path.join(dlDir, 'link.csv');
  fs.symlinkSync(srcFile, symlinkFile);

  const mock = createTabsChromeMock();
  const dlItems = new Map();
  const onCreated = [];
  const onChanged = [];
  const canceled = [];
  mock.api.runtime = { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } };
  mock.api.storage = { local: { async get() { return {}; }, async set() {}, async remove() {} } };
  mock.api.alarms = { create() {}, onAlarm: { addListener() {} } };
  mock.api.sidePanel = { setPanelBehavior: async () => {} };
  mock.api.action = { setBadgeText() {}, setBadgeBackgroundColor() {} };
  mock.api.tabs.sendMessage = async () => {};
  mock.api.downloads = {
    onCreated: { addListener(fn) { onCreated.push(fn); } },
    onChanged: { addListener(fn) { onChanged.push(fn); } },
    async search(query = {}) {
      let arr = [...dlItems.values()];
      if (query.id !== undefined) arr = arr.filter((d) => d.id === query.id);
      if (query.state) arr = arr.filter((d) => d.state === query.state);
      return arr;
    },
    async cancel(id) {
      canceled.push(id);
      const item = dlItems.get(id);
      if (item) item.state = 'interrupted';
    },
  };

  try {
    const runtime = createExtensionRuntime({ chromeApi: mock.api });
    await runtime.init();
    await runtime.dispatchCommand('tabs_create', { url: 'https://example.com' });

    const item1 = {
      id: 7,
      url: 'https://example.com/report.csv',
      filename: srcFile,
      mime: 'text/csv',
      state: 'in_progress',
      startTime: new Date().toISOString(),
    };
    dlItems.set(7, item1);
    for (const fn of onCreated) fn(item1);

    setTimeout(() => {
      item1.state = 'complete';
      for (const fn of onChanged) fn({ id: 7, state: { current: 'complete' } });
    }, 60);

    const bridge = { callExtension: (method, params) => runtime.dispatchCommand(method, params) };
    const getClientRoots = async () => [{ uri: pathToFileURL(wsDir).href, name: 'ws' }];

    const waitRes = JSON.parse(
      (await executeMcpTool(bridge, 'downloads', { action: 'wait', id: 7, timeout_ms: 2000 }, { getClientRoots }))[0].text,
    );
    assert.equal(waitRes.completed, true);
    assert.equal(waitRes.download.id, 7);

    const dest = path.join(wsDir, 'downloads', 'sub', 'copied-report.csv');
    const copyRes = JSON.parse(
      (await executeMcpTool(bridge, 'downloads', { action: 'copy_to_workspace', id: 7, outputPath: dest }, { getClientRoots }))[0].text,
    );
    assert.equal(copyRes.copied, true);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'col1,col2\n1,2\n');

    // Reject path outside workspace root
    await assert.rejects(
      () => executeMcpTool(bridge, 'downloads', { action: 'copy_to_workspace', id: 7, outputPath: path.join(tmpDir, 'escape.csv') }, { getClientRoots }),
      /only writes inside the project directory/,
    );

    // Reject symlink download source
    const item8 = { id: 8, url: 'https://example.com/link.csv', filename: symlinkFile, state: 'complete', startTime: new Date().toISOString() };
    dlItems.set(8, item8);
    for (const fn of onCreated) fn(item8);
    await new Promise((r) => setImmediate(r)); // download attribution is asynchronous
    await assert.rejects(
      () => executeMcpTool(bridge, 'downloads', { action: 'copy_to_workspace', id: 8 }, { getClientRoots }),
      /symlink/,
    );

    // Cancel active download
    const item9 = { id: 9, url: 'https://example.com/big.zip', filename: '', state: 'in_progress', startTime: new Date().toISOString() };
    dlItems.set(9, item9);
    for (const fn of onCreated) fn(item9);
    await new Promise((r) => setImmediate(r));
    const cancelRes = JSON.parse(
      (await executeMcpTool(bridge, 'downloads', { action: 'cancel', id: 9 }, { getClientRoots }))[0].text,
    );
    assert.equal(cancelRes.canceled, true);
    assert.deepEqual(canceled, [9]);

    const listRes = JSON.parse(
      (await executeMcpTool(bridge, 'downloads', { action: 'list', state: 'complete' }, { getClientRoots }))[0].text,
    );
    assert.equal(listRes.count, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
