import assert from 'node:assert/strict';
import test from 'node:test';

import { CdpMonitor, maskHeaders } from '../extension/background/cdp-monitor.js';

function createDebuggerMock({ onSendCdp } = {}) {
  const events = [];
  const sent = [];
  const cdpInput = {
    pinned: new Set(),
    pin(tabId) { this.pinned.add(tabId); },
    unpin(tabId) { this.pinned.delete(tabId); },
    async sendCdp(tabId, method, params = {}) {
      sent.push({ tabId, method, params });
      if (onSendCdp) return onSendCdp(tabId, method, params);
      return {};
    },
  };
  const chromeApi = {
    debugger: {
      onEvent: { addListener(fn) { events.push(fn); } },
      onDetach: { addListener() {} },
    },
    tabs: { onRemoved: { addListener() {} } },
  };
  return {
    chromeApi,
    cdpInput,
    sent,
    emit(tabId, method, params) {
      for (const fn of events) fn({ tabId }, method, params);
    },
  };
}

test('P1-5: CdpMonitor captures requestId, masks sensitive headers, and retrieves clipped response body', async () => {
  const dbg = createDebuggerMock({
    onSendCdp(_tabId, method, params) {
      if (method === 'Network.getResponseBody' && params.requestId === 'req-42') {
        return { body: `{"token":"ok","pad":"${'x'.repeat(500)}"}`, base64Encoded: false };
      }
      return {};
    },
  });
  const monitor = new CdpMonitor({ chromeApi: dbg.chromeApi, cdpInput: dbg.cdpInput });
  await monitor.ensure(10);

  const netEnable = dbg.sent.find((c) => c.method === 'Network.enable');
  assert.ok(netEnable.params.maxTotalBufferSize > 0);
  assert.ok(netEnable.params.maxResourceBufferSize > 0);

  dbg.emit(10, 'Network.requestWillBeSent', {
    requestId: 'req-42',
    type: 'XHR',
    wallTime: 1700000000,
    timestamp: 1.0,
    request: {
      method: 'POST',
      url: 'https://api.example.com/v1/items',
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=abc',
        'X-Api-Key': 'key-123',
        'Content-Type': 'application/json',
      },
      postData: '{"name":"widget"}',
    },
  });
  dbg.emit(10, 'Network.responseReceived', {
    requestId: 'req-42',
    response: {
      status: 201,
      statusText: 'Created',
      mimeType: 'application/json',
      headers: {
        'Set-Cookie': 'session=xyz; HttpOnly',
        'Content-Type': 'application/json',
      },
    },
  });
  dbg.emit(10, 'Network.loadingFinished', {
    requestId: 'req-42',
    timestamp: 1.125,
    encodedDataLength: 520,
  });

  const summary = monitor.readNetwork(10);
  assert.equal(summary.requests.length, 1);
  assert.equal(summary.requests[0].requestId, 'req-42');
  assert.equal(summary.requests[0].durationMs, 125);

  const detail = await monitor.readNetworkDetail(10, 'req-42', { maxBodyChars: 256 });
  assert.equal(detail.requestHeaders.Authorization, '[REDACTED]');
  assert.equal(detail.requestHeaders.Cookie, '[REDACTED]');
  assert.equal(detail.requestHeaders['X-Api-Key'], '[REDACTED]');
  assert.equal(detail.requestHeaders['Content-Type'], 'application/json');
  assert.equal(detail.responseHeaders['Set-Cookie'], '[REDACTED]');
  assert.equal(detail.postData, '{"name":"widget"}');
  assert.equal(detail.encodedDataLength, 520);
  assert.equal(detail.bodyTruncated, true);
  assert.equal(detail.body.length, 256);

  assert.equal(maskHeaders({ 'x-csrf-token': 't' })['x-csrf-token'], '[REDACTED]');
  await assert.rejects(() => monitor.readNetworkDetail(10, 'missing-id'), /not found/);
});

