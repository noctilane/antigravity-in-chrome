import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { BridgeClient } from '../src/bridge/client.mjs';
import { getDefaultIpcSocketPath, isNamedPipePath } from '../src/bridge/hub.mjs';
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
    unref: false,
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
    assert.equal(toolsRes.result.tools.length, 34);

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
    let forceUploadFallback = false;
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
          if (Array.isArray(msg.params.files)) {
            if (forceUploadFallback) {
              extChannel.send({
                id: msg.id,
                result: { uploaded: false, needsFallback: true, reason: 'dropzone' },
              });
            } else {
              const fileNames = msg.params.files.map((f) => path.basename(f));
              extChannel.send({
                id: msg.id,
                result: {
                  uploaded: true,
                  mode: 'cdp-file-input',
                  fileCount: fileNames.length,
                  fileNames,
                  fileName: fileNames[0],
                },
              });
            }
          } else if (Array.isArray(msg.params.uploadIds)) {
            const totalBytes = msg.params.uploadIds.reduce((sum, u) => {
              const data = uploadChunks[u.uploadId].join('');
              return sum + Buffer.from(data, 'base64').length;
            }, 0);
            extChannel.send({
              id: msg.id,
              result: {
                uploaded: true,
                mode: 'dropzone',
                fileCount: msg.params.uploadIds.length,
                fileNames: msg.params.uploadIds.map((u) => u.fileName),
                bytes: totalBytes,
              },
            });
          } else {
            const data = uploadChunks[msg.params.uploadId].join('');
            extChannel.send({
              id: msg.id,
              result: { uploaded: true, mode: 'dropzone', fileName: msg.params.fileName, bytes: Buffer.from(data, 'base64').length },
            });
          }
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
    extChannel.send({ type: 'hello', meta: { extensionVersion: '0.1.0', browserId: 'br_main', browserName: 'Chrome' } });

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
    const shotMeta = JSON.parse(shotRes.result.content[1].text);
    assert.match(shotMeta.imageId, /^img_/);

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
      // CDP-first single-file upload
      uploadRes = await rpc2.request('tools/call', {
        name: 'upload_image',
        arguments: { tabId: 101, ref: 'ref_9', filePath: projectIcon },
      });
      // Chunked fallback for >1 MB file when extension requests fallback
      forceUploadFallback = true;
      const bigRes = await rpc2.request('tools/call', {
        name: 'upload_image',
        arguments: { tabId: 101, ref: 'ref_9', filePath: bigFile },
      });
      assert.equal(bigRes.result.isError, false, bigRes.result.content[0].text);
      assert.match(bigRes.result.content[0].text, /"bytes":1500000/);
      assert.ok(maxChunksSeen >= 4);
      // Multi-file chunked fallback
      const multiFallbackRes = await rpc2.request('tools/call', {
        name: 'upload_image',
        arguments: { tabId: 101, ref: 'ref_9', paths: [projectIcon, bigFile] },
      });
      assert.equal(multiFallbackRes.result.isError, false, multiFallbackRes.result.content[0].text);
      const multiFallbackBody = JSON.parse(multiFallbackRes.result.content[0].text);
      assert.equal(multiFallbackBody.fileCount, 2);
      forceUploadFallback = false;
      // Re-upload cached screenshot by imageId via CDP-first path
      const reuploadRes = await rpc1.request('tools/call', {
        name: 'upload_image',
        arguments: { tabId: 101, ref: 'ref_9', imageId: shotMeta.imageId },
      });
      assert.equal(reuploadRes.result.isError, false, reuploadRes.result.content[0].text);
      assert.equal(JSON.parse(reuploadRes.result.content[0].text).mode, 'cdp-file-input');
      // save_to_disk inside and outside project root
      const saveRes = await rpc1.request('tools/call', {
        name: 'computer',
        arguments: { tabId: 101, action: 'screenshot', save_to_disk: true },
      });
      assert.equal(saveRes.result.isError, false);
      const saveMeta = JSON.parse(saveRes.result.content[1].text);
      assert.ok(saveMeta.savedPath && fs.existsSync(saveMeta.savedPath));
      const saveOutside = await rpc1.request('tools/call', {
        name: 'computer',
        arguments: { tabId: 101, action: 'screenshot', save_to_disk: true, outputPath: path.join(tmpDir, 'bad.png') },
      });
      assert.equal(saveOutside.result.isError, true);
      assert.match(saveOutside.result.content[0].text, /project directory/);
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
    assert.equal(JSON.parse(uploadRes.result.content[0].text).mode, 'cdp-file-input');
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
      unref: false,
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

