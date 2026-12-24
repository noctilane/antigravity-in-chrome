import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  createRng,
  pickTargetPoint,
  planCursorPath,
  planMomentumScroll,
  validateConfigEntry,
} from '../extension/background/humanize.js';
import { createExtensionRuntime } from '../extension/background/service-worker.js';
import '../extension/content/recorder.js';
import { buildAuditReplayHtml, distillDemoRecipe } from '../src/mcp/audit-viewer.mjs';
import { runExecuteCode } from '../src/mcp/code-mode.mjs';
import { ImageCache } from '../src/mcp/image-cache.mjs';
import { PlanState } from '../src/mcp/plan-state.mjs';
import { executeMcpTool } from '../src/mcp/tools.mjs';

function makeMiniChrome() {
  const storageData = {};
  const tabs = new Map();
  let nextTabId = 10;
  const groupId = 77;
  let existingGroup = false;
  const badges = [];
  const cdpCalls = [];
  const messageListeners = [];

  const api = {
    runtime: {
      id: 'ckbboikabkmdigmlfbejkkcefbahifjc',
      sendMessage: async () => {},
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of keys) if (k in storageData) out[k] = storageData[k];
          return out;
        },
        async set(obj) {
          Object.assign(storageData, obj);
        },
        async remove(k) {
          delete storageData[k];
        },
      },
    },
    action: {
      setBadgeText({ text }) {
        badges.push(text);
      },
      setBadgeBackgroundColor() {},
    },
    alarms: {
      create() {},
      onAlarm: { addListener() {} },
    },
    sidePanel: {
      setPanelBehavior: async () => {},
    },
    tabGroups: {
      async get(id) {
        if (existingGroup && id === groupId) return { id: groupId, title: 'Antigravity' };
        throw new Error('No group');
      },
      async query({ title }) {
        return existingGroup && title === 'Antigravity' ? [{ id: groupId, title }] : [];
      },
      async update() {},
    },
    tabs: {
      async create({ url = 'about:blank', active = true } = {}) {
        const id = nextTabId++;
        const tab = { id, url, title: 'Test Page', active, groupId: -1, windowId: 1, status: 'complete', width: 1280, height: 800 };
        tabs.set(id, tab);
        return { ...tab };
      },
      async group({ tabIds }) {
        existingGroup = true;
        for (const id of tabIds) {
          const t = tabs.get(id);
          if (t) t.groupId = groupId;
        }
        return groupId;
      },
      async ungroup(id) {
        const t = tabs.get(id);
        if (t) t.groupId = -1;
      },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab ${id}`);
        return { ...t };
      },
      async query(q = {}) {
        const all = [...tabs.values()];
        if (q.groupId !== undefined) return all.filter((t) => t.groupId === q.groupId);
        return all;
      },
      async update(id, patch) {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab ${id}`);
        Object.assign(t, patch);
        return { ...t };
      },
      async remove(id) {
        tabs.delete(id);
      },
      sendMessage: async () => {},
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(target, method, params = {}) {
        cdpCalls.push({ tabId: target.tabId, method, params });
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('fake-jpeg').toString('base64') };
        }
        return {};
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    scripting: {
      executeScript: async ({ func, args = [] }) => [{ result: await func(...args) }],
    },
  };

  return { api, storageData, tabs, badges, cdpCalls, messageListeners };
}