test('P1-6: showRefAnnotations draws numbered badges and handleComputer always clears them', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../extension/content/dom-agent.js', import.meta.url), 'utf8');
  const sandbox = {};
  vm.runInNewContext(src, sandbox);

  const appended = [];
  let removed = false;
  let overlayEl = null;
  const mkNode = (tag, attrs = {}, rect = null, text = '') => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      id: attrs.id || '',
      style: {},
      children: [],
      childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
      getBoundingClientRect() { return rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
      closest() { return null; },
      appendChild(child) { this.children.push(child); },
      remove() { removed = true; overlayEl = null; },
    };
    return node;
  };
  const btn = mkNode('button', {}, { left: 20, top: 30, right: 120, bottom: 60, width: 100, height: 30 }, 'Save');
  const hiddenBtn = mkNode('button', { 'aria-hidden': 'true' }, { left: 20, top: 80, right: 120, bottom: 110, width: 100, height: 30 }, 'Hidden');
  const offscreen = mkNode('a', { href: '/more' }, { left: 20, top: 950, right: 120, bottom: 980, width: 100, height: 30 }, 'More');
  const body = mkNode('body');
  body.children = [btn, hiddenBtn, offscreen];
  const docEl = {
    nodeType: 1,
    tagName: 'HTML',
    clientWidth: 1280,
    clientHeight: 800,
    children: [body],
    appendChild(el) { overlayEl = el; appended.push(el); },
  };
  const doc = {
    body,
    documentElement: docEl,
    defaultView: { innerWidth: 1280, innerHeight: 800, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    createElement: (tag) => mkNode(tag),
    getElementById: (id) => (overlayEl && overlayEl.id === id ? overlayEl : null),
  };

  const agent = sandbox.__agyCreateDomAgent(doc);
  const res = agent.showRefAnnotations();
  assert.equal(res.count, 1);
  assert.equal(res.marks[0].mark, 1);
  assert.equal(res.marks[0].role, 'button');
  assert.equal(res.marks[0].name, 'Save');
  assert.match(res.marks[0].ref, /^ref_\d+$/);
  assert.ok(overlayEl);
  assert.equal(appended.length, 1);

  const clr = agent.clearRefAnnotations();
  assert.equal(clr.cleared, true);
  assert.equal(removed, true);

  // Verify handleComputer always calls clearRefAnnotations even when captureScreenshot throws
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const calls = [];
  const tabs = new Map([[10, { id: 10, url: 'https://example.com', groupId: 5, windowId: 1, status: 'complete' }]]);
  const api = {
    runtime: { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } },
    storage: { local: { async get() { return {}; }, async set() {}, async remove() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get() { return { id: 1, type: 'normal' }; }, async update() {} },
    tabs: {
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async sendMessage() {},
      onCreated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_t, method) {
        if (method === 'Page.captureScreenshot') throw new Error('boom');
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: {
      executeScript: async ({ args = [] }) => {
        const [fn] = args;
        calls.push(fn);
        if (fn === 'showRefAnnotations') return [{ result: { value: { count: 1, marks: [{ mark: 1, ref: 'ref_1', role: 'button', name: 'Go' }] } } }];
        if (fn === 'clearRefAnnotations') return [{ result: { value: { cleared: true } } }];
        return [{ result: { width: 1280, height: 800 } }];
      },
    },
  };
  const rt = createExtensionRuntime({ chromeApi: api });
  await rt.init();
  await assert.rejects(() => rt.dispatchCommand('computer', { tabId: 10, action: 'screenshot', annotate_refs: true }), /boom/);
  assert.ok(calls.includes('showRefAnnotations'));
  assert.ok(calls.includes('clearRefAnnotations'));
  await rt.cdpInput.detachAll();
});

