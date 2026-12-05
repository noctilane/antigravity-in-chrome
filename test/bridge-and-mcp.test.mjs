import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { BridgeClient } from '../src/bridge/client.mjs';
import { startNativeMessagingBridge } from '../src/bridge/native-host.mjs';
import { McpServer } from '../src/mcp/server.mjs';
import { attachNativeStream } from '../src/shared/native-framing.mjs';
import { createInProcessConnector } from './helpers/inproc-net.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createRpcClient(mcpInput, mcpOutput) {
  let nextId = 1;
  const pending = new Map();
  let buf = '';

  mcpOutput.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        mcpInput.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params = {}) {
      mcpInput.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
  };
}

test('Multi-client BridgeHub + Native Messaging Host + MCP Server end-to-end tool flow', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-e2e-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  const iconPngPath = path.join(__dirname, '..', 'extension', 'icons', 'icon16.png');
  const iconBase64 = fs.readFileSync(iconPngPath).toString('base64');

  let bridge1;
  const createConnection = createInProcessConnector(() => bridge1?._ownedHub?._ipcServer);

  const clientOpts = {
    stateFilePath,
    ipcSocketPath: null,
    listenTcp: false,
    createConnection,
    waitForExtensionMs: 120,
    unref: true,
  };

  // Primary MCP server (owns Hub) + Secondary MCP server (shares Hub via HTTP/IPC!)
  bridge1 = new BridgeClient(clientOpts);
  const bridge2 = new BridgeClient(clientOpts);

  const in1 = new PassThrough();
  const out1 = new PassThrough();
  const mcp1 = new McpServer({ bridgeClient: bridge1, input: in1, output: out1 }).start();
  const rpc1 = createRpcClient(in1, out1);

  const in2 = new PassThrough();
  const out2 = new PassThrough();
  const mcp2 = new McpServer({ bridgeClient: bridge2, input: in2, output: out2 }).start();
  const rpc2 = createRpcClient(in2, out2);

  // Simulated Chrome Extension connected via Native Messaging Host stdio!
  const extToHost = new PassThrough();
  const hostToExt = new PassThrough();
  let nativeBridge;

  try {
    // 1. Initialize & list tools
    const initRes = await rpc1.request('initialize', { protocolVersion: '2025-03-26' });
    rpc1.notify('notifications/initialized');
    assert.equal(initRes.result.protocolVersion, '2025-03-26');

    const toolsRes = await rpc1.request('tools/list');
    assert.equal(toolsRes.result.tools.length, 17);

    // 2. Calling a browser tool before extension connects yields a clean MCP tool error
    const disconnRes = await rpc1.request('tools/call', {
      name: 'tabs_context',
      arguments: { createIfEmpty: true },
    });
    assert.equal(disconnRes.result.isError, true);
    assert.match(disconnRes.result.content[0].text, /not connected/);

    // 3. Connect simulated Chrome Extension through Native Messaging Host
    const seenByExtension = [];
    const uploadChunks = {};
    let maxChunksSeen = 0;
    const extChannel = attachNativeStream(hostToExt, extToHost, {
      onMessage: (msg) => {
        if (msg.type !== 'command') return;
        seenByExtension.push(msg.method);
        if (msg.method === 'tabs_context') {
          extChannel.send({
            id: msg.id,
            result: { groupId: 7, tabs: [{ tabId: 101, title: 'App', url: 'https://app.example.com', active: true }] },
          });
        } else if (msg.method === 'read_page') {
          extChannel.send({
            id: msg.id,
            result: {
              title: 'Dashboard',
              url: 'https://app.example.com',
              viewportWidth: 1280,
              viewportHeight: 800,
              tree: '[ref_1] button "Deploy"',
            },
          });
        } else if (msg.method === 'computer' && msg.params.action === 'screenshot') {
          extChannel.send({
            id: msg.id,
            result: {
              base64Data: iconBase64,
              mimeType: 'image/png',
              viewportWidth: 1280,
              viewportHeight: 800,
            },
          });
        } else if (msg.method === 'upload_chunk') {
          // Chrome rejects host->extension messages over 1 MB: every chunk must fit
          assert.ok(Buffer.byteLength(JSON.stringify(msg)) < 1024 * 1024);
          (uploadChunks[msg.params.uploadId] ??= []).push(msg.params.data);
          maxChunksSeen = Math.max(maxChunksSeen, msg.params.total);
          extChannel.send({ id: msg.id, result: { received: msg.params.index + 1 } });
        } else if (msg.method === 'upload_image') {
          const data = uploadChunks[msg.params.uploadId].join('');
          extChannel.send({
            id: msg.id,
            result: { uploaded: true, fileName: msg.params.fileName, bytes: Buffer.from(data, 'base64').length },
          });
        } else if (msg.method === 'gif_creator' && msg.params.action === 'export') {
          extChannel.send({
            id: msg.id,
            result: { frames: [{ pngBase64: iconBase64, delayMs: 200 }, { pngBase64: iconBase64, delayMs: 300 }] },
          });
        }
      },
    });

    nativeBridge = await startNativeMessagingBridge({
      readable: extToHost,
      writable: hostToExt,
      clientOptions: clientOpts,
    });
    extChannel.send({ type: 'hello', meta: { extensionVersion: '0.1.0' } });

    // 4. Primary MCP calls tabs_context & screenshot; Secondary MCP shares the same extension for read_page!
    const tabsRes = await rpc1.request('tools/call', { name: 'tabs_context', arguments: {} });
    assert.equal(tabsRes.result.isError, false);
    assert.match(tabsRes.result.content[0].text, /app\.example\.com/);

    const readRes = await rpc2.request('tools/call', { name: 'read_page', arguments: { tabId: 101 } });
    assert.equal(readRes.result.isError, false);
    assert.match(readRes.result.content[0].text, /\[ref_1\] button "Deploy"/);

    const shotRes = await rpc1.request('tools/call', {
      name: 'computer',
      arguments: { tabId: 101, action: 'screenshot' },
    });
    assert.equal(shotRes.result.content[0].type, 'image');
    assert.equal(shotRes.result.content[0].mimeType, 'image/png');

    // 5. Blocked URL rejected before touching extension; upload_image & gif_creator export work end-to-end
    const blockedNav = await rpc1.request('tools/call', {
      name: 'navigate',
      arguments: { tabId: 101, url: 'chrome://settings' },
    });
    assert.equal(blockedNav.result.isError, true);
    assert.match(blockedNav.result.content[0].text, /restricted URL/);

    // With no MCP roots and cwd = plugin repo, file tools are disabled rather than
    // treating the plugin's own directory as the user's project.
    const pluginDirUpload = await rpc2.request('tools/call', {
      name: 'upload_image',
      arguments: { tabId: 101, ref: 'ref_9', filePath: iconPngPath },
    });
    assert.equal(pluginDirUpload.result.isError, true);
    assert.match(pluginDirUpload.result.content[0].text, /disabled/);

    const projectDir = path.join(tmpDir, 'project');
    fs.mkdirSync(projectDir);
    const projectIcon = path.join(projectDir, 'icon16.png');
    fs.copyFileSync(iconPngPath, projectIcon);
    const bigFile = path.join(projectDir, 'big.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(1_500_000, 7)); // > 1 MB native messaging cap
    const outGifPath = path.join(projectDir, 'demo.gif');
    const prevRoots = process.env.AGY_CHROME_UPLOAD_ROOTS;
    process.env.AGY_CHROME_UPLOAD_ROOTS = projectDir;
    let uploadRes;
    let outsideGif;
    let gifRes;
    try {
      uploadRes = await rpc2.request('tools/call', {
        name: 'upload_image',
        arguments: { tabId: 101, ref: 'ref_9', filePath: projectIcon },
      });
      const bigRes = await rpc2.request('tools/call', {
        name: 'upload_image',
        arguments: { tabId: 101, ref: 'ref_9', filePath: bigFile },
      });
      assert.equal(bigRes.result.isError, false, bigRes.result.content[0].text);
      assert.match(bigRes.result.content[0].text, /"bytes":1500000/);
      assert.ok(maxChunksSeen >= 4);
      outsideGif = await rpc1.request('tools/call', {
        name: 'gif_creator',
        arguments: { tabId: 101, action: 'export', outputPath: path.join(tmpDir, 'demo.gif') },
      });
      gifRes = await rpc1.request('tools/call', {
        name: 'gif_creator',
        arguments: { tabId: 101, action: 'export', outputPath: outGifPath },
      });
    } finally {
      if (prevRoots === undefined) delete process.env.AGY_CHROME_UPLOAD_ROOTS;
      else process.env.AGY_CHROME_UPLOAD_ROOTS = prevRoots;
    }
    assert.equal(uploadRes.result.isError, false);
    assert.match(uploadRes.result.content[0].text, /icon16\.png/);
    // GIF export outside the project directory is refused
    assert.equal(outsideGif.result.isError, true);
    assert.match(outsideGif.result.content[0].text, /project directory/);
    assert.equal(gifRes.result.isError, false);
    const gifBytes = fs.readFileSync(outGifPath);
    assert.equal(gifBytes.subarray(0, 6).toString('ascii'), 'GIF89a');

    // 6. Unknown method returns JSON-RPC -32601
    const unknownMethod = await rpc1.request('nonexistent/method');
    assert.equal(unknownMethod.error.code, -32601);
  } finally {
    await nativeBridge?.shutdown();
    await mcp2.close();
    await mcp1.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BridgeClient connects to an existing hub without createConnection and auto-launches Chrome when disconnected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-real-ipc-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  const ipcSocketPath = process.platform === 'win32' ? null : path.join(tmpDir, 'hub.sock');

  let client1;
  let client2;
  let nativeBridge;
  try {
    // 1. Real transport (no createConnection): verify client2 discovers client1's hub without ERR_HTTP_INVALID_HEADER_VALUE
    let launchCount = 0;
    const extToHost = new PassThrough();
    const hostToExt = new PassThrough();
    const extChannel = attachNativeStream(hostToExt, extToHost, {
      onMessage(msg) {
        if (msg.type === 'command' && msg.method === 'tabs_context') {
          extChannel.send({
            id: msg.id,
            result: { groupTitle: 'Antigravity', groupId: 7, tabs: [{ tabId: 42, url: 'about:blank' }] },
          });
        }
      },
    });

    client1 = new BridgeClient({
      stateFilePath,
      ipcSocketPath,
      listenTcp: process.platform === 'win32',
      port: 0,
      waitForExtensionMs: 50,
      autoLaunchBrowser: true,
      browserLaunchTimeoutMs: 3000,
      launchBrowser: async () => {
        launchCount++;
        // Simulate Chrome waking up and spawning the Native Messaging host on the real socket
        nativeBridge = await startNativeMessagingBridge({
          readable: extToHost,
          writable: hostToExt,
          clientOptions: { stateFilePath, ipcSocketPath, listenTcp: false },
        });
        return { launched: true };
      },
    });

    // Triggering callExtension while disconnected should auto-launch Chrome and succeed once connected
    const res1 = await client1.callExtension('tabs_context', { createIfEmpty: true });
    assert.equal(launchCount, 1);
    assert.equal(res1.tabs[0].tabId, 42);

    // 2. A second BridgeClient with no createConnection probes and reuses the existing hub in remote mode
    client2 = new BridgeClient({
      stateFilePath,
      ipcSocketPath,
      listenTcp: false,
      waitForExtensionMs: 200,
    });
    const ensure2 = await client2.ensureHub();
    assert.equal(ensure2.mode, 'remote');
    const res2 = await client2.callExtension('tabs_context', { createIfEmpty: true });
    assert.equal(res2.tabs[0].tabId, 42);
  } finally {
    await nativeBridge?.shutdown();
    await client2?.close();
    await client1?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
