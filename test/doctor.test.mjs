import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { BridgeHub } from '../src/bridge/hub.mjs';
import { startNativeMessagingBridge } from '../src/bridge/native-host.mjs';
import { loadOrCreatePairingKey } from '../src/shared/bridge-auth.mjs';
import { attachNativeStream } from '../src/shared/native-framing.mjs';
import { formatDoctorReport, runDoctor } from '../scripts/doctor.mjs';
import { installHost } from '../scripts/install-host.mjs';
import { installAntigravityPlugin } from '../scripts/install-plugin.mjs';
import { createInProcessConnector } from './helpers/inproc-net.mjs';

test('runDoctor reports healthy setup with live BridgeHub and connected extension without leaking secrets', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doc-ok-'));
  const hostDir = path.join(tmpHome, 'NativeMessagingHosts');
  const pluginsRoot = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const bridgeDir = path.join(tmpHome, '.antigravity-in-chrome');
  const stateFilePath = path.join(bridgeDir, 'bridge.json');
  const pairingKeyPath = path.join(bridgeDir, 'pairing.key');

  let hub;
  let nativeBridge;
  try {
    installHost({
      platform: process.platform,
      homeDir: tmpHome,
      targetDirs: [hostDir],
      wrapperDir: path.join(bridgeDir, 'bin'),
      execFn: () => {},
    });
    installAntigravityPlugin({ pluginsRoot });
    const pairingKey = loadOrCreatePairingKey(pairingKeyPath);

    hub = new BridgeHub({
      stateFilePath,
      ipcSocketPath: null,
      listenTcp: false,
      pairingKeyPath,
    });
    await hub.start();
    const createConnection = createInProcessConnector(() => hub._ipcServer);

    const extToHost = new PassThrough();
    const hostToExt = new PassThrough();
    const extChannel = attachNativeStream(hostToExt, extToHost, { onMessage() {} });
    nativeBridge = await startNativeMessagingBridge({
      readable: extToHost,
      writable: hostToExt,
      clientOptions: {
        stateFilePath,
        ipcSocketPath: null,
        listenTcp: false,
        pairingKeyPath,
        createConnection,
      },
    });
    extChannel.send({ type: 'hello', meta: { browserId: 'br_doc', browserName: 'Chrome' } });
    await new Promise((r) => setTimeout(r, 40));

    const report = await runDoctor({
      homeDir: tmpHome,
      platform: process.platform,
      nodeVersion: '22.10.0',
      hostDirs: [hostDir],
      pluginsRoot,
      bridgePaths: { stateFilePath, pairingKeyPath, ipcSocketPath: null },
      createConnection,
    });

    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.warn, 0);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.node.status, 'ok');
    assert.equal(byId.manifests.status, 'ok');
    assert.equal(byId.native_host.status, 'ok');
    assert.equal(byId.plugin.status, 'ok');
    assert.equal(byId.pairing_key.status, 'ok');
    assert.equal(byId.bridge.status, 'ok');
    assert.equal(byId.bridge.details.extensionConnected, true);

    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Antigravity in Chrome Doctor/);
    assert.match(formatted, /\[✓\] bridge:/);
    // Pairing key secret must never appear in doctor output
    assert.equal(formatted.includes(pairingKey), false);
    assert.equal(JSON.stringify(report).includes(pairingKey), false);
  } finally {
    await nativeBridge?.shutdown();
    await hub?.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('runDoctor diagnoses missing setup, malformed pairing key, unsupported Node, and broken native host manifest', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doc-bad-'));
  const hostDir = path.join(tmpHome, 'NativeMessagingHosts');
  const pluginsRoot = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const bridgeDir = path.join(tmpHome, '.antigravity-in-chrome');
  const stateFilePath = path.join(bridgeDir, 'bridge.json');
  const pairingKeyPath = path.join(bridgeDir, 'pairing.key');

  try {
    fs.mkdirSync(hostDir, { recursive: true });
    fs.mkdirSync(bridgeDir, { recursive: true });
    // Malformed host manifest pointing to nonexistent wrapper
    fs.writeFileSync(
      path.join(hostDir, 'com.antigravity.chrome.json'),
      JSON.stringify({ name: 'com.antigravity.chrome', path: '/nonexistent/wrapper.sh', allowed_origins: [] }),
    );
    // Malformed pairing key
    fs.writeFileSync(pairingKeyPath, 'not-a-valid-hex-key\n', { mode: 0o600 });

    const report = await runDoctor({
      homeDir: tmpHome,
      platform: 'linux',
      nodeVersion: '18.19.0',
      hostDirs: [hostDir],
      pluginsRoot,
      bridgePaths: { stateFilePath, pairingKeyPath, ipcSocketPath: null },
    });

    assert.equal(report.ok, false);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.node.status, 'fail');
    assert.equal(byId.native_host.status, 'fail');
    assert.match(byId.native_host.fix, /install:host/);
    assert.equal(byId.plugin.status, 'warn');
    assert.match(byId.plugin.fix, /install:plugin/);
    assert.equal(byId.pairing_key.status, 'fail');
    assert.equal(byId.bridge.status, 'info');

    const text = formatDoctorReport(report);
    assert.match(text, /\[✕\] node:/);
    assert.match(text, /\[✕\] native_host:/);
    assert.match(text, /Fix:/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
