#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { getDefaultBridgePaths } from '../src/bridge/hub.mjs';
import { isValidPairingKey } from '../src/shared/bridge-auth.mjs';
import {
  DEFAULT_EXTENSION_ID,
  MANIFEST_PUBLIC_KEY,
  MCP_SERVER_INFO,
  NATIVE_HOST_NAME,
} from '../src/shared/constants.mjs';
import { getBrowserNativeHostDirs } from './install-host.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function probeHubHealth(state, { createConnection, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const endpoint = createConnection
      ? { createConnection }
      : state.ipcSocketPath
        ? { socketPath: state.ipcSocketPath }
        : { hostname: state.host || '127.0.0.1', port: state.port };

    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let req;
    try {
      req = http.request({
        ...endpoint,
        ...(createConnection ? {} : { agent: false }),
        path: '/health',
        method: 'GET',
        headers: {
          Host: state.host || 'localhost',
          Connection: 'close',
          'x-agy-bridge-token': state.token,
        },
      });
    } catch (err) {
      finish({ reachable: false, error: err.message });
      return;
    }

    timer = setTimeout(() => {
      req.destroy(new Error('Health probe timed out'));
      finish({ reachable: false, error: 'Health probe timed out' });
    }, timeoutMs);
    timer.unref?.();

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish({ reachable: res.statusCode === 200 && Boolean(data?.ok), statusCode: res.statusCode, data });
        } catch (err) {
          finish({ reachable: false, statusCode: res.statusCode, error: err.message });
        }
      });
    });

    req.on('error', (err) => {
      finish({ reachable: false, error: err.message });
    });

    req.end();
  });
}

