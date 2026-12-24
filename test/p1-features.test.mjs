import assert from 'node:assert/strict';
import test from 'node:test';

import { CdpMonitor, maskHeaders } from '../extension/background/cdp-monitor.js';

function createDebuggerMock({ onSendCdp } = {}) {
  const events = [];
  const sent = [];
  const cdpInput = {
    pinned: new Set(),
    pin(tabId) { this.pinned.add(tabId); },
    unpin(tabId) { this.pinned.delete(tabId); },
    async sendCdp(tabId, method, params = {}) {
      sent.push({ tabId, method, params });
      if (onSendCdp) return onSendCdp(tabId, method, params);
      return {};
    },
  };
  const chromeApi = {
    debugger: {
      onEvent: { addListener(fn) { events.push(fn); } },
      onDetach: { addListener() {} },
    },
    tabs: { onRemoved: { addListener() {} } },
  };
  return {
    chromeApi,
    cdpInput,
    sent,
    emit(tabId, method, params) {
      for (const fn of events) fn({ tabId }, method, params);
    },
  };
}

test('P1-5: CdpMonitor captures requestId, masks sensitive headers, and retrieves clipped response body', async () => {
  const dbg = createDebuggerMock({
    onSendCdp(_tabId, method, params) {
      if (method === 'Network.getResponseBody' && params.requestId === 'req-42') {
        return { body: `{"token":"ok","pad":"${'x'.repeat(500)}"}`, base64Encoded: false };
      }
      return {};
    },
  });
  const monitor = new CdpMonitor({ chromeApi: dbg.chromeApi, cdpInput: dbg.cdpInput });
  await monitor.ensure(10);

  const netEnable = dbg.sent.find((c) => c.method === 'Network.enable');
  assert.ok(netEnable.params.maxTotalBufferSize > 0);
  assert.ok(netEnable.params.maxResourceBufferSize > 0);

  dbg.emit(10, 'Network.requestWillBeSent', {
    requestId: 'req-42',
    type: 'XHR',
    wallTime: 1700000000,
    timestamp: 1.0,
    request: {
      method: 'POST',
      url: 'https://api.example.com/v1/items',
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=abc',
        'X-Api-Key': 'key-123',
        'Content-Type': 'application/json',
      },
      postData: '{"name":"widget"}',
    },
  });
  dbg.emit(10, 'Network.responseReceived', {
    requestId: 'req-42',
    response: {
      status: 201,
      statusText: 'Created',
      mimeType: 'application/json',
      headers: {
        'Set-Cookie': 'session=xyz; HttpOnly',
        'Content-Type': 'application/json',
      },
    },
  });
  dbg.emit(10, 'Network.loadingFinished', {
    requestId: 'req-42',
    timestamp: 1.125,
    encodedDataLength: 520,
  });

  const summary = monitor.readNetwork(10);
  assert.equal(summary.requests.length, 1);
  assert.equal(summary.requests[0].requestId, 'req-42');
  assert.equal(summary.requests[0].durationMs, 125);

  const detail = await monitor.readNetworkDetail(10, 'req-42', { maxBodyChars: 256 });
  assert.equal(detail.requestHeaders.Authorization, '[REDACTED]');
  assert.equal(detail.requestHeaders.Cookie, '[REDACTED]');
  assert.equal(detail.requestHeaders['X-Api-Key'], '[REDACTED]');
  assert.equal(detail.requestHeaders['Content-Type'], 'application/json');
  assert.equal(detail.responseHeaders['Set-Cookie'], '[REDACTED]');
  assert.equal(detail.postData, '{"name":"widget"}');
  assert.equal(detail.encodedDataLength, 520);
  assert.equal(detail.bodyTruncated, true);
  assert.equal(detail.body.length, 256);

  assert.equal(maskHeaders({ 'x-csrf-token': 't' })['x-csrf-token'], '[REDACTED]');
  await assert.rejects(() => monitor.readNetworkDetail(10, 'missing-id'), /not found/);
});