test('Humanize planner: deterministic PRNG, target box clamping, curved paths, and exact momentum scroll sums', () => {
  const rngA = createRng(42);
  const rngB = createRng(42);
  const pathA = planCursorPath({ x: 10, y: 10 }, { x: 420, y: 310 }, { speed: 'natural', rng: rngA });
  const pathB = planCursorPath({ x: 10, y: 10 }, { x: 420, y: 310 }, { speed: 'natural', rng: rngB });
  assert.deepEqual(pathA, pathB);
  assert.ok(pathA.points.length >= 10);
  assert.deepEqual(
    { x: pathA.points.at(-1).x, y: pathA.points.at(-1).y },
    { x: 420, y: 310 },
  );

  // Target jitter never leaves element rect
  const rect = { x: 100, y: 200, width: 80, height: 40 };
  const rng = createRng(7);
  for (let i = 0; i < 50; i++) {
    const pt = pickTargetPoint({ x: 140, y: 220 }, rect, rng);
    assert.ok(pt.x >= rect.x + 2 && pt.x <= rect.x + rect.width - 2);
    assert.ok(pt.y >= rect.y + 2 && pt.y <= rect.y + rect.height - 2);
  }

  // Momentum scroll preserves exact delta sum
  const ticks = planMomentumScroll({ deltaX: -120, deltaY: 360, speed: 'natural', rng: createRng(99) });
  assert.ok(ticks.length >= 3);
  assert.equal(
    ticks.reduce((acc, t) => acc + t.deltaX, 0),
    -120,
  );
  assert.equal(
    ticks.reduce((acc, t) => acc + t.deltaY, 0),
    360,
  );

  assert.equal(validateConfigEntry('humanize', true), true);
  assert.equal(validateConfigEntry('humanize_speed', 'relaxed'), 'relaxed');
  assert.throws(() => validateConfigEntry('humanize_speed', 'warp9'), /must be one of/);
  assert.throws(() => validateConfigEntry('unknown_key', true), /Unknown config key/);
});

test('get_config / set_config scoping & humanized computer input dispatch in service-worker', async () => {
  const mock = makeMiniChrome();
  globalThis.__agyDomAgent = {
    locatePoint: () => ({ found: true, x: 300, y: 200, rect: { x: 260, y: 180, width: 80, height: 40 } }),
    hitTestPoint: () => ({ warnings: [] }),
  };

  const sleeps = [];
  const runtime = createExtensionRuntime({
    chromeApi: mock.api,
    timeouts: {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    },
  });
  await runtime.init();
  const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.com' });
  const { tabId: tab2 } = await runtime.dispatchCommand('tabs_create', { url: 'https://example.org' });

  // Global config persists & per-tab override wins on tabId only
  await runtime.dispatchCommand('set_config', { key: 'humanize', value: true, tabId });
  await runtime.dispatchCommand('set_config', { key: 'humanize_seed', value: 1234, tabId });
  await runtime.dispatchCommand('set_config', { key: 'humanize_speed', value: 'natural' });

  const cfg1 = await runtime.dispatchCommand('get_config', { tabId });
  assert.equal(cfg1.defaultConfig.humanize, false);
  assert.equal(cfg1.defaultConfig.humanize_speed, 'natural');
  assert.equal(cfg1.effectiveConfig.humanize, true);
  assert.equal(cfg1.effectiveConfig.humanize_seed, 1234);

  const cfg2 = await runtime.dispatchCommand('get_config', { tabId: tab2 });
  assert.equal(cfg2.effectiveConfig.humanize, false);

  mock.cdpCalls.length = 0;
  const clickRes = await runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'ref_btn' });
  assert.equal(clickRes.clicked, true);
  assert.equal(clickRes.humanized, true);
  const moveEvents = mock.cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved');
  assert.ok(moveEvents.length > 5, `expected curved multi-step move, got ${moveEvents.length}`);
  assert.ok(sleeps.length > 5);

  // Momentum scroll dispatches multiple wheel events summing to 360px
  mock.cdpCalls.length = 0;
  const scrollRes = await runtime.dispatchCommand('computer', {
    tabId,
    action: 'scroll',
    coordinate: [300, 200],
    scroll_direction: 'down',
    scroll_amount: 3,
  });
  assert.equal(scrollRes.humanized, true);
  const wheelEvents = mock.cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel');
  assert.equal(wheelEvents.length, scrollRes.ticks);
  assert.equal(
    wheelEvents.reduce((s, e) => s + e.params.deltaY, 0),
    360,
  );

  // Humanized typing records per-char delays
  const sleepsBeforeType = sleeps.length;
  const typeRes = await runtime.dispatchCommand('computer', { tabId, action: 'type', text: 'Hi!' });
  assert.deepEqual(typeRes, { typed: 3, humanized: true });
  assert.ok(sleeps.length >= sleepsBeforeType + 2);

  // Clearing per-tab override falls back to global default
  await runtime.dispatchCommand('set_config', { key: 'humanize', value: null, tabId });
  const afterClear = await runtime.dispatchCommand('get_config', { tabId });
  assert.equal(afterClear.effectiveConfig.humanize, false);
  await runtime.cdpInput.detachAll();
});

