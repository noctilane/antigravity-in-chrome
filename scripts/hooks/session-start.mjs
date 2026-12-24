#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

import { getDefaultBridgePaths } from '../../src/bridge/hub.mjs';

function readStdin(maxBytes = 256 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function probeHealth(state, timeoutMs = 250) {
  return new Promise((resolve) => {
    if (!state || (!state.ipcSocketPath && !state.port) || !state.token) {
      resolve(null);
      return;
    }
    const endpoint = state.ipcSocketPath
      ? { socketPath: state.ipcSocketPath }
      : { hostname: state.host || '127.0.0.1', port: state.port };

    const req = http.request({
      ...endpoint,
      agent: false,
      path: '/health',
      method: 'GET',
      headers: {
        Host: state.host || 'localhost',
        Connection: 'close',
        'x-agy-bridge-token': state.token,
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      resolve(null);
    }, timeoutMs);
    timer.unref?.();

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode !== 200) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
    });

    req.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });

    req.end();
  });
}

export async function runSessionStartHook({
  stateFilePath = process.env.AGY_CHROME_BRIDGE_STATE || getDefaultBridgePaths().stateFilePath,
  timeoutMs = 250,
} = {}) {
  let state;
  try {
    if (!fs.existsSync(stateFilePath)) return {};
    state = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
  } catch {
    return {};
  }

  const health = await probeHealth(state, timeoutMs);
  if (!health || health.ok !== true) {
    return {};
  }

  const browserCount =
    typeof health.browserCount === 'number'
      ? health.browserCount
      : health.extensionConnected
        ? 1
        : 0;

  const message =
    browserCount > 0
      ? `Antigravity in Chrome: live Chrome extension connected (${browserCount} browser${browserCount === 1 ? '' : 's'}). Call tabs_context first to work inside the managed Antigravity tab group.`
      : 'Antigravity in Chrome: local bridge is running but no Chrome extension is attached yet. Open Chrome or run `npm run doctor` if browser automation is needed.';

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

export async function main() {
  await readStdin();
  try {
    const out = await runSessionStartHook();
    process.stdout.write(JSON.stringify(out) + '\n');
  } catch (err) {
    console.error(String(err));
    process.stdout.write('{}\n');
  }
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return metaUrl === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
