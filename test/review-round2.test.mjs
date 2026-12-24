import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { CdpInputController } from '../extension/background/cdp-input.js';
import {
  CdpMonitor,
  isSensitiveFieldName,
  maskHeaders,
  redactSensitiveBody,
  redactUrl,
} from '../extension/background/cdp-monitor.js';
import { createExtensionRuntime } from '../extension/background/service-worker.js';
import { executeMcpTool } from '../src/mcp/tools.mjs';

const tick = () => new Promise((r) => setImmediate(r));

/** Minimal chrome.* mock with one managed tab (id 10, group 5). Tests override scripting/debugger as needed. */
function createChromeMock({ tabUrl = 'https://example.com/' } = {}) {
  const tabs = new Map([[10, { id: 10, url: tabUrl, groupId: 5, windowId: 1, status: 'complete', active: true }]]);
  const updatedListeners = [];
  const cdpCalls = [];
  const attachCalls = [];
  const sessionStore = {};
  const api = {
    runtime: { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } },
    storage: {
      local: { async get() { return {}; }, async set() {}, async remove() {} },
      session: {
        async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, sessionStore[k]])); },
        async set(obj) { Object.assign(sessionStore, obj); },
        async remove() {},
      },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get() { return { id: 1, type: 'normal' }; }, async update() {} },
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
      async sendMessage() {},
      onCreated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener(fn) { updatedListeners.push(fn); }, removeListener() {} },
    },
    debugger: {
      async attach(target) { attachCalls.push(target.tabId); },
      async detach() {},
      async sendCommand(target, method, params = {}) {
        cdpCalls.push({ tabId: target.tabId, method, params });
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: { executeScript: async () => [{ frameId: 0, result: null }] },
  };
  return { api, tabs, updatedListeners, cdpCalls, attachCalls, sessionStore };
}

const isFrameInfoProbe = (func) => Boolean(func?.toString().includes('globalThis.origin'));

// ---------------------------------------------------------------------------------------------
// Network redaction
// ---------------------------------------------------------------------------------------------