test('P1-7: getActionSnapshot reports scroll reach and performComputerInput attaches compact action deltas', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../extension/content/dom-agent.js', import.meta.url), 'utf8');
  const sandbox = {};
  vm.runInNewContext(src, sandbox);

  let scrollY = 0;
  let dialogOpen = false;
  const dialogNode = { nodeType: 1, tagName: 'DIV', attrs: { role: 'dialog' }, getAttribute: (k) => (k === 'role' ? 'dialog' : null) };
  const doc = {
    body: { nodeType: 1, tagName: 'BODY', scrollWidth: 1280, scrollHeight: 2000 },
    documentElement: { nodeType: 1, tagName: 'HTML', clientWidth: 1280, clientHeight: 800, scrollWidth: 1280, scrollHeight: 2000 },
    defaultView: {
      location: { href: 'https://example.com/list' },
      innerWidth: 1280,
      innerHeight: 800,
      get scrollX() { return 0; },
      get scrollY() { return scrollY; },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
    querySelectorAll: (sel) => (sel.includes('dialog') && dialogOpen ? [dialogNode] : []),
  };
  const agent = sandbox.__agyCreateDomAgent(doc);
  const s0 = agent.getActionSnapshot();
  assert.equal(s0.atTop, true);
  assert.equal(s0.atBottom, false);
  assert.equal(s0.dialogs, 0);

  scrollY = 1200;
  dialogOpen = true;
  const s1 = agent.getActionSnapshot();
  assert.equal(s1.atTop, false);
  assert.equal(s1.atBottom, true);
  assert.equal(s1.dialogs, 1);

  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const tabs = new Map([[10, { id: 10, url: 'https://example.com/a', groupId: 5, windowId: 1, status: 'complete' }]]);
  let snapCount = 0;
  const api = {
    runtime: { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } },
    storage: { local: { async get() { return {}; }, async set() {}, async remove() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get() { return { id: 1, type: 'normal' }; }, async update() {} },
    tabs: {
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async sendMessage() {},
      onCreated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_t, method, params) {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          tabs.get(10).url = 'https://example.com/b';
        }
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: {
      executeScript: async ({ args = [] }) => {
        const [fn] = args;
        if (fn === 'getActionSnapshot') {
          snapCount++;
          // calls 1-2: scroll before/after; call 3: click1 before (nav skips after); calls 4-5: click2 before/after
          if (snapCount === 1) return [{ result: { value: { scrollX: 0, scrollY: 0, atTop: true, atBottom: false, atLeft: true, atRight: true, dialogs: 0, alerts: 0 } } }];
          if (snapCount <= 4) return [{ result: { value: { scrollX: 0, scrollY: 360, atTop: false, atBottom: false, atLeft: true, atRight: true, dialogs: 0, alerts: 0 } } }];
          return [{ result: { value: { scrollX: 0, scrollY: 360, atTop: false, atBottom: false, atLeft: true, atRight: true, dialogs: 1, alerts: 0 } } }];
        }
        if (fn === 'hitTestPoint') return [{ result: { value: { warnings: [] } } }];
        return [{ result: { width: 1280, height: 800 } }];
      },
    },
  };
  const rt = createExtensionRuntime({ chromeApi: api });
  await rt.init();

  const scrollRes = await rt.dispatchCommand('computer', { tabId: 10, action: 'scroll', scroll_direction: 'down', scroll_amount: 3 });
  assert.equal(scrollRes.scrolled, true);
  assert.deepEqual(scrollRes.scrollDelta, { x: 0, y: 360 });
  assert.equal(scrollRes.atTop, false);

  const clickRes = await rt.dispatchCommand('computer', { tabId: 10, action: 'left_click', coordinate: [50, 50] });
  assert.equal(clickRes.delta.urlChanged, true);
  assert.equal(clickRes.delta.fromUrl, 'https://example.com/a');
  assert.equal(clickRes.delta.toUrl, 'https://example.com/b');

  // Second click stays on same URL and opens an in-page dialog -> dialogsDelta reported
  const dialogClick = await rt.dispatchCommand('computer', { tabId: 10, action: 'left_click', coordinate: [60, 60] });
  assert.equal(dialogClick.delta.dialogsDelta, 1);
  await rt.cdpInput.detachAll();
});

