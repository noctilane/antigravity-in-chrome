#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_EXTENSION_ID, NATIVE_HOST_NAME } from '../src/shared/constants.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_HOST_ENTRY_PATH = path.join(REPO_ROOT, 'src', 'bridge', 'native-host.mjs');

export function getBrowserNativeHostDirs(
  platform = process.platform,
  homeDir = os.homedir(),
  { localAppData } = {}
) {
  if (platform === 'darwin') {
    return [
      path.join(homeDir, 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/Chromium/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/Arc/User Data/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/Microsoft Edge/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/Vivaldi/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/com.operasoftware.Opera/NativeMessagingHosts'),
      path.join(homeDir, 'Library/Application Support/com.operasoftware.OperaGX/NativeMessagingHosts'),
    ];
  }
  if (platform === 'linux') {
    return [
      path.join(homeDir, '.config/google-chrome/NativeMessagingHosts'),
      path.join(homeDir, '.config/chromium/NativeMessagingHosts'),
      path.join(homeDir, '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
      path.join(homeDir, '.config/microsoft-edge/NativeMessagingHosts'),
      path.join(homeDir, '.config/vivaldi/NativeMessagingHosts'),
      path.join(homeDir, '.config/opera/NativeMessagingHosts'),
    ];
  }
  if (platform === 'win32') {
    const base =
      localAppData ||
      (homeDir === os.homedir() && platform === process.platform && process.env.LOCALAPPDATA) ||
      path.join(homeDir, 'AppData', 'Local');
    return [path.join(base, 'antigravity-in-chrome', 'NativeMessagingHosts')];
  }
  return [path.join(homeDir, '.antigravity-in-chrome/NativeMessagingHosts')];
}

export function getWindowsRegistryKeys(hostName = NATIVE_HOST_NAME) {
  return [
    `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`,
    `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${hostName}`,
    `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${hostName}`,
    `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${hostName}`,
    `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${hostName}`,
    `HKCU\\Software\\Opera Software\\Opera Stable\\NativeMessagingHosts\\${hostName}`,
  ];
}

export function buildWrapperScript({
  platform = process.platform,
  nodePath = process.execPath,
  hostEntryPath = DEFAULT_HOST_ENTRY_PATH,
} = {}) {
  if (platform === 'win32') {
    return {
      filename: 'antigravity-chrome-host.cmd',
      content: `@echo off\r\n"${nodePath}" "${hostEntryPath}" %*\r\n`,
    };
  }
  return {
    filename: 'antigravity-chrome-host.sh',
    content: `#!/bin/sh\nexec "${nodePath}" "${hostEntryPath}" "$@"\n`,
    mode: 0o755,
  };
}

export function uninstallHost({
  targetDirs,
  homeDir = os.homedir(),
  platform = process.platform,
  localAppData,
  wrapperDir = path.join(homeDir, '.antigravity-in-chrome', 'bin'),
  execFn = execFileSync,
} = {}) {
  const dirs = targetDirs || getBrowserNativeHostDirs(platform, homeDir, { localAppData });
  const { filename } = buildWrapperScript({ platform });
  const wrapperPath = path.join(wrapperDir, filename);

  const removed = [];
  for (const dir of dirs) {
    const manifestFile = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    if (fs.existsSync(manifestFile)) {
      fs.unlinkSync(manifestFile);
      removed.push(manifestFile);
    }
  }
  fs.rmSync(wrapperPath, { force: true });

  if (platform === 'win32') {
    const registryKeysRemoved = [];
    for (const key of getWindowsRegistryKeys(NATIVE_HOST_NAME)) {
      try {
        execFn('reg', ['delete', key, '/f'], { stdio: 'pipe' });
        registryKeysRemoved.push(key);
      } catch (err) {
        const text = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
        const isAccessDenied =
          err?.code === 'EACCES' || err?.code === 'EPERM' || /access is denied|permission denied/i.test(text);
        const isMissing =
          !isAccessDenied &&
          (err?.code === 'ENOENT' || err?.status === 1 || /unable to find|cannot find|not found/i.test(text));
        if (!isMissing) throw err;
        // Ignore missing registry keys during uninstall.
      }
    }
    return { uninstalled: true, platform, removed, registryKeysRemoved };
  }

  return { uninstalled: true, platform, removed };
}

export function installHost({
  extensionIds = [DEFAULT_EXTENSION_ID],
  targetDirs,
  homeDir = os.homedir(),
  platform = process.platform,
  localAppData,
  wrapperDir = path.join(homeDir, '.antigravity-in-chrome', 'bin'),
  nodePath = process.execPath,
  hostEntryPath = DEFAULT_HOST_ENTRY_PATH,
  execFn = execFileSync,
} = {}) {
  const dirs = targetDirs || getBrowserNativeHostDirs(platform, homeDir, { localAppData });
  const wrapper = buildWrapperScript({ platform, nodePath, hostEntryPath });
  const wrapperPath = path.join(wrapperDir, wrapper.filename);

  fs.mkdirSync(wrapperDir, {
    recursive: true,
    ...(platform === 'win32' ? {} : { mode: 0o700 }),
  });
  fs.writeFileSync(
    wrapperPath,
    wrapper.content,
    wrapper.mode !== undefined ? { mode: wrapper.mode } : undefined
  );

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'Antigravity in Chrome Native Messaging Host',
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id.trim()}/`),
  };

  const written = [];
  for (const dir of dirs) {
    // Only write to browser profiles whose parent directory exists (unless custom targetDirs passed or win32 local dir)
    if (platform !== 'win32' && !targetDirs && !fs.existsSync(path.dirname(dir))) continue;
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    written.push(manifestPath);
  }

  if (platform === 'win32') {
    const manifestPath = written[0];
    const registryKeys = [];
    if (manifestPath) {
      for (const key of getWindowsRegistryKeys(NATIVE_HOST_NAME)) {
        execFn('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'pipe' });
        registryKeys.push(key);
      }
    }
    return { installed: true, platform, wrapperPath, extensionIds, written, registryKeys };
  }

  return { installed: true, platform, wrapperPath, extensionIds, written };
}

export function installNativeHost(options = {}) {
  if (options.uninstall) {
    return uninstallHost(options);
  }
  return installHost(options);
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
