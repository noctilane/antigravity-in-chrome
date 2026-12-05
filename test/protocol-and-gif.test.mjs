import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isReadOnlyToolCall, isRestrictedUrl } from '../src/shared/constants.mjs';
import { decodePngToRgba, encodeGif89a } from '../src/shared/gif-encoder.mjs';
import { attachNativeStream, encodeNativeMessage, NativeMessageDecoder } from '../src/shared/native-framing.mjs';
import { connectWebSocket, encodeWsFrame, upgradeToWebSocket } from '../src/shared/ws.mjs';
import { createInProcessConnector } from './helpers/inproc-net.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('URL restriction and read-only tool classification match real browser security rules', () => {
  assert.equal(isRestrictedUrl('chrome://extensions'), true);
  assert.equal(isRestrictedUrl('chrome-extension://abcdefghijklmnop/sidepanel.html'), true);
  assert.equal(isRestrictedUrl('https://chromewebstore.google.com/detail/foo'), true);
  assert.equal(isRestrictedUrl('about:blank'), false);
  assert.equal(isRestrictedUrl('https://github.com/google'), false);

  assert.equal(isReadOnlyToolCall('read_page', {}), true);
  assert.equal(isReadOnlyToolCall('computer', { action: 'screenshot' }), true);
  assert.equal(isReadOnlyToolCall('computer', { action: 'left_click' }), false);
  assert.equal(isReadOnlyToolCall('gif_creator', { action: 'start_recording' }), true);
  assert.equal(isReadOnlyToolCall('gif_creator', { action: 'export' }), false);
});

test('WebSocket upgrade enforces origin, handles >64KB payloads, fragmentation, and ping/pong', async () => {
  const serverConns = [];
  const httpServer = http.createServer();
  httpServer.on('upgrade', (req, socket, head) => {
    const conn = upgradeToWebSocket(req, socket, head, {
      verifyOrigin: (origin) => origin.startsWith('chrome-extension://'),
    });
    if (conn) {
      conn.on('message', (msg) => conn.send({ echoLen: msg.length, prefix: msg.slice(0, 12) }));
      serverConns.push(conn);
    }
  });

  const createConnection = createInProcessConnector(httpServer);

  try {
    // Unauthorized origin is rejected with HTTP 403
    await assert.rejects(
      connectWebSocket('ws://localhost/ws', { createConnection, headers: { Origin: 'https://evil.example' } }),
      /403/,
    );

    const client = await connectWebSocket('ws://localhost/ws', {
      createConnection,
      headers: { Origin: 'chrome-extension://ckbboikabkmdigmlfbejkkcefbahifjc' },
    });

    // Ping/pong roundtrip
    const pongPromise = new Promise((resolve) => client.once('pong', resolve));
    client.ping('keepalive');
    const pongPayload = await pongPromise;
    assert.equal(pongPayload.toString('utf8'), 'keepalive');

    // >64KB payload exercises 64-bit extended payload length framing (127)
    const largeText = 'screenshot_data_' + 'A'.repeat(70_000);
    const replyPromise = new Promise((resolve) => client.once('message', (raw) => resolve(JSON.parse(raw))));
    client.send(largeText);
    const reply = await replyPromise;
    assert.equal(reply.echoLen, largeText.length);
    assert.equal(reply.prefix, 'screenshot_d');

    // Multi-frame fragmented message with interleaved PING frame
    const fragReplyPromise = new Promise((resolve) => client.once('message', (raw) => resolve(JSON.parse(raw))));
    client.socket.write(encodeWsFrame(0x1, 'hello-', { mask: true, fin: false }));
    client.socket.write(encodeWsFrame(0x9, 'mid', { mask: true, fin: true }));
    client.socket.write(encodeWsFrame(0x0, 'world!', { mask: true, fin: true }));
    const fragReply = await fragReplyPromise;
    assert.equal(fragReply.echoLen, 12);
    assert.equal(fragReply.prefix, 'hello-world!');

    const closed = new Promise((resolve) => client.once('close', resolve));
    client.close(1000, 'done');
    await closed;
  } finally {
    for (const c of serverConns) c.close();
  }
});

test('Native Messaging framing handles split chunks and batched messages over streams', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];

  const channel = attachNativeStream(input, output, {
    onMessage: (msg) => received.push(msg),
  });

  const m1 = encodeNativeMessage({ id: 1, method: 'tabs_context' });
  const m2 = encodeNativeMessage({ id: 2, method: 'read_page', params: { tabId: 42 } });
  const combined = Buffer.concat([m1, m2]);

  // Feed split across arbitrary byte boundaries (including mid 4-byte header)
  input.write(combined.subarray(0, 2));
  input.write(combined.subarray(2, m1.length + 5));
  input.write(combined.subarray(m1.length + 5));

  assert.deepEqual(received, [
    { id: 1, method: 'tabs_context' },
    { id: 2, method: 'read_page', params: { tabId: 42 } },
  ]);

  const outDecoder = new NativeMessageDecoder();
  channel.send({ ok: true });
  const outbound = outDecoder.push(output.read());
  assert.deepEqual(outbound, [{ ok: true }]);
});

