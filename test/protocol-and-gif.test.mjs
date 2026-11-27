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