test('isNamedPipePath and getDefaultIpcSocketPath support Windows Named Pipes', () => {
  assert.equal(isNamedPipePath('\\\\.\\pipe\\antigravity-in-chrome-alice'), true);
  assert.equal(isNamedPipePath('\\\\.\\PIPE\\antigravity-in-chrome-alice'), true);
  assert.equal(isNamedPipePath('\\\\.\\Pipe\\antigravity-in-chrome-alice'), true);
  assert.equal(isNamedPipePath('\\\\.\\pipe\\'), false);
  assert.equal(isNamedPipePath('/tmp/agy-chrome.sock'), false);
  assert.equal(isNamedPipePath(null), false);

  const winPipe = getDefaultIpcSocketPath('C:\\Users\\alice\\.agy', {
    platform: 'win32',
    env: { USERNAME: 'alice smith@corp' },
  });
  assert.equal(winPipe, '\\\\.\\pipe\\antigravity-in-chrome-alice_smith_corp');
});

test('BridgeHub duplicate browserId reconnect preserves active browser even with synchronous close', async () => {
  const { EventEmitter } = await import('node:events');
  const { BridgeHub } = await import('../src/bridge/hub.mjs');
  const hub = new BridgeHub({ ipcSocketPath: null, listenTcp: false, unref: false });

  function makeFakeConn() {
    const conn = new EventEmitter();
    conn.readyState = 1;
    conn.sent = [];
    conn.closedWith = null;
    conn.send = (msg) => conn.sent.push(msg);
    conn.close = (code, reason) => {
      conn.readyState = 3;
      conn.closedWith = { code, reason };
      conn.emit('close');
    };
    return conn;
  }

  const cA = makeFakeConn();
  const cB = makeFakeConn();
  hub._attachExtensionConnection(cA, {});
  cA.emit('message', JSON.stringify({ type: 'hello', meta: { browserId: 'chrome-1', browserName: 'Chrome' } }));
  hub._attachExtensionConnection(cB, {});
  cB.emit('message', JSON.stringify({ type: 'hello', meta: { browserId: 'brave-1', browserName: 'Brave' } }));

  const cA2 = makeFakeConn();
  hub._attachExtensionConnection(cA2, {});
  cA2.emit('message', JSON.stringify({ type: 'hello', meta: { browserId: 'chrome-1', browserName: 'Chrome Updated' } }));

  assert.deepEqual(cA.closedWith, { code: 1000, reason: 'Replaced by newer extension connection' });
  const browsers = hub.listBrowsers();
  assert.equal(browsers.length, 2);
  const chrome = browsers.find((b) => b.browserId === 'chrome-1');
  const brave = browsers.find((b) => b.browserId === 'brave-1');
  assert.equal(chrome?.active, true);
  assert.equal(chrome?.browserName, 'Chrome Updated');
  assert.equal(brave?.active, false);
});