test('PNG decoder and GIF89a encoder produce valid multi-frame animated GIF', () => {
  const pngBuf = fs.readFileSync(path.join(__dirname, '..', 'extension', 'icons', 'icon48.png'));
  const frame1 = decodePngToRgba(pngBuf);
  assert.equal(frame1.width, 48);
  assert.equal(frame1.height, 48);
  assert.equal(frame1.rgba.length, 48 * 48 * 4);

  const frame2Rgba = new Uint8Array(frame1.rgba);
  frame2Rgba.fill(200, 0, 400);
  const gif = encodeGif89a(
    [
      { ...frame1, delayMs: 250 },
      { width: 48, height: 48, rgba: frame2Rgba, delayMs: 400 },
    ],
    { maxWidth: 32 },
  );

  assert.equal(gif.subarray(0, 6).toString('ascii'), 'GIF89a');
  assert.equal(gif.readUInt16LE(6), 32);
  assert.equal(gif.readUInt16LE(8), 32);
  assert.equal(gif[gif.length - 1], 0x3b);
});

test('WebSocket upgrade never drops frames sent together with (or right after) the handshake', async () => {
  const { default: http } = await import('node:http');
  const { upgradeToWebSocket, connectWebSocket, encodeWsFrame } = await import('../src/shared/ws.mjs');
  const server = http.createServer();
  const upgraded = new Set(); // upgraded sockets are not tracked by server.close()
  server.on('upgrade', (req, socket, head) => {
    upgraded.add(socket);
    const conn = upgradeToWebSocket(req, socket, head);
    // Two frames written immediately after 101: likely to land in the client's `head`
    // or in the socket buffer before the caller's await continuation runs.
    conn.send({ n: 1 });
    conn.send({ n: 2 });
    conn.on('message', (raw) => conn.send({ echo: JSON.parse(raw.toString('utf8')).n }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (let i = 0; i < 20; i++) {
      const client = await connectWebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
      const got = [];
      await new Promise((resolve) => {
        client.on('message', (raw) => {
          got.push(JSON.parse(raw.toString('utf8')));
          if (got.length === 2) client.send({ n: 3 });
          if (got.length === 3) resolve();
        });
      });
      assert.deepEqual(got, [{ n: 1 }, { n: 2 }, { echo: 3 }]);
      client.close();
    }
    // Server side: client frame pipelined in the upgrade request's head
    const net = await import('node:net');
    const crypto = await import('node:crypto');
    const sock = net.connect(server.address().port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const key = crypto.randomBytes(16).toString('base64');
    sock.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    sock.write(encodeWsFrame(0x1, JSON.stringify({ n: 7 }), { mask: true }));
    const data = await new Promise((resolve) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (buf.includes('"echo":7')) resolve(buf.toString('latin1'));
      });
    });
    assert.match(data, /"echo":7/);
    sock.destroy();
  } finally {
    for (const sock of upgraded) sock.destroy();
    await new Promise((r) => server.close(r));
  }
});

test('describeKey produces CDP key events that actually type and trigger defaults', async () => {
  const { describeKey } = await import('../extension/background/cdp-input.js');
  // Enter carries "\r" so forms submit; Space carries " "
  assert.equal(describeKey('Enter').text, '\r');
  assert.equal(describeKey('Return').key, 'Enter');
  assert.equal(describeKey('Space').text, ' ');
  // Printable keys insert text; shift uppercases letters
  assert.deepEqual(
    [describeKey('a').text, describeKey('shift+a').text, describeKey('shift+a').key],
    ['a', 'A', 'A'],
  );
  assert.equal(describeKey('7').code, 'Digit7');
  assert.equal(describeKey('a').code, 'KeyA');
  // Shortcuts carry no text; Cmd editing shortcuts carry macOS editing commands
  assert.equal(describeKey('ctrl+a').text, undefined);
  assert.deepEqual(describeKey('cmd+a').commands, ['selectAll']);
  assert.deepEqual(describeKey('cmd+shift+z').commands, ['redo']);
  assert.equal(describeKey('cmd+a').modifiers, 4);
  assert.equal(describeKey('Esc').key, 'Escape');
  assert.equal(describeKey('ctrl++').key, '+');
});

test('NativeMessageDecoder skips an oversize message and stays in sync', () => {
  const decoder = new NativeMessageDecoder({ maxBytes: 64 });
  const big = encodeNativeMessage({ pad: 'x'.repeat(200) }, 10_000);
  const ok = encodeNativeMessage({ id: 'after' });
  const stream = Buffer.concat([big, ok]);
  // Deliver in awkward pieces: header + part of the oversize body, then the rest
  let err;
  try {
    decoder.push(stream.subarray(0, 50));
  } catch (e) {
    err = e;
  }
  assert.match(err.message, /too large/);
  assert.deepEqual(decoder.push(stream.subarray(50)), [{ id: 'after' }]);
});

test('Native channel refuses to send messages above its send limit', () => {
  const out = new PassThrough();
  const channel = attachNativeStream(new PassThrough(), out, { maxSendBytes: 100 });
  assert.throws(() => channel.send({ data: 'y'.repeat(500) }), /exceeds maximum size/);
  channel.send({ ok: true });
});

test('Large messages are not re-concatenated on every chunk (linear buffering)', async () => {
  const { WsConnection } = await import('../src/shared/ws.mjs');
  const nm = encodeNativeMessage({ data: 'z'.repeat(200_000) });
  const dec = new NativeMessageDecoder();
  for (let o = 0; o < nm.length - 1; o += 1000) {
    assert.deepEqual(dec.push(nm.subarray(o, Math.min(o + 1000, nm.length - 1))), []);
    // the first chunk (holding the header) is kept; later chunks are only queued
    assert.ok(dec._buffer.length <= 1000, 'native decoder must not concatenate on every chunk');
  }
  assert.equal(dec.push(nm.subarray(nm.length - 1))[0].data.length, 200_000);

  const frame = encodeWsFrame(0x1, 'w'.repeat(200_000), { mask: true });
  const sock = new PassThrough();
  sock.setNoDelay = () => {};
  const conn = new WsConnection(sock, { isClient: false });
  let got = null;
  conn.on('message', (m) => (got = m.length));
  for (let o = 0; o < frame.length; o += 1000) {
    conn._onData(frame.subarray(o, o + 1000));
    if (got === null) assert.ok(conn._buffer.length <= 1000, 'ws must not concatenate on every chunk');
  }
  assert.equal(got, 200_000);
});

test('Tool results are compact and state the untrusted-content notice once', async () => {
  const { executeMcpTool } = await import('../src/mcp/tools.mjs');
  const notice = 'Log text and URLs below are written by the website.';
  const bridge = {
    callExtension: async (name) =>
      name === 'read_console_messages'
        ? { captureChannel: 'cdp', channelTamperProof: true, contentNotice: notice, count: 1, messages: [{ level: 'log', text: 'hi' }] }
        : { tabs: [{ tabId: 1, title: 'A' }] },
  };
  const ctx = await executeMcpTool(bridge, 'tabs_context', {});
  assert.equal(ctx[0].text, '{"tabs":[{"tabId":1,"title":"A"}]}');
  const logs = await executeMcpTool(bridge, 'read_console_messages', { tabId: 1 });
  const all = logs.map((c) => c.text).join('\n');
  assert.equal(all.split(notice).length - 1, 1);
  assert.match(logs[0].text, /^⚠ Untrusted website content/);
  assert.equal(logs[1].text, 'captureChannel: cdp, channelTamperProof: true, count: 1\n[log] hi');
});

test('Monitor results render one line per entry, including the page-reported section', async () => {
  const { executeMcpTool } = await import('../src/mcp/tools.mjs');
  const bridge = {
    callExtension: async () => ({
      captureChannel: 'cdp',
      channelTamperProof: true,
      contentNotice: 'notice',
      count: 2,
      requests: [
        { type: 'fetch', method: 'POST', url: 'https://a.test/x', status: 500, ok: false, durationMs: 250 },
        { type: 'script', method: 'GET', url: 'https://a.test/a.js', status: 0, ok: false, error: 'net::ERR_BLOCKED' },
      ],
      pageReportedBeforeMonitoring: {
        captureChannel: 'page-hook',
        channelTamperProof: false,
        contentNotice: 'forgeable',
        count: 1,
        requests: [{ type: 'xhr', method: 'GET', url: '/early', status: null }],
      },
    }),
  };
  const out = await executeMcpTool(bridge, 'read_network_requests', { tabId: 1 });
  assert.deepEqual(out[1].text.split('\n'), [
    'captureChannel: cdp, channelTamperProof: true, count: 2',
    '500 POST https://a.test/x 250ms fetch',
    'ERR(net::ERR_BLOCKED) GET https://a.test/a.js script',
    '',
    '--- pageReportedBeforeMonitoring: forgeable ---',
    'captureChannel: page-hook, channelTamperProof: false, count: 1',
    'pending GET /early xhr',
  ]);
});