function readJsonSafe(filePath) {
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function runDoctor({
  repoRoot = REPO_ROOT,
  homeDir = os.homedir(),
  platform = process.platform,
  nodeVersion = process.versions.node,
  localAppData,
  pluginsRoot = path.join(homeDir, '.gemini', 'config', 'plugins'),
  bridgePaths,
  hostDirs,
  createConnection,
  probeHealthFn = probeHubHealth,
} = {}) {
  const checks = [];

  // 1. Node.js runtime version
  const major = Number.parseInt(String(nodeVersion).split('.')[0], 10);
  if (Number.isFinite(major) && major >= 20) {
    checks.push({
      id: 'node',
      status: 'ok',
      message: `Node.js v${nodeVersion} satisfies >=20.0.0`,
    });
  } else {
    checks.push({
      id: 'node',
      status: 'fail',
      message: `Node.js v${nodeVersion} is unsupported (requires >=20.0.0)`,
      fix: 'Install Node.js 20 or later (https://nodejs.org/).',
    });
  }

  // 2. Repository manifest & version parity
  const pkg = readJsonSafe(path.join(repoRoot, 'package.json'));
  const plugin = readJsonSafe(path.join(repoRoot, 'plugin.json'));
  const extManifest = readJsonSafe(path.join(repoRoot, 'extension', 'manifest.json'));
  if (!pkg.ok || !plugin.ok || !extManifest.ok) {
    checks.push({
      id: 'manifests',
      status: 'fail',
      message: 'One or more repository manifest files are missing or invalid JSON.',
      details: {
        packageJson: pkg.ok ? 'ok' : pkg.error,
        pluginJson: plugin.ok ? 'ok' : plugin.error,
        extensionManifest: extManifest.ok ? 'ok' : extManifest.error,
      },
    });
  } else {
    const versions = {
      packageJson: pkg.data.version,
      pluginJson: plugin.data.version,
      extensionManifest: extManifest.data.version,
      mcpServer: MCP_SERVER_INFO.version,
    };
    const versionSet = new Set(Object.values(versions));
    const keyMatches = extManifest.data.key === MANIFEST_PUBLIC_KEY;
    if (versionSet.size === 1 && keyMatches) {
      checks.push({
        id: 'manifests',
        status: 'ok',
        message: `Manifests consistent (v${pkg.data.version}, extension ID ${DEFAULT_EXTENSION_ID})`,
        details: versions,
      });
    } else {
      checks.push({
        id: 'manifests',
        status: 'warn',
        message: !keyMatches
          ? 'extension/manifest.json public key differs from DEFAULT_EXTENSION_ID constant.'
          : 'Version mismatch across package.json, plugin.json, extension/manifest.json, and constants.mjs.',
        details: { versions, keyMatches },
      });
    }
  }

  // 3. Native Messaging Host manifests & wrapper script
  const targetHostDirs = hostDirs || getBrowserNativeHostDirs(platform, homeDir, { localAppData });
  const foundManifests = [];
  const brokenManifests = [];
  const expectedOrigin = `chrome-extension://${DEFAULT_EXTENSION_ID}/`;
  for (const dir of targetHostDirs) {
    const manifestPath = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    if (!fs.existsSync(manifestPath)) continue;
    const parsed = readJsonSafe(manifestPath);
    if (!parsed.ok) {
      brokenManifests.push({ manifestPath, reason: parsed.error });
      continue;
    }
    const wrapperPath = parsed.data?.path;
    const origins = Array.isArray(parsed.data?.allowed_origins) ? parsed.data.allowed_origins : [];
    const wrapperExists = typeof wrapperPath === 'string' && fs.existsSync(wrapperPath);
    let wrapperExecutable = wrapperExists;
    if (wrapperExists && platform !== 'win32') {
      try {
        fs.accessSync(wrapperPath, fs.constants.X_OK);
      } catch {
        wrapperExecutable = false;
      }
    }
    const hasExpectedOrigin = origins.includes(expectedOrigin);
    if (wrapperExists && wrapperExecutable && hasExpectedOrigin) {
      foundManifests.push({ manifestPath, wrapperPath });
    } else {
      brokenManifests.push({
        manifestPath,
        wrapperPath,
        wrapperExists,
        wrapperExecutable,
        hasExpectedOrigin,
      });
    }
  }

  if (foundManifests.length > 0 && brokenManifests.length === 0) {
    checks.push({
      id: 'native_host',
      status: 'ok',
      message: `Native Messaging Host registered in ${foundManifests.length} browser location(s).`,
      details: { manifests: foundManifests.map((m) => m.manifestPath) },
    });
  } else if (brokenManifests.length > 0) {
    checks.push({
      id: 'native_host',
      status: 'fail',
      message: `Found ${brokenManifests.length} invalid or incomplete Native Messaging manifest(s).`,
      details: { valid: foundManifests.length, broken: brokenManifests },
      fix: 'Run `npm run install:host` to regenerate the wrapper script and host manifests.',
    });
  } else {
    checks.push({
      id: 'native_host',
      status: 'warn',
      message: 'No Native Messaging Host manifests registered for supported browsers.',
      fix: 'Run `npm run install:host` so Chrome can launch the local bridge automatically.',
    });
  }

  // 4. Antigravity plugin link
  const pluginLinkPath = path.join(pluginsRoot, 'antigravity-in-chrome');
  if (!fs.existsSync(pluginLinkPath)) {
    checks.push({
      id: 'plugin',
      status: 'warn',
      message: `Antigravity plugin not linked at ${pluginLinkPath}`,
      fix: 'Run `npm run install:plugin` to register the plugin and skills with Antigravity.',
    });
  } else {
    let realTarget = null;
    let realRepo = null;
    try {
      realTarget = fs.realpathSync(pluginLinkPath);
      realRepo = fs.realpathSync(repoRoot);
    } catch {
      realTarget = null;
    }
    if (realTarget && realRepo && realTarget === realRepo) {
      checks.push({
        id: 'plugin',
        status: 'ok',
        message: `Antigravity plugin linked (${pluginLinkPath})`,
      });
    } else {
      checks.push({
        id: 'plugin',
        status: 'warn',
        message: `Antigravity plugin at ${pluginLinkPath} points elsewhere (${realTarget || 'broken link'}).`,
        fix: 'Run `npm run install:plugin` to point it to this checkout.',
      });
    }
  }

  // 5. Pairing key (never disclose key material)
  const resolvedBridgePaths =
    bridgePaths ||
    getDefaultBridgePaths(path.join(homeDir, '.antigravity-in-chrome'), {
      platform,
    });
  const pairingKeyPath = resolvedBridgePaths.pairingKeyPath;
  if (!fs.existsSync(pairingKeyPath)) {
    checks.push({
      id: 'pairing_key',
      status: 'info',
      message: 'WebSocket fallback pairing key not yet created (created automatically on first start or via `npm run pairing-key`).',
    });
  } else {
    const rawKey = fs.readFileSync(pairingKeyPath, 'utf8').trim();
    const valid = isValidPairingKey(rawKey);
    let permsOk = true;
    if (platform !== 'win32') {
      const mode = fs.statSync(pairingKeyPath).mode & 0o777;
      permsOk = (mode & 0o077) === 0;
    }
    if (valid && permsOk) {
      checks.push({
        id: 'pairing_key',
        status: 'ok',
        message: `WebSocket pairing key present and valid (${pairingKeyPath})`,
      });
    } else if (!valid) {
      checks.push({
        id: 'pairing_key',
        status: 'fail',
        message: `WebSocket pairing key at ${pairingKeyPath} is malformed (expected 64 hex chars).`,
        fix: 'Run `npm run pairing-key -- --rotate` to generate a fresh key.',
      });
    } else {
      checks.push({
        id: 'pairing_key',
        status: 'warn',
        message: `WebSocket pairing key at ${pairingKeyPath} has overly broad permissions (should be 0600).`,
        fix: `Run \`chmod 600 "${pairingKeyPath}"\`.`,
      });
    }
  }

  // 6. Live BridgeHub & Chrome extension connectivity
  const stateFilePath = resolvedBridgePaths.stateFilePath;
  if (!fs.existsSync(stateFilePath)) {
    checks.push({
      id: 'bridge',
      status: 'info',
      message: 'No active BridgeHub state file (normal when the MCP server is not currently running).',
    });
  } else {
    const parsedState = readJsonSafe(stateFilePath);
    if (!parsedState.ok || !parsedState.data?.token) {
      checks.push({
        id: 'bridge',
        status: 'warn',
        message: `Bridge state file at ${stateFilePath} is unreadable or corrupt.`,
        fix: 'Restart the MCP server or remove the stale bridge.json file.',
      });
    } else {
      const health = await probeHealthFn(parsedState.data, { createConnection });
      if (!health.reachable) {
        checks.push({
          id: 'bridge',
          status: 'info',
          message: `Stale bridge state file (pid ${parsedState.data.pid} is not responding; normal after shutdown).`,
        });
      } else if (health.data?.extensionConnected) {
        checks.push({
          id: 'bridge',
          status: 'ok',
          message: `BridgeHub running (pid ${health.data.pid}) and Chrome extension connected.`,
          details: {
            pid: health.data.pid,
            extensionConnected: true,
            extensionMeta: health.data.extensionMeta || null,
          },
        });
      } else {
        checks.push({
          id: 'bridge',
          status: 'warn',
          message: `BridgeHub running (pid ${health.data.pid}), but Chrome extension is not connected.`,
          details: { pid: health.data.pid, extensionConnected: false },
          fix: 'Open Chrome with the unpacked extension loaded and click Reconnect in the Antigravity Side Panel.',
        });
      }
    }
  }

  const summary = { ok: 0, warn: 0, fail: 0, info: 0 };
  for (const c of checks) {
    if (c.status in summary) summary[c.status] += 1;
  }

  return {
    ok: summary.fail === 0,
    platform,
    nodeVersion,
    extensionId: DEFAULT_EXTENSION_ID,
    summary,
    checks,
  };
}

export function formatDoctorReport(report) {
  const icons = { ok: '✓', warn: '!', fail: '✕', info: 'i' };
  const lines = [
    `Antigravity in Chrome Doctor (${report.platform}, Node v${report.nodeVersion})`,
    `Extension ID: ${report.extensionId}`,
    '',
  ];
  for (const c of report.checks) {
    const icon = icons[c.status] || '-';
    lines.push(`[${icon}] ${c.id}: ${c.message}`);
    if (c.fix) {
      lines.push(`    Fix: ${c.fix}`);
    }
  }
  lines.push(
    '',
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.summary.info} info`,
  );
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const asJson = process.argv.includes('--json');
  const report = await runDoctor();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  process.exit(report.ok ? 0 : 1);
}
