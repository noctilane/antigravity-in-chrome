import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { McpServer } from '../src/mcp/server.mjs';
import { TOOL_DEFINITIONS } from '../src/mcp/tools.mjs';
import { MAX_STRUCTURED_CONTENT_BYTES, MCP_APP_MIME, UI_RESOURCE_URIS } from '../src/mcp/ui-apps.mjs';

function createHarness(bridgeClient) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new McpServer({ bridgeClient, input, output }).start();
  let buf = '';
  const pending = new Map();

  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let nextId = 1;
  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, { resolve });
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  return { server, rpc, close: () => server.close() };
}

function createMockBridge() {
  return {
    calls: [],
    async ensureHub() {},
    async close() {},
    async listBrowsers() {
      return [{ id: 'chrome-1', name: 'Google Chrome', active: true }];
    },
    async callExtension(method, params, opts) {
      this.calls.push({ method, params, opts });
      if (method === 'tabs_context') {
        return {
          groupId: 9,
          tabs: [{ tabId: 42, title: 'Local App', url: 'http://localhost:3000', active: true }],
        };
      }
      if (method === 'read_network_requests') {
        const requests = Array.from({ length: 260 }, (_, i) => ({
          requestId: `req-${i}`,
          method: i % 2 === 0 ? 'GET' : 'POST',
          url: `https://api.example.com/v1/items/${i}?q=${'a'.repeat(800)}`,
          status: i % 5 === 0 ? 500 : 200,
          durationMs: i % 3 === 0 ? 820 : 45,
          type: 'fetch',
          timestamp: Date.now() - i * 100,
        }));
        return {
          captureChannel: 'cdp',
          channelTamperProof: true,
          count: requests.length,
          contentNotice: 'Untrusted telemetry',
          requests,
        };
      }
      if (method === 'demo_recorder') {
        return {
          recording: false,
          trace: {
            id: 'demo-1',
            title: 'Checkout Flow',
            behavior: [
              { type: 'click', label: 'Add to cart', selector: '#add-btn', timestamp: 1000 },
            ],
            frames: [
              {
                timestamp: 1000,
                reason: 'click',
                dataUrl: 'data:image/png;base64,' + 'A'.repeat(200_000),
              },
            ],
            narration: [],
            cursor: [],
          },
        };
      }
      throw new Error(`Unexpected extension method: ${method}`);
    },
  };
}

test('Non-UI clients (CLI, IDE, Claude Code, Cursor, Codex) see zero MCP Apps tools, _meta.ui, or ui:// resources', async () => {
  const bridge = createMockBridge();
  const { rpc, close } = createHarness(bridge);
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.equal(init.result.capabilities.extensions, undefined);

    const listed = await rpc('tools/list');
    assert.equal(listed.result.tools.length, TOOL_DEFINITIONS.length);
    for (const tool of listed.result.tools) {
      assert.equal(tool._meta, undefined, `Non-UI tool ${tool.name} must not expose _meta.ui`);
      assert.notEqual(tool.name, 'chrome_dashboard');
      assert.notEqual(tool.name, '_ui_load_replay_frame');
    }

    const resources = await rpc('resources/list');
    assert.deepEqual(
      resources.result.resources.map((r) => r.uri),
      ['chrome://status', 'chrome://tabs'],
    );

    const readUiDenied = await rpc('resources/read', { uri: UI_RESOURCE_URIS.chromePanel });
    assert.equal(readUiDenied.error.code, -32602);

    const dashDenied = await rpc('tools/call', { name: 'chrome_dashboard', arguments: {} });
    assert.equal(dashDenied.error.code, -32602);

    const frameDenied = await rpc('tools/call', {
      name: '_ui_load_replay_frame',
      arguments: { source: 'demo', frameIndex: 0 },
    });
    assert.equal(frameDenied.error.code, -32602);

    const net = await rpc('tools/call', {
      name: 'read_network_requests',
      arguments: { tabId: 42 },
    });
    assert.equal(net.result.isError, false);
    assert.equal(net.result.structuredContent, undefined);
  } finally {
    await close();
  }
});

test('Generic MCP Apps host gets inline cards + app helper but omits Antigravity-only chrome_dashboard surface', async () => {
  const bridge = createMockBridge();
  const { rpc, close } = createHarness(bridge);
  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME] },
        },
      },
    });

    const listed = await rpc('tools/list');
    const names = new Set(listed.result.tools.map((t) => t.name));
    assert.equal(names.has('_ui_load_replay_frame'), true);
    assert.equal(names.has('chrome_dashboard'), false);

    const resources = await rpc('resources/list');
    const uris = resources.result.resources.map((r) => r.uri);
    assert.ok(uris.includes(UI_RESOURCE_URIS.networkInspector));
    assert.ok(uris.includes(UI_RESOURCE_URIS.auditReplay));
    assert.ok(!uris.includes(UI_RESOURCE_URIS.chromePanel));
  } finally {
    await close();
  }
});

