import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { McpServer } from '../src/mcp/server.mjs';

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

test('McpServer advertises prompts and resources and exposes Saved Shortcuts via prompts/list & prompts/get', async () => {
  const calls = [];
  const bridgeClient = {
    async ensureHub() {},
    async close() {},
    async callExtension(method, params, opts) {
      calls.push({ method, params, opts });
      if (method === 'shortcuts_list') {
        return {
          count: 2,
          shortcuts: [
            { name: 'audit-console', prompt: 'Check console errors and summarize failing requests.' },
            { name: 'login-check', prompt: 'Verify logged-in header on current tab.' },
          ],
        };
      }
      if (method === 'shortcuts_execute') {
        if (params.name === 'audit-console') {
          return { found: true, name: 'audit-console', prompt: 'Check console errors and summarize failing requests.' };
        }
        throw new Error(`Shortcut "${params.name}" not found`);
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };

  const { rpc, close } = createHarness(bridgeClient);
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.deepEqual(init.result.capabilities.prompts, { listChanged: false });
    assert.deepEqual(init.result.capabilities.resources, { subscribe: false, listChanged: false });

    const listed = await rpc('prompts/list');
    assert.equal(listed.result.prompts.length, 2);
    assert.equal(listed.result.prompts[0].name, 'shortcut:audit-console');
    assert.match(listed.result.prompts[0].description, /Check console errors/);
    assert.equal(calls[0].opts.autoLaunch, false);

    const got = await rpc('prompts/get', {
      name: 'shortcut:audit-console',
      arguments: { notes: 'Focus on 500 responses' },
    });
    assert.equal(got.result.messages.length, 1);
    assert.equal(got.result.messages[0].role, 'user');
    assert.match(got.result.messages[0].content.text, /Check console errors/);
    assert.match(got.result.messages[0].content.text, /Focus on 500 responses/);

    const missing = await rpc('prompts/get', { name: 'shortcut:does-not-exist' });
    assert.equal(missing.error.code, -32602);

    const invalid = await rpc('prompts/get', { name: 'raw-invalid-name' });
    assert.equal(invalid.error.code, -32602);
  } finally {
    await close();
  }
});

test('McpServer prompts/list and chrome://tabs degrade cleanly when Chrome extension is disconnected', async () => {
  const calls = [];
  const bridgeClient = {
    async ensureHub() {},
    async close() {},
    readExistingState() {
      return {
        pid: 12345,
        ipcSocketPath: '/tmp/bridge.sock',
        token: 'super-secret-token-must-never-leak',
        pairingKey: 'super-secret-pairing-key',
        startedAt: '2026-12-24T00:00:00.000Z',
      };
    },
    async listBrowsers() {
      return [];
    },
    async callExtension(method, params, opts) {
      calls.push({ method, params, opts });
      throw new Error('Chrome extension is not connected.');
    },
  };

  const { rpc, close } = createHarness(bridgeClient);
  try {
    const prompts = await rpc('prompts/list');
    assert.deepEqual(prompts.result, { prompts: [] });
    assert.equal(calls[0].opts.autoLaunch, false);

    const resources = await rpc('resources/list');
    assert.deepEqual(
      resources.result.resources.map((r) => r.uri),
      ['chrome://status', 'chrome://tabs'],
    );

    const status = await rpc('resources/read', { uri: 'chrome://status' });
    const statusText = status.result.contents[0].text;
    assert.ok(!statusText.includes('super-secret-token'), 'bridge token must never leak in chrome://status');
    assert.ok(!statusText.includes('super-secret-pairing'), 'pairing key must never leak in chrome://status');
    const parsedStatus = JSON.parse(statusText);
    assert.equal(parsedStatus.connected, false);
    assert.equal(parsedStatus.hub.pid, 12345);
    assert.equal(parsedStatus.hub.transport, 'ipc');

    const tabs = await rpc('resources/read', { uri: 'chrome://tabs' });
    const parsedTabs = JSON.parse(tabs.result.contents[0].text);
    assert.equal(parsedTabs.connected, false);
    assert.deepEqual(parsedTabs.tabs, []);
    assert.equal(calls[1].method, 'tabs_context');
    assert.deepEqual(calls[1].params, { createIfEmpty: false });
    assert.equal(calls[1].opts.autoLaunch, false);

    const unknown = await rpc('resources/read', { uri: 'chrome://unknown' });
    assert.equal(unknown.error.code, -32602);
  } finally {
    await close();
  }
});

test('McpServer chrome://tabs and chrome://status return live managed tabs and browser list when connected', async () => {
  const bridgeClient = {
    async ensureHub() {},
    async close() {},
    readExistingState() {
      return { pid: 999, ipcSocketPath: '/tmp/bridge.sock', startedAt: '2026-12-24T01:00:00.000Z' };
    },
    async listBrowsers() {
      return [{ id: 'chrome-1', name: 'Google Chrome', active: true }];
    },
    async callExtension(method, params) {
      if (method === 'tabs_context') {
        assert.deepEqual(params, { createIfEmpty: false });
        return {
          groupId: 7,
          tabs: [{ tabId: 42, title: 'App Dashboard', url: 'https://app.example.com', active: true }],
        };
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const { rpc, close } = createHarness(bridgeClient);
  try {
    const status = await rpc('resources/read', { uri: 'chrome://status' });
    const statusJson = JSON.parse(status.result.contents[0].text);
    assert.equal(statusJson.connected, true);
    assert.equal(statusJson.browserCount, 1);
    assert.equal(statusJson.browsers[0].name, 'Google Chrome');

    const tabs = await rpc('resources/read', { uri: 'chrome://tabs' });
    const tabsJson = JSON.parse(tabs.result.contents[0].text);
    assert.equal(tabsJson.connected, true);
    assert.equal(tabsJson.tabs.length, 1);
    assert.equal(tabsJson.tabs[0].tabId, 42);
  } finally {
    await close();
  }
});