test('M3 MCP tools: update_plan, set_tab_focus, debug_timings, shortcuts_execute, scroll_to, repeat, upload_image validation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-m3-tools-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  let bridge;
  const createConnection = createInProcessConnector(() => bridge?._ownedHub?._ipcServer);
  bridge = new BridgeClient({
    stateFilePath,
    ipcSocketPath: null,
    listenTcp: false,
    createConnection,
    waitForExtensionMs: 200,
    unref: true,
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const mcp = new McpServer({ bridgeClient: bridge, input, output }).start();
  const rpc = createRpcClient(input, output);

  const extToHost = new PassThrough();
  const hostToExt = new PassThrough();
  const calls = [];
  let nativeBridge;

  try {
    await rpc.request('initialize', { protocolVersion: '2025-03-26' });

    const extChannel = attachNativeStream(hostToExt, extToHost, {
      onMessage(msg) {
        if (msg.type !== 'command') return;
        calls.push(msg);
        if (msg.method === 'set_tab_focus') {
          extChannel.send({ id: msg.id, result: { tabId: msg.params.tabId, active: true, windowFocused: Boolean(msg.params.focus_window) } });
        } else if (msg.method === 'debug_timings') {
          extChannel.send({ id: msg.id, result: { timings: [{ method: 'read_page', durationMs: 12 }], runtime: { connectionStatus: 'connected' } } });
        } else if (msg.method === 'shortcuts_execute') {
          extChannel.send({ id: msg.id, result: { found: true, name: msg.params.name, prompt: 'Run smoke checks' } });
        } else if (msg.method === 'computer' && msg.params.action === 'scroll_to') {
          extChannel.send({ id: msg.id, result: { scrolled: true, ref: msg.params.ref, x: 10, y: 20 } });
        } else if (msg.method === 'computer' && msg.params.action === 'key') {
          extChannel.send({ id: msg.id, result: { pressed: msg.params.text, repeat: msg.params.repeat } });
        }
      },
    });

    nativeBridge = await startNativeMessagingBridge({
      readable: extToHost,
      writable: hostToExt,
      clientOptions: { stateFilePath, ipcSocketPath: null, listenTcp: false, createConnection, unref: true },
    });
    extChannel.send({ type: 'hello', meta: { browserId: 'br_tools', browserName: 'Chrome' } });

    // update_plan runs purely in MCP server (no extension RPC)
    const planRes = await rpc.request('tools/call', {
      name: 'update_plan',
      arguments: {
        title: 'Verify M3',
        steps: ['Step one', { id: 's2', title: 'Step two', status: 'in_progress' }],
        currentStep: 's2',
      },
    });
    assert.equal(planRes.result.isError, false);
    const plan = JSON.parse(planRes.result.content[0].text);
    assert.equal(plan.title, 'Verify M3');
    assert.equal(plan.steps.length, 2);
    assert.equal(calls.length, 0);

    // upload_image requires exactly one of filePath, paths, imageId
    const noneRes = await rpc.request('tools/call', { name: 'upload_image', arguments: { tabId: 1 } });
    assert.equal(noneRes.result.isError, true);
    assert.match(noneRes.result.content[0].text, /exactly one/);
    const bothRes = await rpc.request('tools/call', {
      name: 'upload_image',
      arguments: { tabId: 1, filePath: 'a.png', paths: ['b.png'] },
    });
    assert.equal(bothRes.result.isError, true);
    assert.match(bothRes.result.content[0].text, /exactly one/);

    // Extension-forwarded M3 tools
    const focusRes = await rpc.request('tools/call', {
      name: 'set_tab_focus',
      arguments: { tabId: 7, focus_window: true },
    });
    assert.equal(focusRes.result.isError, false);
    assert.deepEqual(JSON.parse(focusRes.result.content[0].text), { tabId: 7, active: true, windowFocused: true });

    const timingsRes = await rpc.request('tools/call', {
      name: 'debug_timings',
      arguments: { tabId: 7, limit: 5 },
    });
    assert.equal(timingsRes.result.isError, false);
    assert.equal(JSON.parse(timingsRes.result.content[0].text).timings[0].method, 'read_page');

    const scRes = await rpc.request('tools/call', {
      name: 'shortcuts_execute',
      arguments: { name: 'smoke', tabId: 7 },
    });
    assert.equal(scRes.result.isError, false);
    assert.equal(JSON.parse(scRes.result.content[0].text).prompt, 'Run smoke checks');

    const scrollRes = await rpc.request('tools/call', {
      name: 'computer',
      arguments: { tabId: 7, action: 'scroll_to', ref: 'ref_4' },
    });
    assert.equal(scrollRes.result.isError, false);
    assert.equal(JSON.parse(scrollRes.result.content[0].text).scrolled, true);

    const repeatRes = await rpc.request('tools/call', {
      name: 'computer',
      arguments: { tabId: 7, action: 'key', text: 'ArrowDown', repeat: 5 },
    });
    assert.equal(repeatRes.result.isError, false);
    assert.equal(JSON.parse(repeatRes.result.content[0].text).repeat, 5);
  } finally {
    await nativeBridge?.shutdown();
    await mcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-browser BridgeHub supports listBrowsers, switchBrowser via switch_browser tool, and disconnect failover', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-multibrowser-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  let bridge1;
  const createConnection = createInProcessConnector(() => bridge1?._ownedHub?._ipcServer);
  const clientOpts = {
    stateFilePath,
    ipcSocketPath: null,
    listenTcp: false,
    createConnection,
    waitForExtensionMs: 300,
    unref: true,
  };

  bridge1 = new BridgeClient(clientOpts);
  const bridge2 = new BridgeClient(clientOpts);
  const input = new PassThrough();
  const output = new PassThrough();
  const mcp = new McpServer({ bridgeClient: bridge1, input, output }).start();
  const rpc = createRpcClient(input, output);

  const ext1In = new PassThrough();
  const ext1Out = new PassThrough();
  const ext2In = new PassThrough();
  const ext2Out = new PassThrough();
  let nb1;
  let nb2;

  try {
    await rpc.request('initialize', { protocolVersion: '2025-03-26' });

    const ch1 = attachNativeStream(ext1Out, ext1In, {
      onMessage(msg) {
        if (msg.type === 'command' && msg.method === 'tabs_context') {
          ch1.send({ id: msg.id, result: { browser: 'chrome-main' } });
        }
      },
    });
    const ch2 = attachNativeStream(ext2Out, ext2In, {
      onMessage(msg) {
        if (msg.type === 'command' && msg.method === 'tabs_context') {
          ch2.send({ id: msg.id, result: { browser: 'brave-work' } });
        }
      },
    });

    nb1 = await startNativeMessagingBridge({ readable: ext1In, writable: ext1Out, clientOptions: clientOpts });
    nb2 = await startNativeMessagingBridge({ readable: ext2In, writable: ext2Out, clientOptions: clientOpts });
    ch1.send({ type: 'hello', meta: { browserId: 'br_chrome', browserName: 'Chrome', extensionVersion: '0.2.0' } });
    ch2.send({ type: 'hello', meta: { browserId: 'br_brave', browserName: 'Brave', extensionVersion: '0.2.0' } });

    // Wait briefly for both hello messages to register
    await new Promise((r) => setTimeout(r, 30));

    // List via switch_browser tool (owned hub) and via remote BridgeClient (/browsers HTTP endpoint)
    const listTool = await rpc.request('tools/call', { name: 'switch_browser', arguments: { list_only: true } });
    assert.equal(listTool.result.isError, false);
    const browsers = JSON.parse(listTool.result.content[0].text).browsers;
    assert.equal(browsers.length, 2);
    assert.ok(browsers.some((b) => b.browserId === 'br_chrome' && b.browserName === 'Chrome'));
    assert.ok(browsers.some((b) => b.browserId === 'br_brave' && b.browserName === 'Brave'));

    const remoteList = await bridge2.listBrowsers();
    assert.equal(remoteList.length, 2);

    // Switch to Brave via switch_browser tool
    const swRes = await rpc.request('tools/call', { name: 'switch_browser', arguments: { browserId: 'br_brave' } });
    assert.equal(swRes.result.isError, false);
    assert.deepEqual(JSON.parse(swRes.result.content[0].text), { switched: true, browserId: 'br_brave', browserName: 'Brave' });

    const callBrave = await rpc.request('tools/call', { name: 'tabs_context', arguments: {} });
    assert.equal(JSON.parse(callBrave.result.content[0].text).browser, 'brave-work');

    // Switch back to Chrome via remote BridgeClient (/switch HTTP endpoint)
    const remoteSw = await bridge2.switchBrowser('br_chrome');
    assert.equal(remoteSw.switched, true);
    const callChrome = await rpc.request('tools/call', { name: 'tabs_context', arguments: {} });
    assert.equal(JSON.parse(callChrome.result.content[0].text).browser, 'chrome-main');

    // Unknown browserId returns clear error
    const badSw = await rpc.request('tools/call', { name: 'switch_browser', arguments: { browserId: 'br_missing' } });
    assert.equal(badSw.result.isError, true);
    assert.match(badSw.result.content[0].text, /not found/i);

    // Disconnecting active browser fails over cleanly to remaining browser
    await nb1.shutdown();
    nb1 = null;
    await new Promise((r) => setTimeout(r, 30));
    const afterFailover = await rpc.request('tools/call', { name: 'tabs_context', arguments: {} });
    assert.equal(JSON.parse(afterFailover.result.content[0].text).browser, 'brave-work');
  } finally {
    await nb1?.shutdown();
    await nb2?.shutdown();
    await bridge2.close();
    await mcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('All 34 TOOL_DEFINITIONS expose valid MCP ToolAnnotations and constants/permissions stay in sync', async () => {
  const { TOOL_DEFINITIONS } = await import('../src/mcp/tools.mjs');
  const { isReadOnlyToolCall, isRestrictedUrl } = await import('../src/shared/constants.mjs');
  const { isReadOnlyAction, isRestrictedTargetUrl } = await import('../extension/background/permissions.js');

  assert.equal(TOOL_DEFINITIONS.length, 34);
  for (const tool of TOOL_DEFINITIONS) {
    assert.ok(tool.annotations, `Missing MCP annotations on tool "${tool.name}"`);
    assert.equal(typeof tool.annotations.title, 'string', `Missing title annotation on "${tool.name}"`);
    assert.ok(tool.annotations.title.length > 0, `Empty title annotation on "${tool.name}"`);
    for (const flag of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations[flag], 'boolean', `Missing boolean ${flag} on "${tool.name}"`);
    }
    if (tool.annotations.readOnlyHint) {
      assert.equal(tool.annotations.destructiveHint, false, `Read-only tool "${tool.name}" cannot be destructive`);
    }
  }

  // Parity between MCP constants and extension permissions for shared extension-dispatched tools
  const sharedReadOnlyCases = [
    ['tabs_context', {}],
    ['read_page', {}],
    ['find', {}],
    ['get_page_text', {}],
    ['wait_for', {}],
    ['read_console_messages', {}],
    ['read_network_requests', {}],
    ['read_network_detail', { includeBody: false }],
    ['read_network_detail', { includeBody: true }],
    ['computer', { action: 'screenshot' }],
    ['computer', { action: 'zoom' }],
    ['computer', { action: 'wait' }],
    ['computer', { action: 'left_click' }],
    ['downloads', { action: 'list' }],
    ['downloads', { action: 'get' }],
    ['downloads', { action: 'wait' }],
    ['downloads', { action: 'cancel' }],
    ['downloads', { action: 'copy_to_workspace' }],
    ['gif_creator', { action: 'status' }],
    ['gif_creator', { action: 'export' }],
    ['audit_replay', { action: 'status' }],
    ['audit_replay', { action: 'export' }],
    ['demo_recorder', { action: 'list' }],
    ['demo_recorder', { action: 'start' }],
    ['javascript_tool', {}],
    ['upload_image', {}],
    ['emulate', {}],
    ['save_as_pdf', {}],
  ];
  for (const [toolName, args] of sharedReadOnlyCases) {
    assert.equal(
      isReadOnlyToolCall(toolName, args),
      isReadOnlyAction(toolName, args),
      `Read-only parity mismatch for ${toolName}(${JSON.stringify(args)})`,
    );
  }

  const restrictedCases = [
    'https://example.com',
    'about:blank',
    'about:settings',
    'chrome://settings',
    'chrome-extension://abc/index.html',
    'edge://flags',
    'brave://settings',
    'javascript:alert(1)',
    'view-source:https://example.com',
    'https://chromewebstore.google.com/detail/foo',
    'https://chrome.google.com/webstore/category/extensions',
    'back',
  ];
  for (const u of restrictedCases) {
    assert.equal(isRestrictedUrl(u), isRestrictedTargetUrl(u), `Restricted URL parity mismatch for ${u}`);
  }
});

