#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_EXTENSION_ID, NATIVE_HOST_NAME } from '../src/shared/constants.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export function getBrowserNativeHostDirs(platform = process.platform, homeDir = os.homedir()) {
  if (platform === 'darwin') {
    return [
      path.join(homeDir, 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/Chromium/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/Arc/User Data/NativeMessagingHosts'),
    ];
  }
  if (platform === 'linux') {
    return [
      path.join(homeDir, '.config/google-chrome/NativeMessagingHosts'),
      path.join(homeDir, '.config/chromium/NativeMessagingHosts'),
      path.join(homeDir, '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
    ];
  }
  return [path.join(homeDir, '.antigravity-in-chrome/NativeMessagingHosts')];
}

export function installNativeHost({
  extensionIds = [DEFAULT_EXTENSION_ID],
  targetDirs,
  wrapperDir = path.join(os.homedir(), '.antigravity-in-chrome', 'bin'),
  nodePath = process.execPath,
  uninstall = false,
} = {}) {
  const dirs = targetDirs || getBrowserNativeHostDirs();
  const wrapperPath = path.join(wrapperDir, 'antigravity-chrome-host.sh');
  const hostEntryPath = path.join(REPO_ROOT, 'src', 'bridge', 'native-host.mjs');

  if (uninstall) {
    const removed = [];
    for (const dir of dirs) {
      const manifestFile = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      if (fs.existsSync(manifestFile)) {
        fs.unlinkSync(manifestFile);
        removed.push(manifestFile);
      }
    }
    fs.rmSync(wrapperPath, { force: true });
    return { uninstalled: true, removed };
  }

  fs.mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
  const wrapperScript = `#!/bin/sh\nexec "${nodePath}" "${hostEntryPath}" "$@"\n`;
  fs.writeFileSync(wrapperPath, wrapperScript, { mode: 0o755 });

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'Antigravity in Chrome Native Messaging Host',
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id.trim()}/`),
  };

  const written = [];
  for (const dir of dirs) {
    // Only write to browser profiles whose parent directory exists (unless custom targetDirs passed)
    if (!targetDirs && !fs.existsSync(path.dirname(dir))) continue;
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    written.push(manifestPath);
  }

  return { installed: true, wrapperPath, extensionIds, written };
}

function parseCliArgs(argv) {
  let uninstall = false;
  let targetDir = null;
  const extensionIds = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--uninstall') uninstall = true;
    else if (arg === '--extension-id' && argv[i + 1]) extensionIds.push(argv[++i]);
    else if (arg === '--target-dir' && argv[i + 1]) targetDir = argv[++i];
  }

  return {
    uninstall,
    extensionIds: extensionIds.length > 0 ? extensionIds : [DEFAULT_EXTENSION_ID],
    targetDirs: targetDir ? [path.resolve(targetDir)] : undefined,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const res = installNativeHost(opts);
  console.log(JSON.stringify(res, null, 2));
}
