#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { attachNativeStream } from '../shared/native-framing.mjs';
import { connectWebSocket } from '../shared/ws.mjs';
import { BridgeClient } from './client.mjs';

export async function startNativeMessagingBridge({
  readable = process.stdin,
  writable = process.stdout,
  clientOptions = {},
} = {}) {
  const bridgeClient = new BridgeClient({ ...clientOptions, unref: false });
  let ws;
  let state;
  try {
    ({ state } = await bridgeClient.ensureHub());
    const wsUrl = state.port ? `ws://${state.host}:${state.port}/ws` : 'ws://localhost/ws';
    ws = await connectWebSocket(wsUrl, {
      createConnection: clientOptions.createConnection,
      socketPath: state.ipcSocketPath || undefined,
      headers: {
        'x-agy-bridge-token': state.token,
        'x-agy-role': 'native-host',
      },
    });
  } catch (err) {
    await bridgeClient.close();
    throw err;
  }

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    try {
      ws.close(1000, 'Native host closed');
    } catch {
      // ignore
    }
    await bridgeClient.close();
  };

  const nativeChannel = attachNativeStream(readable, writable, {
    onMessage: (msg) => {
      if (ws.readyState === 1) {
        ws.send(msg);
      }
    },
    onClose: () => {
      void shutdown();
    },
  });

  ws.on('message', (raw) => {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString('utf8'));
      nativeChannel.send(parsed);
    } catch {
      // ignore malformed messages
    }
  });

  ws.on('close', () => {
    void shutdown();
  });

  return { shutdown, state };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  startNativeMessagingBridge().catch((err) => {
    process.stderr.write(`[antigravity-in-chrome-host] ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