test('execute_code sandbox: batches chrome.* calls, captures logs, blocks escapes, kills infinite loops, enforces budget', async () => {
  const calls = [];
  const fakeBridge = {
    async callExtension(method, params) {
      calls.push({ method, params });
      if (method === 'tabs_context') {
        return { groupTitle: 'Antigravity', groupId: 1, tabs: [{ tabId: 11, url: 'https://example.com', title: 'Ex' }] };
      }
      if (method === 'find') {
        return { count: 1, matches: [{ ref: 'ref_7', role: 'button', name: params.query }] };
      }
      if (method === 'form_input') {
        return { updated: true, ref: params.ref, value: params.value };
      }
      if (method === 'read_page') {
        return { title: 'Ex', url: 'https://example.com', viewportWidth: 1200, viewportHeight: 800, tree: '[ref_7] button "Save"' };
      }
      return { ok: true };
    },
  };

  // 1. Multi-step batching via executeMcpTool('execute_code', ...)
  const batchContent = await executeMcpTool(
    fakeBridge,
    'execute_code',
    {
      code: `
        const ctx = await chrome.tabs_context();
        const tabId = ctx.tabs[0].tabId;
        const pageTree = await chrome.read_page({ tabId });
        const found = await chrome.find({ tabId, query: 'Save' });
        await sleep(5);
        await chrome.form_input({ tabId, ref: found.matches[0].ref, value: 'hello' });
        console.log('tree-len', pageTree.length);
        return { tabId, ref: found.matches[0].ref, hasTree: pageTree.includes('ref_7') };
      `,
    },
    { imageCache: new ImageCache(), planState: new PlanState() },
  );
  const parsed = JSON.parse(batchContent[0].text);
  assert.deepEqual(parsed.value, { tabId: 11, ref: 'ref_7', hasTree: true });
  assert.equal(parsed.toolCalls, 4);
  assert.equal(parsed.logs[0].text, 'tree-len 76');
  assert.equal(calls.length, 4);

  // 2. Sandbox realm-escape hardening: no process, no require, no eval/Function, no constructor climb, no recursive execute_code
  const securityProbe = await runExecuteCode({
    toolNames: ['tabs_context'],
    callTool: async () => [{ type: 'text', text: '{"ok":true}' }],
    code: `
      const results = {
        typeofProcess: typeof process,
        typeofRequire: typeof require,
        hasRecursiveExecuteCode: 'execute_code' in chrome,
      };
      try {
        chrome.tabs_context.constructor.constructor('return process')();
        results.fnEscape = 'ESCAPED';
      } catch (e) {
        results.fnEscape = e.name;
      }
      return results;
    `,
  });
  assert.deepEqual(securityProbe.value, {
    typeofProcess: 'undefined',
    typeofRequire: 'undefined',
    hasRecursiveExecuteCode: false,
    fnEscape: 'EvalError',
  });

  // 3. Restricted URL guard inside execute_code still blocks chrome:// URLs
  await assert.rejects(
    executeMcpTool(fakeBridge, 'execute_code', {
      code: `await chrome.navigate({ tabId: 11, url: 'chrome://settings' });`,
    }),
    /restricted URL is blocked/,
  );

  // 4. Infinite loop is forcefully terminated by worker timeout
  await assert.rejects(
    runExecuteCode({
      code: 'while (true) {}',
      timeoutMs: 200,
      toolNames: [],
      callTool: async () => [],
    }),
    /timed out after 200ms/,
  );

  // 5. maxToolCalls budget is enforced
  await assert.rejects(
    runExecuteCode({
      code: `
        for (let i = 0; i < 5; i++) {
          await chrome.tabs_context();
        }
      `,
      maxToolCalls: 2,
      toolNames: ['tabs_context'],
      callTool: async () => [{ type: 'text', text: '{}' }],
    }),
    /exceeded maxToolCalls budget \(2\)/,
  );
});