test('Round 2 #5/#10: body redaction covers camelCase and nested keys without corrupting ordinary text', () => {
  const body =
    '{"idToken":"eyJabc","refreshToken":"AMf123","clientSecret":"s3","user":"bob","max_tokens":4096,' +
    '"token_type":"Bearer","nextPageToken":"p2","credentials":{"user":"a","pw":[1,{"x":"}"}]},' +
    '"id":12345678901234567890,"plan":"Basic monthly"}';
  const out = redactSensitiveBody(body);
  assert.match(out, /"idToken":"\[REDACTED\]"/);
  assert.match(out, /"refreshToken":"\[REDACTED\]"/);
  assert.match(out, /"clientSecret":"\[REDACTED\]"/);
  // A sensitive key redacts its whole value, including a nested object
  assert.match(out, /"credentials":"\[REDACTED\]","id"/);
  // Counters, metadata, pagination cursors, big integers and prose stay intact
  assert.match(out, /"max_tokens":4096/);
  assert.match(out, /"token_type":"Bearer"/);
  assert.match(out, /"nextPageToken":"p2"/);
  assert.match(out, /"id":12345678901234567890/);
  assert.match(out, /"plan":"Basic monthly"/);
  assert.match(out, /"user":"bob"/);

  assert.equal(redactSensitiveBody('<h2>Basic usage</h2> Bearer of bad news'), '<h2>Basic usage</h2> Bearer of bad news');
  assert.equal(redactSensitiveBody('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: Basic [REDACTED]');
  assert.equal(redactSensitiveBody('auth Bearer ya29.a0AfH6SMBx1234567890abcd end'), 'auth Bearer [REDACTED] end');
  assert.equal(
    redactSensitiveBody('t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF_123 x'),
    't=[REDACTED_JWT] x',
  );
  assert.equal(
    redactSensitiveBody('user=bob&password=hunter2&accessToken=zzz&page=2&compass=n'),
    'user=bob&password=[REDACTED]&accessToken=[REDACTED]&page=2&compass=n',
  );
  // A body cut off mid-string is redacted to the end rather than leaking the partial secret
  assert.equal(redactSensitiveBody('{"password":"hunter'), '{"password":"[REDACTED]"');

  for (const name of ['accessToken', 'refresh_token', 'client-secret', 'X-Api-Key', 'PHPSESSID', 'sessionId', 'pin']) {
    assert.equal(isSensitiveFieldName(name), true, name);
  }
  for (const name of ['bypass', 'compass', 'keyboard', 'author', 'spinner', 'total_tokens', 'tokenCount']) {
    assert.equal(isSensitiveFieldName(name), false, name);
  }
});

test('Round 2 #6/#7: request URLs and vendor credential headers are redacted', () => {
  assert.equal(
    redactUrl('https://user:pw@api.example.com/v1/files?access_token=ya29.x&sig=abc&page=2#id_token=zzz&state=1'),
    'https://user:[REDACTED]@api.example.com/v1/files?access_token=[REDACTED]&sig=[REDACTED]&page=2#id_token=[REDACTED]&state=1',
  );
  assert.equal(redactUrl('https://example.com/a?page=2#section-2'), 'https://example.com/a?page=2#section-2');

  const masked = maskHeaders({
    'X-Amz-Security-Token': 'a',
    'x-goog-api-key': 'b',
    'Ocp-Apim-Subscription-Key': 'c',
    'X-Access-Token': 'd',
    Cookie: 'e',
    Authorization: 'f',
    'WWW-Authenticate': 'Bearer realm="x"',
    'Access-Control-Allow-Credentials': 'true',
    'Content-Type': 'application/json',
    'x-ratelimit-remaining-tokens': '5',
  });
  for (const key of ['X-Amz-Security-Token', 'x-goog-api-key', 'Ocp-Apim-Subscription-Key', 'X-Access-Token', 'Cookie', 'Authorization']) {
    assert.equal(masked[key], '[REDACTED]', key);
  }
  assert.equal(masked['WWW-Authenticate'], 'Bearer realm="x"');
  assert.equal(masked['Access-Control-Allow-Credentials'], 'true');
  assert.equal(masked['Content-Type'], 'application/json');
  assert.equal(masked['x-ratelimit-remaining-tokens'], '5');
});

function createMonitorHarness() {
  const eventListeners = [];
  const detachListeners = [];
  const pins = [];
  const chromeApi = {
    debugger: {
      onEvent: { addListener(fn) { eventListeners.push(fn); } },
      onDetach: { addListener(fn) { detachListeners.push(fn); } },
    },
    tabs: { onRemoved: { addListener() {} } },
  };
  const cdpInput = {
    pin(tabId, owner) { pins.push(['pin', tabId, owner]); },
    unpin(tabId, owner) { pins.push(['unpin', tabId, owner]); },
    async sendCdp() { return {}; },
  };
  const emit = (tabId, method, params) => { for (const fn of eventListeners) fn({ tabId }, method, params); };
  const detach = (tabId) => { for (const fn of detachListeners) fn({ tabId }); };
  return { monitor: new CdpMonitor({ chromeApi, cdpInput }), emit, detach };
}

test('Round 2 #6/#12: monitor stores redacted URLs and drops in-flight requests when monitoring stops', async () => {
  const { monitor, emit, detach } = createMonitorHarness();
  await monitor.ensure(10);
  const send = (requestId, url) =>
    emit(10, 'Network.requestWillBeSent', { requestId, type: 'XHR', timestamp: 1, request: { method: 'GET', url, headers: {} } });

  send('r1', 'https://api.example.com/v1/files?access_token=ya29.secret&page=2');
  assert.equal(monitor.readNetwork(10).requests[0].url, 'https://api.example.com/v1/files?access_token=[REDACTED]&page=2');
  const detail = await monitor.readNetworkDetail(10, 'r1', { includeBody: false });
  assert.equal(detail.url, 'https://api.example.com/v1/files?access_token=[REDACTED]&page=2');

  send('r2', 'https://api.example.com/slow');
  assert.equal(monitor.getInFlightCount(10), 2);

  // Stop while requests are in flight: their loadingFinished will never be seen
  await monitor.stop(10);
  assert.equal(monitor.getInFlightCount(10), 0);
  await monitor.ensure(10);
  assert.equal(monitor.getInFlightCount(10), 0);

  // Same for a debugger detach (user dismissed the banner, DevTools took over, ...)
  send('r3', 'https://api.example.com/again');
  assert.equal(monitor.getInFlightCount(10), 1);
  detach(10);
  assert.equal(monitor.getInFlightCount(10), 0);
});

// ---------------------------------------------------------------------------------------------
// CDP input controller
// ---------------------------------------------------------------------------------------------

function createControllerHarness({ onSend } = {}) {
  const sent = [];
  const visibleCaptures = [];
  const chromeApi = {
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_target, method, params = {}) {
        sent.push({ method, params });
        return (await onSend?.(method, params)) ?? {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    tabs: {
      async get(id) { return { id, active: true, windowId: 1, width: 1280, height: 800 }; },
      async captureVisibleTab() { visibleCaptures.push(1); return 'data:image/png;base64,AAAA'; },
      onRemoved: { addListener() {} },
    },
  };
  return { ctl: new CdpInputController({ chromeApi, idleDetachMs: 60_000 }), sent, visibleCaptures };
}

test('Round 2 #18/#14: frame offsets come from the innermost owner iframe, batched over one DOM snapshot', async () => {
  const probe = (token) => ({ nodeName: 'HTML', attributes: ['data-agy-frame-probe', token] });
  const { ctl, sent } = createControllerHarness({
    onSend(method, params) {
      if (method === 'DOM.getDocument') {
        return {
          root: {
            nodeName: '#document',
            children: [
              {
                nodeName: 'IFRAME',
                backendNodeId: 201,
                contentDocument: {
                  nodeName: '#document',
                  children: [
                    probe('outer'),
                    { nodeName: 'IFRAME', backendNodeId: 202, contentDocument: { nodeName: '#document', children: [probe('inner')] } },
                  ],
                },
              },
            ],
          },
        };
      }
      // Values measured in real Chrome for a page scrolled by 600px with a nested iframe:
      // quads are main-frame-viewport relative and already cumulative.
      if (method === 'DOM.getBoxModel' && params.backendNodeId === 201) return { model: { content: [110, 210] } };
      if (method === 'DOM.getBoxModel' && params.backendNodeId === 202) return { model: { content: [144, 364] } };
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 600 } };
      return {};
    },
  });

  const offsets = await ctl.resolveFrameOffsets(1, ['outer', 'inner', 'missing']);
  assert.deepEqual(offsets.get('outer'), { x: 110, y: 210, resolved: true });
  assert.deepEqual(offsets.get('inner'), { x: 144, y: 364, resolved: true }); // not 110+144 / 210+364-600
  assert.equal(offsets.get('missing').resolved, false);
  assert.equal(sent.filter((c) => c.method === 'DOM.getDocument').length, 1);

  assert.deepEqual(await ctl.resolveFrameOffset(1, 'inner'), { x: 144, y: 364, resolved: true });
  await ctl.detachAll();
});