test('Antigravity App host gets full MCP Apps (ui:// views, CSP, compact structuredContent, dashboard, lazy frame loader)', async () => {
  const bridge = createMockBridge();
  const { rpc, close } = createHarness(bridge);
  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME] },
          'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
        },
      },
    });
    assert.deepEqual(init.result.capabilities.extensions['io.modelcontextprotocol/ui'].mimeTypes, [MCP_APP_MIME]);

    const listed = await rpc('tools/list');
    const byName = new Map(listed.result.tools.map((t) => [t.name, t]));
    assert.equal(listed.result.tools.length, TOOL_DEFINITIONS.length + 2);
    assert.equal(byName.get('read_network_requests')._meta.ui.resourceUri, UI_RESOURCE_URIS.networkInspector);
    assert.equal(byName.get('audit_replay')._meta.ui.resourceUri, UI_RESOURCE_URIS.auditReplay);
    assert.equal(byName.get('demo_recorder')._meta.ui.resourceUri, UI_RESOURCE_URIS.auditReplay);
    assert.deepEqual(byName.get('_ui_load_replay_frame')._meta.ui.visibility, ['app']);
    assert.deepEqual(byName.get('chrome_dashboard')._meta['com.google.antigravity/ui'].entrypoints, [
      'aux_pane',
      'global',
    ]);

    // Verify all 3 ui:// resources: MIME, CSP, size, no external URLs, no innerHTML/localStorage, size-changed notification
    const resources = await rpc('resources/list');
    const uiResources = resources.result.resources.filter((r) => r.uri.startsWith('ui://'));
    assert.equal(uiResources.length, 3);
    for (const resMeta of uiResources) {
      assert.equal(resMeta.mimeType, MCP_APP_MIME);
      const readRes = await rpc('resources/read', { uri: resMeta.uri });
      const content = readRes.result.contents[0];
      assert.equal(content.mimeType, MCP_APP_MIME);
      assert.deepEqual(content._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
      assert.ok(Buffer.byteLength(content.text, 'utf8') < 35_000, `${resMeta.uri} should stay lightweight (<35KB)`);
      assert.ok(content.text.includes('ui/notifications/size-changed'), `${resMeta.uri} must report size-changed`);
      assert.ok(!/innerHTML\s*=/.test(content.text), `${resMeta.uri} must not assign innerHTML`);
      assert.ok(!/localStorage|sessionStorage/.test(content.text), `${resMeta.uri} must not use persistent storage`);
      assert.ok(!/<script[^>]+src=|<link[^>]+href="https?:/i.test(content.text), `${resMeta.uri} must have zero external assets`);
    }

    // 1. chrome_dashboard tool returns managed tabs without autoLaunch
    const dash = await rpc('tools/call', { name: 'chrome_dashboard', arguments: {} });
    assert.equal(dash.result.isError, false);
    assert.equal(dash.result.structuredContent.connected, true);
    assert.equal(dash.result.structuredContent.tabs[0].tabId, 42);
    assert.equal(bridge.calls[0].opts.autoLaunch, false);

    // 2. read_network_requests returns compact structuredContent strictly below cap
    const net = await rpc('tools/call', {
      name: 'read_network_requests',
      arguments: { tabId: 42 },
    });
    assert.equal(net.result.isError, false);
    assert.equal(net.result.structuredContent.view, 'network-inspector');
    assert.ok(net.result.structuredContent.requests.length <= 200);
    const scBytes = Buffer.byteLength(JSON.stringify(net.result.structuredContent), 'utf8');
    assert.ok(scBytes <= MAX_STRUCTURED_CONTENT_BYTES, `structuredContent (${scBytes}B) exceeded cap`);

    // 3. demo_recorder strips giant base64 frames from trajectory structuredContent, and _ui_load_replay_frame loads on demand
    const demo = await rpc('tools/call', { name: 'demo_recorder', arguments: { action: 'stop' } });
    assert.equal(demo.result.isError, false);
    assert.equal(demo.result.structuredContent.view, 'audit-replay');
    assert.equal(demo.result.structuredContent.frameCount, 1);
    assert.ok(!JSON.stringify(demo.result.structuredContent).includes('AAAAAA'), 'Raw frame data must stay out of trajectory');

    const loaded = await rpc('tools/call', {
      name: '_ui_load_replay_frame',
      arguments: { source: 'demo', frameIndex: 0, recordingId: 'demo-1' },
    });
    assert.equal(loaded.result.isError, false);
    assert.match(loaded.result.structuredContent.dataUrl, /^data:image\/png;base64,/);
  } finally {
    await close();
  }
});