test('Content recorder, audit_replay HTML/JSON export, and demo_recorder 4-track trace + recipe distillation', async () => {
  // 1. Unit test ISOLATED-world content recorder directly against a synthetic DOM
  const listeners = new Map();
  const makeEl = (tag, attrs = {}, children = []) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      type: attrs.type || '',
      value: attrs.value ?? '',
      checked: Boolean(attrs.checked),
      textContent: attrs.textContent || '',
      childNodes: children,
      children: children.filter((c) => c.nodeType === 1),
      parentElement: null,
      previousElementSibling: null,
      getAttribute: (k) => (k in attrs ? String(attrs[k]) : null),
      getBoundingClientRect: () => ({ left: 20, top: 40, width: 100, height: 32 }),
      closest: () => null,
      getRootNode: () => fakeDoc,
    };
    for (let i = 0; i < children.length; i++) {
      children[i].parentElement = el;
      if (i > 0 && children[i - 1].nodeType === 1) children[i].previousElementSibling = children[i - 1];
    }
    return el;
  };

  const pwInput = makeEl('input', { id: 'pw', type: 'password', value: 'super-secret' });
  const emailInput = makeEl('input', { id: 'email', type: 'email', placeholder: 'Email', value: 'alice@example.com' });
  const delBtn = makeEl('button', { 'data-testid': 'delete-btn', textContent: 'Delete Account' }, [
    { nodeType: 3, nodeValue: 'Delete Account' },
  ]);
  const overlayEl = makeEl('div', { id: '__antigravity-chrome-overlay', textContent: 'Overlay' });
  const bodyEl = makeEl('body', {}, [pwInput, emailInput, delBtn, overlayEl]);

  const fakeDoc = {
    title: 'Settings',
    location: { href: 'https://app.example.com/settings' },
    body: bodyEl,
    documentElement: bodyEl,
    defaultView: {
      innerWidth: 1280,
      innerHeight: 720,
      scrollX: 0,
      scrollY: 140,
      addEventListener() {},
      removeEventListener() {},
    },
    querySelector: () => null,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
  };

  const rec = globalThis.__agyCreateRecorder(fakeDoc);

  // Audit snapshot masks all inputs by default and omits overlay
  const snapMasked = rec.snapshotDom({ maskInputs: true });
  const serializedStr = JSON.stringify(snapMasked);
  assert.equal(serializedStr.includes('super-secret'), false);
  assert.equal(serializedStr.includes('alice@example.com'), false);
  assert.equal(serializedStr.includes('__antigravity-chrome-overlay'), false);

  // Even with maskInputs: false, password fields stay masked
  const snapTeach = rec.snapshotDom({ maskInputs: false });
  assert.equal(JSON.stringify(snapTeach).includes('super-secret'), false);
  assert.equal(JSON.stringify(snapTeach).includes('alice@example.com'), true);

  // Demo recorder captures cursor, debounced input (masking password), and Alt+Click non-firing demonstration
  rec.startDemo();
  listeners.get('mousemove')({ clientX: 55, clientY: 65 });
  listeners.get('input')({ target: emailInput });
  listeners.get('change')({ target: emailInput });
  listeners.get('input')({ target: pwInput });
  listeners.get('change')({ target: pwInput });

  let prevented = false;
  let stoppedProp = false;
  listeners.get('click')({
    target: delBtn,
    clientX: 60,
    clientY: 52,
    button: 0,
    altKey: true,
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stoppedProp = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(stoppedProp, true);

  const demoOut = rec.stopDemo();
  assert.equal(demoOut.cursor.length, 1);
  assert.equal(demoOut.behavior.length, 3);
  assert.equal(demoOut.behavior[0].value, 'alice@example.com');
  assert.equal(demoOut.behavior[1].value, '••••••••');
  assert.equal(demoOut.behavior[2].altDemonstrateOnly, true);
  assert.equal(demoOut.behavior[2].anchor.cssSelector, 'button[data-testid="delete-btn"]');

  // 2. End-to-end service-worker + executeMcpTool for audit_replay and demo_recorder
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec2-test-'));
  try {
    const mock = makeMiniChrome();
    globalThis.__agyRecorder = rec;
    globalThis.__agyDomAgent = {
      formInput: () => ({ updated: true }),
      readPage: () => ({ title: 'Settings', url: 'https://app.example.com/settings', tree: '[ref_1] textbox' }),
    };

    const runtime = createExtensionRuntime({ chromeApi: mock.api });
    await runtime.init();
    const { tabId } = await runtime.dispatchCommand('tabs_create', { url: 'https://app.example.com/settings' });

    const bridgeClient = {
      callExtension: (method, params) => runtime.dispatchCommand(method, params),
    };
    const getClientRoots = async () => [{ uri: pathToFileURL(tmpWorkspace).href }];

    // Enable audit_mode and run an action
    await executeMcpTool(bridgeClient, 'set_config', { key: 'audit_mode', value: 'audit' });
    await executeMcpTool(bridgeClient, 'form_input', { tabId, ref: 'ref_1', value: 'hello' });

    const auditStatus = JSON.parse((await executeMcpTool(bridgeClient, 'audit_replay', { action: 'status' }))[0].text);
    assert.equal(auditStatus.actionCount, 1);
    assert.ok(auditStatus.segmentCount >= 1);

    const htmlOutPath = path.join(tmpWorkspace, 'session-audit.html');
    const exportAudit = JSON.parse(
      (
        await executeMcpTool(
          bridgeClient,
          'audit_replay',
          { action: 'export', outputPath: htmlOutPath },
          { getClientRoots },
        )
      )[0].text,
    );
    assert.equal(exportAudit.exported, true);
    assert.equal(exportAudit.format, 'html');
    const htmlContent = fs.readFileSync(htmlOutPath, 'utf8');
    assert.ok(htmlContent.includes('Antigravity Audit Replay'));

    // XSS script-breakout check on buildAuditReplayHtml
    const xssHtml = buildAuditReplayHtml({ sessionId: '</script><script>alert(1)</script>' });
    assert.equal(xssHtml.includes('</script><script>alert(1)'), false);

    // Rejects export outside workspace roots
    await assert.rejects(
      executeMcpTool(
        bridgeClient,
        'audit_replay',
        { action: 'export', outputPath: '/tmp/outside-audit.html' },
        { getClientRoots },
      ),
      /only writes inside the project directory/,
    );

    // Demo recorder lifecycle: start -> badge REC -> pushed events from managed tab -> annotate -> stop -> recipe + export
    const startDemoRes = JSON.parse(
      (
        await executeMcpTool(bridgeClient, 'demo_recorder', {
          action: 'start',
          title: 'Delete Flow Demo',
          notes: 'Show where delete button lives without clicking it for real',
        })
      )[0].text,
    );
    assert.equal(startDemoRes.recording, true);
    assert.equal(mock.badges.at(-1), 'REC');

    // Simulate content script pushing batch from managed tab vs unmanaged tab
    for (const fn of mock.messageListeners) {
      fn(
        {
          type: 'agy:recorder-events',
          kind: 'demo',
          behavior: demoOut.behavior,
          cursor: demoOut.cursor,
        },
        { id: mock.api.runtime.id, tab: { id: tabId } },
        () => {},
      );
      // Unmanaged tab 999 must be ignored
      fn(
        {
          type: 'agy:recorder-events',
          kind: 'demo',
          behavior: [{ ts: Date.now(), type: 'click', anchor: { tag: 'a', name: 'Evil' } }],
          cursor: [],
        },
        { id: mock.api.runtime.id, tab: { id: 999 } },
        () => {},
      );
    }
    await new Promise((r) => setTimeout(r, 20));

    await executeMcpTool(bridgeClient, 'demo_recorder', {
      action: 'annotate',
      text: 'Hold Alt while clicking Delete Account',
      source: 'speech',
    });

    const stopRes = JSON.parse((await executeMcpTool(bridgeClient, 'demo_recorder', { action: 'stop' }))[0].text);
    assert.equal(stopRes.recording, false);
    assert.equal(mock.badges.at(-1), '');
    assert.equal(stopRes.trace.behavior.some((b) => b.anchor?.name === 'Evil'), false);
    assert.ok(stopRes.trace.recipe.some((line) => line.includes('demonstrated with Alt+Click')));
    assert.equal(stopRes.trace.narration.length, 2);

    const mdPath = path.join(tmpWorkspace, 'demo-recipe.md');
    const exportedDemo = JSON.parse(
      (
        await executeMcpTool(
          bridgeClient,
          'demo_recorder',
          { action: 'export', outputPath: mdPath },
          { getClientRoots },
        )
      )[0].text,
    );
    assert.equal(exportedDemo.exported, true);
    assert.equal(exportedDemo.format, 'markdown');
    assert.ok(fs.readFileSync(mdPath, 'utf8').includes('Delete Flow Demo'));

    const directRecipe = distillDemoRecipe(stopRes.trace);
    assert.ok(directRecipe.length >= 4);
    await runtime.cdpInput.detachAll();
  } finally {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
  }
});