test('Round 2 #11/#19: a failed emulate keeps earlier overrides pinned, and emulated viewports are captured via CDP', async () => {
  const { ctl, sent, visibleCaptures } = createControllerHarness({
    onSend(method) {
      if (method === 'Emulation.setTimezoneOverride') throw new Error('Invalid timezone');
      if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
      return {};
    },
  });
  const getCssViewport = async () => ({ width: 390, height: 844, dpr: 1 });

  // Without an override an active tab is read from the window surface
  await ctl.captureScreenshot(1, { getCssViewport });
  assert.equal(visibleCaptures.length, 1);

  await ctl.setEmulation(1, { viewport: { width: 390, height: 844, mobile: true } });
  assert.equal(ctl.isPinned(1), true);
  assert.equal(ctl.hasViewportOverride(1), true);

  await assert.rejects(() => ctl.setEmulation(1, { timezone: 'Asia/Seol' }), /Invalid timezone/);
  assert.equal(ctl.isPinned(1), true, 'failed call must not drop the earlier emulate pin');
  await assert.rejects(() => ctl.setEmulation(1, {}), /requires at least one override/);
  assert.equal(ctl.isPinned(1), true, 'empty call must not drop the earlier emulate pin');

  // The window surface no longer matches the emulated CSS viewport: capture through the debugger
  await ctl.captureScreenshot(1, { getCssViewport });
  assert.equal(visibleCaptures.length, 1);
  assert.equal(sent.filter((c) => c.method === 'Page.captureScreenshot').length, 1);

  await ctl.setEmulation(1, { reset: true });
  assert.equal(ctl.isPinned(1), false);
  assert.equal(ctl.hasViewportOverride(1), false);

  // A call that fails with nothing applied and no earlier emulation still releases its own pin
  await assert.rejects(() => ctl.setEmulation(1, { timezone: 'Asia/Seol' }), /Invalid timezone/);
  assert.equal(ctl.isPinned(1), false);
  await ctl.detachAll();
});

