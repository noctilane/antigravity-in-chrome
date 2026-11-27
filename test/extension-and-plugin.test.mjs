import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createExtensionRuntime } from '../extension/background/service-worker.js';
import { installNativeHost } from '../scripts/install-host.mjs';
import { installAntigravityPlugin } from '../scripts/install-plugin.mjs';
import { DEFAULT_EXTENSION_ID } from '../src/shared/constants.mjs';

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
          Object.assign(t, patch, { status: 'complete' });
          return t;
        },
        async remove(tabId) {
          tabs.delete(tabId);
        },
        async sendMessage() {},
        async captureVisibleTab() {
          return `data:image/png;base64,${png16Base64}`;
        },
        onUpdated: { addListener() {}, removeListener() {} },
      },
      windows: {
        async update(windowId, bounds) {
          return { id: windowId, ...bounds };
        },
      },
      scripting: {
        async executeScript({ func, args = [] }) {
          globalThis.__agyDomAgent = {
            locateTarget: () => ({ x: 240, y: 180 }),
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

  // 1. Ungrouped personal tab (#1) cannot be accessed until attached
  await assert.rejects(runtime.dispatchCommand('read_page', { tabId: 1 }), /not in the "Antigravity" tab group/);

  // 2. tabs_context(createIfEmpty: true) creates a grouped tab (#10)
  const ctx = await runtime.dispatchCommand('tabs_context', { createIfEmpty: true, includeAllTabs: true });
  assert.equal(ctx.tabs.length, 1);
  const tabId = ctx.tabs[0].tabId;
  assert.equal(ctx.otherTabs.length, 1);

  // 3. Navigate + GIF recording + CDP click & zoom screenshot
  await runtime.dispatchCommand('gif_creator', { tabId, action: 'start_recording' });
  const navRes = await runtime.dispatchCommand('navigate', { tabId, url: 'https://staging.example.com/dashboard' });
  assert.equal(navRes.url, 'https://staging.example.com/dashboard');

  await runtime.dispatchCommand('computer', { tabId, action: 'left_click', ref: 'ref_1', modifiers: 'shift' });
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
  const jsRes = await runtime.dispatchCommand('javascript_tool', { tabId, text: '21 * 2' });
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
});

test('Native Host installer, Plugin installer, and Antigravity manifests conform to specification', () => {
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
      'disabled',
    ]);
    const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    for (const key of Object.keys(pluginJson)) {
      assert.ok(allowedPluginFields.has(key), `Disallowed top-level key in plugin.json: ${key}`);
    }
    assert.ok(fs.existsSync(path.join(REPO_ROOT, pluginJson.logo)));
    assert.ok(pluginJson.suggestedPrompts.length <= 3);

    const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
    const serverEntry = mcpConfig.mcpServers.antigravity_in_chrome;
    assert.equal(serverEntry.command, 'agy-node');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, serverEntry.args[0])));

    const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'antigravity-in-chrome', 'SKILL.md'), 'utf8');
    assert.match(skillMd, /^---\nname: antigravity-in-chrome\ndescription:/);

    const extManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'manifest.json'), 'utf8'));
    assert.equal(extManifest.manifest_version, 3);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'extension', extManifest.side_panel.default_path)));
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'extension', extManifest.background.service_worker)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
