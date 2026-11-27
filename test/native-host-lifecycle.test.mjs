import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { BridgeHub } from '../src/bridge/hub.mjs';
import { startNativeMessagingBridge } from '../src/bridge/native-host.mjs';
import { createInProcessConnector } from './helpers/inproc-net.mjs';

test('Native host shuts down (so Chrome reconnects) when the hub it uses goes away', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nh-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  // An MCP server owns the hub; the native host attaches to it as a remote client.
  const hub = new BridgeHub({ stateFilePath, ipcSocketPath: null, listenTcp: false, pairingKey: '12'.repeat(32), unref: true });
  await hub.start();
  const createConnection = createInProcessConnector(() => hub._ipcServer);

  let shutdownCalls = 0;
  const shutDown = new Promise((resolve) => {
    void startNativeMessagingBridge({
      readable: new PassThrough(),
      writable: new PassThrough(),
      clientOptions: { stateFilePath, ipcSocketPath: null, listenTcp: false, createConnection },
      onShutdown: () => {
        shutdownCalls++;
        resolve();
      },
    });
  });
  await hub.waitForExtension(1000);
  assert.equal(hub.isExtensionConnected, true);

  await hub.close(); // owning MCP server exits
  await Promise.race([shutDown, new Promise((_, rej) => setTimeout(() => rej(new Error('host kept running')), 2000))]);
  assert.equal(shutdownCalls, 1);
});
