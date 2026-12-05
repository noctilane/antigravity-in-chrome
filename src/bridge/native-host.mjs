#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { attachNativeStream } from '../shared/native-framing.mjs';
import { connectWebSocket } from '../shared/ws.mjs';

export const MAX_HOST_TO_CHROME_BYTES = 1024 * 1024;
import { BridgeClient } from './client.mjs';

export async function startNativeMessagingBridge({
  readable = process.stdin,
  writable = process.stdout,
  clientOptions = {},
  onShutdown,
  hubCheckIntervalMs = 3000,
} = {}) {
  const bridgeClient = new BridgeClient({ ...clientOptions, unref: false });
  let ws;
  let state;
  let mode;
  try {
    ({ mode, state } = await bridgeClient.ensureHub());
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
  let hubWatchTimer = null;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (hubWatchTimer) {
      clearInterval(hubWatchTimer);
      hubWatchTimer = null;
    }
    try {
      ws.close(1000, 'Native host closed');
    } catch {
      // ignore
    }
    await bridgeClient.close();
    onShutdown?.();
  };

  // If this native host owns an in-process hub and another live hub (e.g. a newly
  // started MCP server) takes over bridge.json, shut down so Chrome auto-reconnects
  // straight to the active hub without needing a manual Reconnect click.
  if (mode === 'in-process' && hubCheckIntervalMs > 0) {
    let checking = false;
    hubWatchTimer = setInterval(async () => {
      if (closed || checking) return;
      checking = true;
      try {
        const existing = bridgeClient.readExistingState();
        if (existing && existing.pid !== process.pid && (await bridgeClient._probeExistingHub(existing))) {
          void shutdown();
        }
      } catch {
        // ignore transient read errors
      } finally {
        checking = false;
      }
    }, hubCheckIntervalMs);
    hubWatchTimer.unref?.();
  }

  const nativeChannel = attachNativeStream(readable, writable, {
    maxSendBytes: MAX_HOST_TO_CHROME_BYTES,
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
    let parsed;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString('utf8'));
    } catch {
      return; // ignore malformed messages
    }
    try {
      nativeChannel.send(parsed);
    } catch (err) {
      // Chrome kills the port on a >1 MB host->extension message; fail just this request.
      if (parsed?.id !== undefined && ws.readyState === 1) {
        ws.send({ id: parsed.id, error: { message: err.message } });
      }
    }
  });

  ws.on('close', () => {
    void shutdown();
  });

  return { shutdown, state };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  // Exit when the hub link drops: an idle process would keep Chrome's port open, leaving the
  // extension "Connected · Native" to nothing. Exiting fires onDisconnect, so it reconnects.
  startNativeMessagingBridge({ onShutdown: () => process.exit(0) }).catch((err) => {
    process.stderr.write(`[antigravity-in-chrome-host] ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
