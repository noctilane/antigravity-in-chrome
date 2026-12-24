import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { PermissionController, normalizeDomain } from '../extension/background/permissions.js';
import { createExtensionRuntime } from '../extension/background/service-worker.js';
import { runDoctor } from '../scripts/doctor.mjs';
import { BridgeHub } from '../src/bridge/hub.mjs';
import { TOOL_DEFINITIONS, executeMcpTool } from '../src/mcp/tools.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const isFrameInfoProbe = (func) => Boolean(func?.toString().includes('globalThis.origin'));

/** Minimal chrome.* mock with one managed tab (id 10, group 5). */
function createChromeMock({ tabUrl = 'https://example.com/' } = {}) {
  const tabs = new Map([[10, { id: 10, url: tabUrl, groupId: 5, windowId: 1, status: 'complete', active: true }]]);
  const tabMessages = [];
  const api = {
    runtime: { id: 'ckbboikabkmdigmlfbejkkcefbahifjc', sendMessage: async () => {}, onMessage: { addListener() {} } },
    storage: {
      local: { async get() { return {}; }, async set() {}, async remove() {} },
      session: { async get() { return {}; }, async set() {}, async remove() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    tabGroups: { async get(id) { return { id, title: 'Antigravity' }; }, async query() { return [{ id: 5, title: 'Antigravity' }]; }, async update() {} },
    windows: { async get() { return { id: 1, type: 'normal' }; }, async update() {} },
    tabs: {
      async get(id) { return tabs.get(id); },
      async query() { return [...tabs.values()]; },
      async update(id, props) { Object.assign(tabs.get(id) || {}, props); return tabs.get(id); },
      async sendMessage(tabId, msg) { tabMessages.push({ tabId, msg }); return { ok: true }; },
      onCreated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand() { return {}; },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: { executeScript: async () => [{ frameId: 0, result: null }] },
  };
  return { api, tabs, tabMessages };
}

// ---------------------------------------------------------------------------------------------
// #1 / #6: domain normalisation
// ---------------------------------------------------------------------------------------------

test('PR3 #1: block list applies to every host a URL can carry (underscore labels, IPv6, trailing dot)', async () => {
  const p = new PermissionController({});
  await p.setMode('skip_all');
  await p.blockDomain('example.com');
  await p.blockDomain('[::1]');

  for (const url of [
    'https://app.example.com/x',
    'https://a_b.example.com/login',
    'https://_dmarc.example.com/',
    'https://example.com./',
    'https://A_B.EXAMPLE.com:8443/',
    'http://[::1]:3000/',
  ]) {
    assert.equal(p.isUrlBlocked(url), true, url);
    await assert.rejects(p.check({ method: 'javascript_tool', params: { tabId: 1 }, tabUrl: url }), /is blocked/, url);
    await assert.rejects(p.check({ method: 'navigate', params: { tabId: 1, url }, tabUrl: 'https://ok.test/' }), /is blocked/, url);
  }
  for (const url of ['https://notexample.com/', 'https://example.com.evil.test/', 'http://[::2]/']) {
    assert.equal(p.isUrlBlocked(url), false, url);
  }
});

test('PR3 #1: "always allow" is remembered for hosts with underscores and IPv6 literals', async () => {
  for (const [url, host] of [
    ['http://[::1]:3000/app', '[::1]'],
    ['http://my_host.local/admin', 'my_host.local'],
  ]) {
    const p = new PermissionController({});
    await p.setMode('ask');
    const first = p.check({ method: 'form_input', params: { tabId: 1, ref: 'ref_1' }, tabUrl: url });
    const [card] = p.listPending();
    assert.equal(card.domain, host, 'the card names the real host, not "current-tab"');
    await p.resolveApproval(card.id, 'allow_domain');
    assert.equal(await first, true);
    assert.deepEqual([...p.allowedDomains], [host]);
    // No second card for the same site
    assert.equal(await p.check({ method: 'form_input', params: { tabId: 1, ref: 'ref_2' }, tabUrl: url }), true);
    assert.equal(p.listPending().length, 0);
  }
});

test('PR3 #6: typed domains accept international names, ports, wildcards and IPv6; reject non-hosts', async () => {
  assert.equal(normalizeDomain('bücher.de'), 'xn--bcher-kva.de');
  assert.equal(normalizeDomain('https://bücher.de/katalog'), 'xn--bcher-kva.de');
  assert.equal(normalizeDomain('한국.kr'), new URL('http://한국.kr').hostname);
  assert.match(normalizeDomain('한국.kr'), /^xn--[a-z0-9]+\.kr$/);
  assert.equal(normalizeDomain('*.Example.COM'), 'example.com');
  assert.equal(normalizeDomain('example.com:8443/path?q=1'), 'example.com');
  assert.equal(normalizeDomain('example.com.'), 'example.com');
  assert.equal(normalizeDomain('[::1]:3000'), '[::1]');
  assert.equal(normalizeDomain('my_host.local'), 'my_host.local');
  for (const bad of ['', '   ', 'two words.com', 'user@evil.com', 'a..b', 'https://*.example.com', '-', 'https://']) {
    assert.equal(normalizeDomain(bad), '', JSON.stringify(bad));
  }

  // A typed international name blocks the punycode host the browser actually visits
  const p = new PermissionController({});
  assert.equal(await p.blockDomain('bücher.de'), 'xn--bcher-kva.de');
  assert.equal(p.isUrlBlocked('https://shop.bücher.de/'), true);
  await assert.rejects(p.blockDomain('not a domain'), /Invalid domain/);
});

// ---------------------------------------------------------------------------------------------
// #2: hub timeout
// ---------------------------------------------------------------------------------------------

test('PR3 #2: a bridge timeout tells the extension to cancel the command it stopped waiting for', async () => {
  const hub = new BridgeHub({ stateFilePath: null, ipcSocketPath: null, listenTcp: false });
  const sent = [];
  const entry = { browserId: 'b1', meta: {}, conn: { readyState: 1, send: (msg) => sent.push(msg) } };
  hub._getActiveEntry = () => entry;

  await assert.rejects(hub.callExtension('javascript_tool', { tabId: 1 }, { timeoutMs: 30 }), /Timed out waiting/);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].type, 'command');
  assert.deepEqual(sent[1], { type: 'cancel', id: sent[0].id });
  assert.equal(hub._pending.size, 0);

  // A connection that closed in the meantime is not written to
  sent.length = 0;
  const waiting = assert.rejects(hub.callExtension('wait_for', { tabId: 1 }, { timeoutMs: 20 }), /Timed out waiting/);
  entry.conn.readyState = 3;
  await waiting;
  assert.deepEqual(sent.map((m) => m.type), ['command']);
});

// ---------------------------------------------------------------------------------------------
// #3: request_user_action cancelled while the window is being focused
// ---------------------------------------------------------------------------------------------

test('PR3 #3: request_user_action cancelled during the focus step shows no prompt and returns at once', async () => {
  const mock = createChromeMock();
  let releaseFocus;
  const focusGate = new Promise((r) => (releaseFocus = r));
  mock.api.windows.update = async () => {
    await focusGate;
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();

  const controller = new AbortController();
  const started = Date.now();
  const pending = rt.dispatchCommand(
    'request_user_action',
    { tabId: 10, message: 'Please sign in', timeout_ms: 5_000 },
    { signal: controller.signal },
  );
  const outcome = assert.rejects(pending, /Cancelled during request_user_action/);
  for (let i = 0; i < 5; i += 1) await tick();
  controller.abort();
  releaseFocus();
  await outcome;

  assert.ok(Date.now() - started < 2_000, 'did not wait for the prompt timeout');
  assert.equal(
    mock.tabMessages.filter((m) => m.msg?.type === 'agy:overlay-prompt').length,
    0,
    'no Continue/Cancel card for a request that was already cancelled',
  );
});

// ---------------------------------------------------------------------------------------------
// #4: approval for an iframe's domain is cancellable
// ---------------------------------------------------------------------------------------------

test('PR3 #4: cancelling while the iframe-domain approval is pending removes the card and never runs the action', async () => {
  const mock = createChromeMock();
  const agentCalls = [];
  mock.api.scripting.executeScript = async ({ func, args = [], target }) => {
    if (!func) return [{ frameId: 0, result: null }];
    if (isFrameInfoProbe(func)) {
      return [{ frameId: target.frameIds?.[0] ?? 0, result: { href: 'https://widgets.other.example/form', origin: 'https://widgets.other.example' } }];
    }
    agentCalls.push(args[0]);
    return [{ frameId: target.frameIds?.[0] ?? 0, result: { value: { ok: true } } }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  await rt.permissions.setMode('ask');
  await rt.permissions.allowDomain('example.com');

  const controller = new AbortController();
  const pending = rt.dispatchCommand('form_input', { tabId: 10, ref: 'f12_ref_2', value: 'x' }, { signal: controller.signal });
  const outcome = assert.rejects(pending, /Cancelled "form_input"/);
  for (let i = 0; i < 20 && rt.permissions.listPending().length === 0; i += 1) await tick();
  const cards = rt.permissions.listPending();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].domain, 'widgets.other.example');

  controller.abort();
  await outcome;
  assert.equal(rt.permissions.listPending().length, 0, 'the card is gone, so a late click cannot run the cancelled action');
  assert.ok(!agentCalls.includes('formInput'));
});

// ---------------------------------------------------------------------------------------------
// #5: one approval per drop-zone upload
// ---------------------------------------------------------------------------------------------

test('PR3 #5: the fallback retry of an approved drop-zone upload does not ask again; the grant is single-use and bound to the upload', async () => {
  const mock = createChromeMock();
  const uploads = [];
  mock.api.scripting.executeScript = async ({ func, args = [] }) => {
    if (!func) return [{ frameId: 0, result: null }];
    const [name, params] = args;
    if (name === 'prepareFileTarget') return [{ frameId: 0, result: { value: { found: true, isFileInput: false } } }];
    if (name === 'uploadFile') {
      uploads.push(params.fileName);
      return [{ frameId: 0, result: { value: { uploaded: true, mode: 'drop', fileName: params.fileName } } }];
    }
    return [{ frameId: 0, result: { value: null } }];
  };
  const rt = createExtensionRuntime({ chromeApi: mock.api });
  await rt.init();
  assert.equal(rt.permissions.mode, 'auto');

  const waitForCard = async () => {
    for (let i = 0; i < 20 && rt.permissions.listPending().length === 0; i += 1) await tick();
    return rt.permissions.listPending();
  };
  const stage = (uploadId) => rt.dispatchCommand('upload_chunk', { uploadId, index: 0, total: 1, data: 'aGVsbG8=' });
  const firstAttempt = async () => {
    const call = rt.dispatchCommand('upload_image', { tabId: 10, ref: 'ref_3', files: ['/work/a.png'] });
    const cards = await waitForCard();
    assert.equal(cards.length, 1, 'the upload is approved once');
    await rt.permissions.resolveApproval(cards[0].id, 'approve');
    const res = await call;
    assert.equal(res.needsFallback, true);
    assert.equal(res.reason, 'dropzone');
    assert.match(res.fallbackGrant, /^ufg_/);
    return res.fallbackGrant;
  };

  // Approved once: the fallback call for the same upload goes straight through
  const grant = await firstAttempt();
  await stage('up_1');
  const done = await rt.dispatchCommand('upload_image', {
    tabId: 10,
    ref: 'ref_3',
    fileName: 'a.png',
    mimeType: 'image/png',
    uploadId: 'up_1',
    fallbackGrant: grant,
  });
  assert.equal(done.uploaded, true);
  assert.equal(rt.permissions.listPending().length, 0);
  assert.deepEqual(uploads, ['a.png']);

  // The grant cannot be replayed
  await stage('up_2');
  const replay = rt.dispatchCommand('upload_image', {
    tabId: 10,
    ref: 'ref_3',
    fileName: 'a.png',
    mimeType: 'image/png',
    uploadId: 'up_2',
    fallbackGrant: grant,
  });
  const replayCards = await waitForCard();
  assert.equal(replayCards.length, 1, 'a used grant asks again');
  await rt.permissions.resolveApproval(replayCards[0].id, 'deny');
  await assert.rejects(replay, /User denied/);

  // A grant does not cover a different file or target
  for (const override of [{ fileName: 'secrets.env' }, { ref: 'ref_9' }]) {
    const other = await firstAttempt();
    const swapped = rt.dispatchCommand('upload_image', {
      tabId: 10,
      ref: 'ref_3',
      fileName: 'a.png',
      mimeType: 'image/png',
      uploadId: 'up_2',
      fallbackGrant: other,
      ...override,
    });
    const cards = await waitForCard();
    assert.equal(cards.length, 1, `a grant must not cover ${JSON.stringify(override)}`);
    await rt.permissions.resolveApproval(cards[0].id, 'deny');
    await assert.rejects(swapped, /User denied/);
  }
  assert.deepEqual(uploads, ['a.png']);

  // Blocked domains still win over a valid grant
  const blockedGrant = await firstAttempt();
  await rt.permissions.blockDomain('example.com');
  await assert.rejects(
    rt.dispatchCommand('upload_image', {
      tabId: 10,
      ref: 'ref_3',
      fileName: 'a.png',
      mimeType: 'image/png',
      uploadId: 'up_2',
      fallbackGrant: blockedGrant,
    }),
    /is blocked/,
  );
});

test('PR3 #5: an MCP upload_image call to a drop zone shows exactly one approval card (single and multi-file)', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upload-once-'));
  try {
    fs.writeFileSync(path.join(wsDir, 'a.png'), 'png-bytes');
    fs.writeFileSync(path.join(wsDir, 'b.pdf'), 'pdf-bytes');
    const mock = createChromeMock();
    const dropped = [];
    mock.api.scripting.executeScript = async ({ func, args = [] }) => {
      if (!func) return [{ frameId: 0, result: null }];
      const [name, params] = args;
      if (name === 'prepareFileTarget') return [{ frameId: 0, result: { value: { found: true, isFileInput: false } } }];
      if (name === 'uploadFile') {
        dropped.push(params.files ? params.files.map((f) => f.fileName) : [params.fileName]);
        return [{ frameId: 0, result: { value: { uploaded: true, mode: 'drop' } } }];
      }
      return [{ frameId: 0, result: { value: null } }];
    };
    const rt = createExtensionRuntime({ chromeApi: mock.api });
    await rt.init();

    // Approve every card as it appears and count them
    let cardsShown = 0;
    const approver = setInterval(() => {
      for (const card of rt.permissions.listPending()) {
        cardsShown += 1;
        void rt.permissions.resolveApproval(card.id, 'approve');
      }
    }, 2);
    try {
      const bridge = { callExtension: (m, p) => rt.dispatchCommand(m, p) };
      const getClientRoots = async () => [{ uri: pathToFileURL(wsDir).href, name: 'ws' }];

      const single = await executeMcpTool(bridge, 'upload_image', { tabId: 10, ref: 'ref_3', filePath: path.join(wsDir, 'a.png') }, { getClientRoots });
      assert.equal(JSON.parse(single[0].text).uploaded, true);
      assert.equal(cardsShown, 1);

      const multi = await executeMcpTool(
        bridge,
        'upload_image',
        { tabId: 10, ref: 'ref_3', paths: [path.join(wsDir, 'a.png'), path.join(wsDir, 'b.pdf')] },
        { getClientRoots },
      );
      assert.equal(JSON.parse(multi[0].text).uploaded, true);
      assert.equal(cardsShown, 2);
      assert.deepEqual(dropped, [['a.png'], ['a.png', 'b.pdf']]);
    } finally {
      clearInterval(approver);
    }
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// #7: doctor with a corrupt bridge.json
// ---------------------------------------------------------------------------------------------

test('PR3 #7: doctor reports a corrupt bridge.json instead of crashing', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doc-corrupt-'));
  const bridgeDir = path.join(tmpHome, '.antigravity-in-chrome');
  fs.mkdirSync(bridgeDir, { recursive: true });
  const stateFilePath = path.join(bridgeDir, 'bridge.json');
  try {
    for (const state of [
      { token: 't', host: '127.0.0.1', port: 'x' },
      { token: 't', host: '127.0.0.1', port: 99999 },
      { token: 't\nx', host: '127.0.0.1', port: 9222 },
      { token: 't', ipcSocketPath: 12345 },
    ]) {
      fs.writeFileSync(stateFilePath, JSON.stringify(state));
      const report = await runDoctor({
        homeDir: tmpHome,
        platform: 'linux',
        hostDirs: [path.join(tmpHome, 'NativeMessagingHosts')],
        pluginsRoot: path.join(tmpHome, 'plugins'),
        bridgePaths: { stateFilePath, pairingKeyPath: path.join(bridgeDir, 'pairing.key'), ipcSocketPath: null },
      });
      assert.ok(Array.isArray(report.checks), JSON.stringify(state));
      assert.ok(report.checks.length > 0);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// #8: tool annotations
// ---------------------------------------------------------------------------------------------

test('PR3 #8: tool annotations do not understate what a tool can change', () => {
  const hints = Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.name, t.annotations]));
  // Opens a tab by default
  assert.equal(hints.tabs_context.readOnlyHint, false);
  // Exports overwrite an existing workspace file
  for (const name of ['gif_creator', 'audit_replay', 'demo_recorder', 'save_as_pdf']) {
    assert.equal(hints[name].readOnlyHint, false, name);
    assert.equal(hints[name].destructiveHint, true, name);
  }
});