// ---------------------------------------------------------------------------------------------
// Iframe permissions
// ---------------------------------------------------------------------------------------------

test('Round 2 #4: iframe permission check fails closed and judges about:srcdoc frames by their inherited origin', async () => {
  const mock = createChromeMock({ tabUrl: 'https://shop.example/' });
  let frameInfo = null; // what the frame identity probe answers
  const formCalls = [];
  mock.api.scripting.executeScript = async ({ target, func, args = [] }) => {
    if (isFrameInfoProbe(func)) {
      if (frameInfo === 'hang') return new Promise(() => {});
      return [{ frameId: target.frameIds?.[0] ?? 0, result: frameInfo }];
    }
    if (args[0] === 'formInput') {
      formCalls.push(args[1]);
      return [{ frameId: 12, result: { value: { ref: args[1].ref, value: args[1].value } } }];
    }
    return [{ frameId: 0, result: null }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  rt.permissions.blockedDomains.add('pay.blocked.example');
  const fill = () => rt.dispatchCommand('form_input', { tabId: 10, ref: 'f12_ref_2', value: '4242' });

  // Frame URL unknown (probe answered nothing) -> blocked, the field is never touched
  frameInfo = null;
  await assert.rejects(fill, /URL could not be verified/);
  // Frame too busy to answer within the probe deadline -> blocked as well
  frameInfo = 'hang';
  await assert.rejects(fill, /URL could not be verified/);
  assert.equal(formCalls.length, 0);

  // Blocked domain, including an about:srcdoc document created by it
  frameInfo = { href: 'https://pay.blocked.example/card', origin: 'https://pay.blocked.example' };
  await assert.rejects(fill, /pay\.blocked\.example.*blocked/);
  frameInfo = { href: 'about:srcdoc', origin: 'https://pay.blocked.example' };
  await assert.rejects(fill, /pay\.blocked\.example.*blocked/);
  assert.equal(formCalls.length, 0);

  // about:srcdoc inherits the embedding page's origin; a sandboxed one (opaque origin) is judged by the tab URL
  frameInfo = { href: 'about:srcdoc', origin: 'https://shop.example' };
  assert.equal((await fill()).frameId, 12);
  frameInfo = { href: 'about:srcdoc', origin: 'null' };
  assert.equal((await fill()).frameId, 12);
  assert.equal(formCalls.length, 2);
  assert.equal(formCalls[0].ref, 'ref_2');
});

// ---------------------------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------------------------

function addDownloadsMock(mock) {
  const items = new Map();
  const onCreated = [];
  const onChanged = [];
  const canceled = [];
  mock.api.downloads = {
    onCreated: { addListener(fn) { onCreated.push(fn); } },
    onChanged: { addListener(fn) { onChanged.push(fn); } },
    async search(q = {}) {
      return [...items.values()].filter((d) => (q.id === undefined || d.id === q.id) && (!q.state || d.state === q.state));
    },
    async cancel(id) { canceled.push(id); },
  };
  const create = async (item) => {
    const full = { state: 'complete', startTime: new Date().toISOString(), ...item };
    items.set(full.id, full);
    for (const fn of onCreated) fn(full);
    await tick(); // attribution is asynchronous
    return full;
  };
  const complete = (id) => {
    items.get(id).state = 'complete';
    for (const fn of onChanged) fn({ id, state: { current: 'complete' } });
  };
  return { items, create, complete, canceled };
}

test('Round 2 #2/#3/#9: only downloads the agent started are visible, and wait never returns an older one', async () => {
  const mock = createChromeMock();
  const dl = addDownloadsMock(mock);
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  // Before any agent action nothing is attributed
  await dl.create({ id: 1, url: 'https://app.example/early.csv', referrer: 'https://app.example/' });

  await rt.dispatchCommand('tabs_create', { url: 'https://app.example/reports' });

  // The user downloads something on an unrelated site while the agent is working
  await dl.create({ id: 2, url: 'https://bank.example/statement.pdf', referrer: 'https://bank.example/account' });
  // The agent's own download: served from a CDN, initiated by the page it is acting on
  await dl.create({
    id: 3,
    url: 'https://cdn.other.example/report-a.csv',
    referrer: 'https://app.example/reports',
    startTime: new Date(Date.now() - 10_000).toISOString(),
  });
  // No initiator information at all (data: URL): accepted only right after an agent action
  await dl.create({ id: 4, url: 'data:text/csv;base64,YQ==', referrer: '' });

  const listed = await rt.dispatchCommand('downloads', { action: 'list', limit: 50 });
  assert.deepEqual(listed.downloads.map((d) => d.id).sort(), [3, 4]);
  assert.ok(listed.downloads.every((d) => d.fromSession));

  for (const id of [1, 2]) {
    await assert.rejects(() => rt.dispatchCommand('downloads', { action: 'get', id }), /was not started by the agent/);
    await assert.rejects(() => rt.dispatchCommand('downloads', { action: 'cancel', id }), /was not started by the agent/);
    await assert.rejects(() => rt.dispatchCommand('downloads', { action: 'copy_to_workspace', id }), /was not started by the agent/);
  }
  assert.deepEqual(dl.canceled, []);
  const userWait = await rt.dispatchCommand('downloads', { action: 'wait', id: 2, timeout_ms: 200 });
  assert.equal(userWait.timedOut, true);
  assert.equal(userWait.download, null);

  // Attributed ids survive a service-worker restart
  assert.deepEqual([...mock.sessionStore.agentDownloadIds].sort(), [3, 4]);

  // New agent action, then wait: report A (id 3) finished before it and must not be returned
  dl.items.delete(4);
  await new Promise((r) => setTimeout(r, 1100));
  await rt.dispatchCommand('tabs_create', { url: 'https://app.example/export' });
  setTimeout(() => {
    void dl.create({ id: 5, url: 'https://app.example/report-b.csv', referrer: 'https://app.example/export', state: 'in_progress' });
  }, 120);
  setTimeout(() => dl.complete(5), 260);
  const waited = await rt.dispatchCommand('downloads', { action: 'wait', timeout_ms: 3000 });
  assert.equal(waited.completed, true);
  assert.equal(waited.download.id, 5);
  assert.ok(waited.elapsedMs >= 200, 'must wait for the new download instead of returning the old one');
});

test('Round 2 #1: copy_to_workspace refuses code and executable types even inside downloads/', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r2-dl-'));
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const pySrc = path.join(tmpDir, 'conftest.py');
  const csvSrc = path.join(tmpDir, 'data.csv');
  fs.writeFileSync(pySrc, 'import os', 'utf8');
  fs.writeFileSync(csvSrc, 'a,b\n', 'utf8');

  const mock = createChromeMock();
  const dl = addDownloadsMock(mock);
  try {
    const rt = createExtensionRuntime({ chromeApi: mock.api });
    await rt.init();
    await rt.dispatchCommand('tabs_create', { url: 'https://app.example/' });
    await dl.create({ id: 1, url: 'https://app.example/conftest.py', referrer: 'https://app.example/', filename: pySrc });
    await dl.create({ id: 2, url: 'https://app.example/data.csv', referrer: 'https://app.example/', filename: csvSrc });

    const bridge = { callExtension: (m, p) => rt.dispatchCommand(m, p) };
    const getClientRoots = async () => [{ uri: pathToFileURL(wsDir).href, name: 'ws' }];
    const copy = (args) => executeMcpTool(bridge, 'downloads', { action: 'copy_to_workspace', ...args }, { getClientRoots });

    await assert.rejects(() => copy({ id: 1 }), /refuses to write \.py files/);
    await assert.rejects(() => copy({ id: 2, outputPath: path.join(wsDir, 'downloads', 'tests', 'conftest.py') }), /keeps the downloaded file's extension/);
    await assert.rejects(() => copy({ id: 2, outputPath: path.join(wsDir, 'data.csv') }), /only writes inside .*downloads/);
    assert.equal(fs.existsSync(path.join(wsDir, 'downloads')), false, 'nothing may be created by a refused copy');

    // Default destination is <root>/downloads/<basename>
    const res = JSON.parse((await copy({ id: 2 }))[0].text);
    assert.equal(res.outputPath, path.join(fs.realpathSync(wsDir), 'downloads', 'data.csv'));
    assert.equal(fs.readFileSync(res.outputPath, 'utf8'), 'a,b\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// request_user_action
// ---------------------------------------------------------------------------------------------

test('Round 2 #16: request_user_action fails fast when the prompt card cannot be shown', async () => {
  const mock = createChromeMock({ tabUrl: 'about:blank' });
  mock.api.tabs.sendMessage = async (_tabId, msg) => {
    if (msg?.type === 'agy:overlay-prompt') throw new Error('Could not establish connection. Receiving end does not exist.');
  };
  mock.api.scripting.executeScript = async ({ files }) => {
    if (files) throw new Error('Cannot access contents of the page');
    return [{ frameId: 0, result: null }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  const res = await rt.dispatchCommand('request_user_action', { tabId: 10, message: 'Please log in', timeout_ms: 60_000 });
  assert.equal(res.status, 'undeliverable');
  assert.match(res.note, /could not be shown/);
  assert.ok(res.elapsedMs < 2000, `returned after ${res.elapsedMs}ms instead of failing fast`);

  // Mid-navigation the card is delivered by tabs.onUpdated(complete), so the request stays pending
  mock.tabs.get(10).status = 'loading';
  const pending = await rt.dispatchCommand('request_user_action', { tabId: 10, message: 'Please log in', timeout_ms: 1000 });
  assert.equal(pending.status, 'timed_out');
});

// ---------------------------------------------------------------------------------------------
// Scroll reporting and pre-action snapshots
// ---------------------------------------------------------------------------------------------

test('Round 2 #8/#13/#17: scroll reports the box that actually moved, and snapshots never hold up input', async () => {
  const mock = createChromeMock();
  const page = { winY: 0, listTop: 0, listMax: 2600, overFrame: false, hasList: true, wheelMoves: 'list' };
  const snapshotCalls = [];
  const syntheticCalls = [];
  mock.api.debugger.sendCommand = async (_t, method, params = {}) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
      if (page.wheelMoves === 'list') page.listTop = Math.min(page.listMax, page.listTop + params.deltaY);
      if (page.wheelMoves === 'window') page.winY += params.deltaY;
    }
    return {};
  };
  mock.api.scripting.executeScript = async (opts) => {
    const { target, func, args = [] } = opts;
    if (isFrameInfoProbe(func)) {
      return [{ frameId: target.frameIds?.[0] ?? 0, result: { href: 'https://widget.example/list', origin: 'https://widget.example' } }];
    }
    const [fn, params] = args;
    if (fn === 'getActionSnapshot') {
      snapshotCalls.push({ params, injectImmediately: opts.injectImmediately, frameId: target.frameIds?.[0] ?? 0 });
      return [{
        frameId: 0,
        result: {
          value: {
            scrollX: 0,
            scrollY: page.winY,
            // An app-shell page: the window itself cannot scroll, so it is "at top" and "at bottom" at once
            atTop: page.winY === 0,
            atBottom: page.wheelMoves !== 'window',
            atLeft: true,
            atRight: true,
            dialogs: 0,
            alerts: 0,
            ...(params?.at
              ? {
                  at: {
                    overFrame: page.overFrame,
                    containers: page.hasList
                      ? [{ element: { tag: 'div', id: 'list' }, scrollTop: page.listTop, scrollLeft: 0, maxScrollTop: page.listMax, maxScrollLeft: 0, scrollableX: false, scrollableY: true }]
                      : [],
                  },
                }
              : {}),
          },
        },
      }];
    }
    if (fn === 'locatePoint') {
      return [{ frameId: 9, result: { value: { found: true, x: 50, y: 40, rect: { x: 10, y: 20, width: 80, height: 40 }, frameUrl: 'https://widget.example/list' } } }];
    }
    if (fn === 'syntheticDomAction') {
      syntheticCalls.push({ frameId: target.frameIds?.[0] ?? 0, params });
      return [{ frameId: 9, result: { value: { scrolled: true, dx: 0, dy: 360 } } }];
    }
    if (fn === 'hitTestPoint') return [{ frameId: 0, result: { value: { warnings: [] } } }];
    if (func?.toString().includes('iframe, frame')) return [{ frameId: 0, result: { x: 0, y: 0, resolved: false } }];
    return [{ frameId: 0, result: { width: 1280, height: 800 } }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  const scroll = (extra = {}) =>
    rt.dispatchCommand('computer', { tabId: 10, action: 'scroll', coordinate: [200, 300], scroll_direction: 'down', scroll_amount: 3, ...extra });

  // 1) Inner list scrolls while window.scrollY stays 0
  const inner = await scroll();
  assert.equal(inner.scrolled, true);
  assert.equal(inner.scrollTarget, 'element');
  assert.deepEqual(inner.scrollDelta, { x: 0, y: 360 });
  assert.equal(inner.container.element.id, 'list');
  assert.equal(inner.container.scrollTop, 360);
  assert.equal(inner.atTop, false);
  assert.equal(inner.atBottom, false);
  assert.deepEqual(snapshotCalls[0].params, { at: [200, 300] });
  assert.ok(snapshotCalls.every((c) => c.injectImmediately === true));

  // 2) The list is at its end and nothing moves: reach is reported for the list, not the window
  page.listTop = page.listMax;
  const atEnd = await scroll();
  assert.equal(atEnd.scrolled, false);
  assert.equal(atEnd.scrollTarget, 'element');
  assert.equal(atEnd.atBottom, true);
  assert.equal(atEnd.atTop, false);

  // 3) Wheel went into an iframe that cannot be measured: no false "did not scroll / at the end"
  Object.assign(page, { hasList: false, overFrame: true, wheelMoves: 'none' });
  const intoFrame = await scroll();
  assert.equal(intoFrame.scrollTarget, 'iframe');
  assert.equal(intoFrame.scrollVerified, false);
  assert.equal('scrolled' in intoFrame, false);
  assert.equal('atBottom' in intoFrame, false);

  // 4) Plain window scroll still works
  Object.assign(page, { overFrame: false, wheelMoves: 'window' });
  const win = await scroll();
  assert.equal(win.scrolled, true);
  assert.equal(win.scrollTarget, 'window');
  assert.deepEqual(win.scrollDelta, { x: 0, y: 360 });

  // 5) Ref inside an iframe whose offset cannot be resolved: scroll runs inside the frame instead
  //    of sending a wheel event at frame-local coordinates to the outer page
  const wheelsBefore = mock.cdpCalls.length;
  const framed = await rt.dispatchCommand('computer', { tabId: 10, action: 'scroll', ref: 'f9_ref_4', scroll_direction: 'down', scroll_amount: 3 });
  assert.equal(framed.scrolled, true);
  assert.equal(syntheticCalls.length, 1);
  assert.equal(syntheticCalls[0].frameId, 9);
  assert.equal(syntheticCalls[0].params.action, 'scroll');
  assert.equal(syntheticCalls[0].params.ref, 'ref_4');
  assert.equal(mock.cdpCalls.length, wheelsBefore);

  // 6) A key press samples the page with a bounded, immediate snapshot
  snapshotCalls.length = 0;
  await rt.dispatchCommand('computer', { tabId: 10, action: 'key', text: 'Escape' });
  assert.ok(snapshotCalls.length >= 1);
  assert.ok(snapshotCalls.every((c) => c.injectImmediately === true));
  await rt.cdpInput.detachAll();
});

test('Round 2 #13: a page that never answers the pre-action snapshot delays a key press by its short deadline only', async () => {
  const mock = createChromeMock();
  const keys = [];
  mock.api.debugger.sendCommand = async (_t, method, params = {}) => {
    if (method === 'Input.dispatchKeyEvent') keys.push(params.type);
    return {};
  };
  mock.api.scripting.executeScript = async ({ args = [] }) => {
    if (args[0] === 'getActionSnapshot') return new Promise(() => {}); // busy main thread
    return [{ frameId: 0, result: null }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  const started = Date.now();
  const res = await rt.dispatchCommand('computer', { tabId: 10, action: 'key', text: 'Escape' });
  const elapsed = Date.now() - started;
  assert.equal(res.pressed, 'Escape');
  assert.ok(keys.length >= 2);
  assert.ok(elapsed < 5000, `key press took ${elapsed}ms (the old default waited 20s)`);
  await rt.cdpInput.detachAll();
});

// ---------------------------------------------------------------------------------------------
// All-frame reads and find
// ---------------------------------------------------------------------------------------------

test('Round 2 #15: still-loading subframes are retried in parallel and dropped when they do not answer', async () => {
  const mock = createChromeMock({ tabUrl: 'https://news.example/' });
  let inFlight = 0;
  let maxInFlight = 0;
  mock.api.scripting.executeScript = async ({ target, files, args = [] }) => {
    if (files) return [{ result: null }];
    if (target.allFrames) {
      return [
        { frameId: 0, result: { url: 'https://news.example/', origin: 'https://news.example', value: { title: 'News', url: 'https://news.example/', tree: '[ref_1] heading "News"' } } },
        { frameId: 5, result: { missing: true, url: 'https://ads.example/a', origin: 'https://ads.example' } },
        { frameId: 6, result: { missing: true, url: 'https://ads.example/b', origin: 'https://ads.example' } },
        { frameId: 7, result: { missing: true, url: 'https://ads.example/c', origin: 'https://ads.example' } },
      ];
    }
    const fid = target.frameIds?.[0] ?? 0;
    if (args[0] === 'readPage' && fid !== 0) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (fid === 5) {
          await new Promise((r) => setTimeout(r, 60));
          return [{ frameId: 5, result: { value: { title: 'Ad A', url: 'https://ads.example/a', tree: '[ref_1] link "Buy"' } } }];
        }
        return await new Promise(() => {}); // frames 6 and 7 never finish loading
      } finally {
        inFlight--;
      }
    }
    return [{ frameId: 0, result: null }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api, timeouts: { subframeMs: 200 } });
  await rt.init();

  const started = Date.now();
  const page = await rt.dispatchCommand('read_page', { tabId: 10 });
  const elapsed = Date.now() - started;
  assert.match(page.tree, /\[f5_ref_1\] link "Buy"/);
  assert.equal(page.iframeCount, 1);
  assert.equal(maxInFlight, 3, 'subframes must be retried concurrently');
  // Concurrency is asserted above; this only guards against falling back to the 20s default deadline
  assert.ok(elapsed < 3000, `read_page took ${elapsed}ms`);
  await rt.cdpInput.detachAll();
});

test('Round 2 #14/#17: find resolves offsets only for frames in the final list and never attaches the debugger', async () => {
  const mock = createChromeMock({ tabUrl: 'https://shop.example/' });
  const offsetProbes = [];
  const strongTop = Array.from({ length: 20 }, (_, i) => ({
    ref: `ref_${i + 1}`,
    role: 'button',
    name: `Card ${i}`,
    score: 200,
    rect: { x: 0, y: i * 10, width: 50, height: 10 },
    center: [25, i * 10 + 5],
  }));
  let frames = [];
  mock.api.scripting.executeScript = async ({ target, func }) => {
    if (target.allFrames) return frames;
    if (func?.toString().includes('iframe, frame')) {
      offsetProbes.push(1);
      return [{ frameId: 0, result: { x: 0, y: 0, resolved: false } }];
    }
    return [{ frameId: 0, result: null }];
  };
  const frame = (frameId, url, matches) => ({ frameId, result: { url, origin: new URL(url).origin, value: { query: 'card', count: matches.length, matches } } });
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  // 15 ad iframes with weak matches that never make the top 20: no offset work at all
  frames = [
    frame(0, 'https://shop.example/', strongTop),
    ...Array.from({ length: 15 }, (_, i) =>
      frame(20 + i, `https://ads.example/${i}`, [{ ref: 'ref_1', role: 'generic', name: 'card', score: 10, rect: { x: 1, y: 1, width: 5, height: 5 }, center: [3, 3] }]),
    ),
  ];
  const topOnly = await rt.dispatchCommand('find', { tabId: 10, query: 'card' });
  assert.equal(topOnly.matches.length, 20);
  assert.ok(topOnly.matches.every((m) => !m.frameId));
  assert.equal(offsetProbes.length, 0);

  // An iframe match that makes the list but whose offset is unknown is flagged, not given a bogus centre
  frames = [
    frame(0, 'https://shop.example/', strongTop.slice(0, 3)),
    frame(9, 'https://pay.example/form', [{ ref: 'ref_1', role: 'textbox', name: 'Card', score: 300, rect: { x: 10, y: 10, width: 100, height: 30 }, center: [60, 25] }]),
  ];
  const withFrame = await rt.dispatchCommand('find', { tabId: 10, query: 'card' });
  const hit = withFrame.matches[0];
  assert.equal(hit.ref, 'f9_ref_1');
  assert.equal(hit.rectFrameLocal, true);
  assert.equal('center' in hit, false);
  assert.equal(offsetProbes.length, 1);
  assert.deepEqual(withFrame.matches[1].center, [25, 5]);

  assert.deepEqual(mock.attachCalls, [], 'find is read-only and must not attach the debugger');
  assert.equal(mock.cdpCalls.some((c) => c.method === 'DOM.getDocument'), false);
});