test('P1-8: computer screenshot supports full_page (capped at 16000px) and element ref clipping', async () => {
  const { createExtensionRuntime } = await import('../extension/background/service-worker.js');
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d4948445200000064000000640806000000', 'hex').toString('base64');
  const cdpCalls = [];
  const tabs = new Map([[10, { id: 10, url: 'https://example.com/long', groupId: 5, windowId: 1, status: 'complete', active: true }]]);
  const api = {
    runtime: { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } },
    storage: { local: { async get() { return {}; }, async set() {}, async remove() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get() { return { id: 1, type: 'normal' }; }, async update() {} },
    tabs: {
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async sendMessage() {},
      onCreated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_t, method, params = {}) {
        cdpCalls.push({ method, params });
        if (method === 'Page.getLayoutMetrics') {
          return { cssContentSize: { width: 1280, height: 22000 }, cssVisualViewport: { pageX: 0, pageY: 500 } };
        }
        if (method === 'Page.captureScreenshot') return { data: fakePng };
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: {
      executeScript: async ({ args = [] }) => {
        const [fn] = args;
        if (fn === 'locatePoint') {
          return [{ result: { value: { found: true, x: 150, y: 80, rect: { x: 100, y: 40, width: 100, height: 80 } } } }];
        }
        return [{ result: { width: 1280, height: 800 } }];
      },
    },
  };
  const rt = createExtensionRuntime({ chromeApi: api });
  await rt.init();

  const fullShot = await rt.dispatchCommand('computer', { tabId: 10, action: 'screenshot', full_page: true, format: 'png' });
  assert.equal(fullShot.fullPage, true);
  assert.equal(fullShot.truncated, true);
  const fullCall = cdpCalls.find((c) => c.method === 'Page.captureScreenshot');
  assert.equal(fullCall.params.captureBeyondViewport, true);
  assert.equal(fullCall.params.clip.height, 16000);

  cdpCalls.length = 0;
  const elShot = await rt.dispatchCommand('computer', { tabId: 10, action: 'screenshot', ref: 'ref_5', format: 'png' });
  assert.deepEqual(elShot.region, [100, 40, 200, 120]);
  const elCall = cdpCalls.find((c) => c.method === 'Page.captureScreenshot');
  assert.deepEqual(elCall.params.clip, { x: 100, y: 540, width: 100, height: 80, scale: 1 });
  await rt.cdpInput.detachAll();
});

test('P1-9: formInput supports <select multiple> arrays and date/time/range/color inputs', async () => {
  const fs = await import('node:fs');
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../extension/content/dom-agent.js', import.meta.url), 'utf8');
  const sandbox = { Event: class { constructor(type, opts) { this.type = type; this.opts = opts; } } };
  vm.runInNewContext(src, sandbox);

  const mkEvents = () => {
    const fired = [];
    return { fired, dispatchEvent(e) { fired.push(e.type); } };
  };
  const optA = { value: 'a', textContent: 'Alpha', selected: true };
  const optB = { value: 'b', textContent: 'Beta', selected: false };
  const optC = { value: 'c', textContent: 'Gamma', selected: false };
  const selEv = mkEvents();
  const multiSelect = {
    nodeType: 1,
    tagName: 'SELECT',
    multiple: true,
    value: 'a',
    options: [optA, optB, optC],
    getAttribute: (k) => (k === 'multiple' ? '' : null),
    dispatchEvent: selEv.dispatchEvent,
    scrollIntoView() {},
    focus() {},
  };
  const dateEv = mkEvents();
  const dateInput = {
    nodeType: 1,
    tagName: 'INPUT',
    type: 'date',
    value: '',
    getAttribute: (k) => (k === 'type' ? 'date' : null),
    dispatchEvent: dateEv.dispatchEvent,
    scrollIntoView() {},
    focus() {},
  };
  const rangeEv = mkEvents();
  const rangeInput = {
    nodeType: 1,
    tagName: 'INPUT',
    type: 'range',
    value: '0',
    getAttribute: (k) => (k === 'type' ? 'range' : null),
    dispatchEvent: rangeEv.dispatchEvent,
    scrollIntoView() {},
    focus() {},
  };
  const body = { nodeType: 1, tagName: 'BODY', children: [multiSelect, dateInput, rangeInput] };
  const doc = {
    body,
    documentElement: { nodeType: 1, tagName: 'HTML', clientWidth: 1280, clientHeight: 800, children: [body] },
    defaultView: { Event: sandbox.Event, innerWidth: 1280, innerHeight: 800, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
  };
  const agent = sandbox.__agyCreateDomAgent(doc);
  agent.readPage({});
  const msRes = agent.formInput({ ref: 'ref_1', value: ['b', 'gamma'] });
  assert.equal(msRes.multiple, true);
  assert.deepEqual([...msRes.values], ['b', 'c']);
  assert.equal(optA.selected, false);
  assert.equal(optB.selected, true);
  assert.equal(optC.selected, true);
  assert.deepEqual([...selEv.fired], ['input', 'change']);
  assert.throws(() => agent.formInput({ ref: 'ref_1', value: ['missing'] }), /not found/);

  const dRes = agent.formInput({ ref: 'ref_2', value: '2026-12-25' });
  assert.equal(dRes.type, 'date');
  assert.equal(dRes.value, '2026-12-25');
  assert.deepEqual([...dateEv.fired], ['input', 'change']);

  const rRes = agent.formInput({ ref: 'ref_3', value: 75 });
  assert.equal(rRes.type, 'range');
  assert.equal(rRes.value, '75');
  assert.deepEqual([...rangeEv.fired], ['input', 'change']);
});

