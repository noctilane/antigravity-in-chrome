import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildWrapperScript,
  getBrowserNativeHostDirs,
  getWindowsRegistryKeys,
  installHost,
  installNativeHost,
  uninstallHost,
} from '../scripts/install-host.mjs';
import { getBrowserCandidates, launchChromeBrowser } from '../src/bridge/browser-launcher.mjs';
import { DEFAULT_EXTENSION_ID, NATIVE_HOST_NAME } from '../src/shared/constants.mjs';

function makeTempDir(prefix = 'agy-install-host-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSpawn({ exitCodeByCommand = {}, errorByCommand = {} } = {}) {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.unref = () => {};
    const key = args.length > 0 ? `${command} ${args.join(' ')}` : command;
    queueMicrotask(() => {
      if (errorByCommand[key]) {
        child.emit('error', errorByCommand[key]);
      } else if (command === 'open') {
        child.emit('exit', exitCodeByCommand[key] ?? 0);
      } else {
        child.emit('spawn');
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}

test('getBrowserNativeHostDirs includes Edge, Vivaldi, Opera, and Opera GX on darwin', () => {
  const home = '/Users/alice';
  const dirs = getBrowserNativeHostDirs('darwin', home);

  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/Chromium/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/Arc/User Data/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/Microsoft Edge/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/Vivaldi/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/com.operasoftware.Opera/NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(home, 'Library/Application Support/com.operasoftware.OperaGX/NativeMessagingHosts')));
});

test('getBrowserNativeHostDirs includes Edge, Vivaldi, and Opera on linux', () => {
  const home = '/home/alice';
  const dirs = getBrowserNativeHostDirs('linux', home);

  assert.deepEqual(dirs, [
    path.join(home, '.config/google-chrome/NativeMessagingHosts'),
    path.join(home, '.config/chromium/NativeMessagingHosts'),
    path.join(home, '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
    path.join(home, '.config/microsoft-edge/NativeMessagingHosts'),
    path.join(home, '.config/vivaldi/NativeMessagingHosts'),
    path.join(home, '.config/opera/NativeMessagingHosts'),
  ]);
});

test('getBrowserNativeHostDirs returns stable local dir on win32', () => {
  const home = '/fake/win/home';
  const defaultDirs = getBrowserNativeHostDirs('win32', home);
  assert.deepEqual(defaultDirs, [path.join(home, 'AppData', 'Local', 'antigravity-in-chrome', 'NativeMessagingHosts')]);

  const customDirs = getBrowserNativeHostDirs('win32', home, { localAppData: '/custom/local' });
  assert.deepEqual(customDirs, [path.join('/custom/local', 'antigravity-in-chrome', 'NativeMessagingHosts')]);
});

test('getWindowsRegistryKeys returns HKCU keys for Chrome, Chromium, Brave, Edge, Vivaldi, Opera', () => {
  const keys = getWindowsRegistryKeys();
  assert.deepEqual(keys, [
    `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Opera Software\\Opera Stable\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  ]);

  const customKeys = getWindowsRegistryKeys('com.example.host');
  assert.ok(customKeys.every((k) => k.endsWith('\\com.example.host')));
});

test('buildWrapperScript generates POSIX .sh and Windows .cmd wrappers', () => {
  const posix = buildWrapperScript({
    platform: 'linux',
    nodePath: '/usr/bin/node',
    hostEntryPath: '/repo/src/bridge/native-host.mjs',
  });
  assert.equal(posix.filename, 'antigravity-chrome-host.sh');
  assert.equal(posix.mode, 0o755);
  assert.equal(posix.content, '#!/bin/sh\nexec "/usr/bin/node" "/repo/src/bridge/native-host.mjs" "$@"\n');

  const darwin = buildWrapperScript({
    platform: 'darwin',
    nodePath: '/opt/homebrew/bin/node',
    hostEntryPath: '/repo/src/bridge/native-host.mjs',
  });
  assert.equal(darwin.filename, 'antigravity-chrome-host.sh');
  assert.equal(darwin.mode, 0o755);

  const win = buildWrapperScript({
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    hostEntryPath: 'C:\\repo\\src\\bridge\\native-host.mjs',
  });
  assert.equal(win.filename, 'antigravity-chrome-host.cmd');
  assert.equal(win.mode, undefined);
  assert.equal(
    win.content,
    '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\src\\bridge\\native-host.mjs" %*\r\n'
  );
});

test('installHost and uninstallHost work on POSIX temp dir', () => {
  const tmp = makeTempDir();
  try {
    const edgeParent = path.join(tmp, '.config', 'microsoft-edge');
    const operaParent = path.join(tmp, '.config', 'opera');
    fs.mkdirSync(edgeParent, { recursive: true });
    fs.mkdirSync(operaParent, { recursive: true });

    const res = installHost({
      platform: 'linux',
      homeDir: tmp,
      extensionIds: [DEFAULT_EXTENSION_ID, 'customext123'],
      nodePath: '/usr/local/bin/node',
      hostEntryPath: '/repo/src/bridge/native-host.mjs',
    });

    assert.equal(res.installed, true);
    assert.equal(res.platform, 'linux');
    assert.equal(res.wrapperPath, path.join(tmp, '.antigravity-in-chrome', 'bin', 'antigravity-chrome-host.sh'));
    assert.equal(fs.existsSync(res.wrapperPath), true);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(res.wrapperPath).mode & 0o777;
      assert.equal(mode, 0o755);
    }

    const wrapperText = fs.readFileSync(res.wrapperPath, 'utf8');
    assert.equal(wrapperText, '#!/bin/sh\nexec "/usr/local/bin/node" "/repo/src/bridge/native-host.mjs" "$@"\n');

    // Only browsers whose parent dir exists should receive manifests.
    assert.deepEqual(res.written.sort(), [
      path.join(edgeParent, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`),
      path.join(operaParent, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`),
    ]);

    const manifest = JSON.parse(fs.readFileSync(res.written[0], 'utf8'));
    assert.equal(manifest.name, NATIVE_HOST_NAME);
    assert.equal(manifest.path, res.wrapperPath);
    assert.equal(manifest.type, 'stdio');
    assert.deepEqual(manifest.allowed_origins, [
      `chrome-extension://${DEFAULT_EXTENSION_ID}/`,
      'chrome-extension://customext123/',
    ]);

    const uninst = uninstallHost({ platform: 'linux', homeDir: tmp });
    assert.equal(uninst.uninstalled, true);
    assert.equal(uninst.platform, 'linux');
    assert.deepEqual(uninst.removed.sort(), res.written.sort());
    assert.equal(fs.existsSync(res.wrapperPath), false);
    for (const file of res.written) {
      assert.equal(fs.existsSync(file), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installHost and uninstallHost register and clean up HKCU keys on simulated win32', () => {
  const tmp = makeTempDir();
  try {
    const execCalls = [];
    const execFn = (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
    };

    const res = installHost({
      platform: 'win32',
      homeDir: tmp,
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      hostEntryPath: 'C:\\repo\\src\\bridge\\native-host.mjs',
      execFn,
    });

    assert.equal(res.installed, true);
    assert.equal(res.platform, 'win32');
    assert.equal(res.wrapperPath, path.join(tmp, '.antigravity-in-chrome', 'bin', 'antigravity-chrome-host.cmd'));
    assert.equal(
      fs.readFileSync(res.wrapperPath, 'utf8'),
      '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\src\\bridge\\native-host.mjs" %*\r\n'
    );

    const expectedManifest = path.join(
      tmp,
      'AppData',
      'Local',
      'antigravity-in-chrome',
      'NativeMessagingHosts',
      `${NATIVE_HOST_NAME}.json`
    );
    assert.deepEqual(res.written, [expectedManifest]);
    assert.equal(fs.existsSync(expectedManifest), true);

    const expectedKeys = getWindowsRegistryKeys(NATIVE_HOST_NAME);
    assert.deepEqual(res.registryKeys, expectedKeys);
    assert.equal(execCalls.length, expectedKeys.length);
    for (let i = 0; i < expectedKeys.length; i++) {
      assert.equal(execCalls[i].cmd, 'reg');
      assert.deepEqual(execCalls[i].args, [
        'add',
        expectedKeys[i],
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        expectedManifest,
        '/f',
      ]);
    }

    // Uninstall: simulate one missing key error and confirm uninstall still succeeds.
    const deleteCalls = [];
    const deleteExecFn = (cmd, args) => {
      deleteCalls.push({ cmd, args });
      if (args[1].includes('Vivaldi')) {
        throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      }
    };

    const uninst = uninstallHost({
      platform: 'win32',
      homeDir: tmp,
      execFn: deleteExecFn,
    });

    assert.equal(uninst.uninstalled, true);
    assert.equal(uninst.platform, 'win32');
    assert.deepEqual(uninst.removed, [expectedManifest]);
    assert.equal(fs.existsSync(expectedManifest), false);
    assert.equal(fs.existsSync(res.wrapperPath), false);
    assert.equal(deleteCalls.length, expectedKeys.length);
    assert.deepEqual(
      uninst.registryKeysRemoved,
      expectedKeys.filter((k) => !k.includes('Vivaldi'))
    );
    for (let i = 0; i < expectedKeys.length; i++) {
      assert.equal(deleteCalls[i].cmd, 'reg');
      assert.deepEqual(deleteCalls[i].args, ['delete', expectedKeys[i], '/f']);
    }

    // Uninstall must rethrow unexpected reg delete errors such as EACCES.
    assert.throws(
      () =>
        uninstallHost({
          platform: 'win32',
          homeDir: tmp,
          execFn: () => {
            const err = new Error('ERROR: Access is denied.');
            err.code = 'EACCES';
            throw err;
          },
        }),
      /Access is denied/,
    );

    // Also rethrow when reg.exe exits with status === 1 and stderr "ERROR: Access is denied." (no err.code).
    assert.throws(
      () =>
        uninstallHost({
          platform: 'win32',
          homeDir: tmp,
          execFn: () => {
            const err = new Error('Command failed: reg delete ...');
            err.status = 1;
            err.stderr = 'ERROR: Access is denied.';
            throw err;
          },
        }),
      /Command failed|Access is denied/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installNativeHost wrapper supports install and uninstall', () => {
  const tmp = makeTempDir();
  try {
    const targetDir = path.join(tmp, 'hosts');
    const wrapperDir = path.join(tmp, 'bin');
    const res = installNativeHost({ targetDirs: [targetDir], wrapperDir });
    assert.equal(res.installed, true);
    assert.equal(fs.existsSync(res.wrapperPath), true);

    const uninst = installNativeHost({ targetDirs: [targetDir], wrapperDir, uninstall: true });
    assert.equal(uninst.uninstalled, true);
    assert.equal(fs.existsSync(res.wrapperPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getBrowserCandidates keeps Chrome first and includes Edge, Brave, Vivaldi, Opera', () => {
  const darwin = getBrowserCandidates({ platform: 'darwin' });
  assert.deepEqual(darwin.slice(0, 3), ['Google Chrome', 'Google Chrome Canary', 'Chromium']);
  assert.ok(darwin.includes('Microsoft Edge'));
  assert.ok(darwin.includes('Brave Browser'));
  assert.ok(darwin.includes('Vivaldi'));
  assert.ok(darwin.includes('Opera'));

  const linux = getBrowserCandidates({ platform: 'linux' });
  assert.deepEqual(linux.slice(0, 4), [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
  ]);
  assert.ok(linux.includes('microsoft-edge'));
  assert.ok(linux.includes('brave-browser'));
  assert.ok(linux.includes('vivaldi'));
  assert.ok(linux.includes('opera'));

  const win = getBrowserCandidates({
    platform: 'win32',
    env: {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
    },
  });
  assert.equal(win[0], 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  assert.ok(win.includes('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'));
  assert.ok(win.includes('C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'));
  assert.ok(win.includes('C:\\Users\\alice\\AppData\\Local\\Vivaldi\\Application\\vivaldi.exe'));
  assert.ok(win.includes('C:\\Users\\alice\\AppData\\Local\\Programs\\Opera\\opera.exe'));
});

test('launchChromeBrowser falls back to Edge/Brave/Vivaldi/Opera when Chrome is unavailable', async () => {
  // macOS fallback to Microsoft Edge
  const macSpawn = createFakeSpawn({
    exitCodeByCommand: {
      'open -a Google Chrome': 1,
      'open -a Google Chrome Canary': 1,
      'open -a Chromium': 1,
      'open -a Microsoft Edge': 0,
    },
  });
  const macRes = await launchChromeBrowser({ platform: 'darwin', env: {}, spawnImpl: macSpawn.spawnImpl });
  assert.deepEqual(macRes, { launched: true, command: 'open', args: ['-a', 'Microsoft Edge'] });

  // Linux fallback to vivaldi
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const linuxSpawn = createFakeSpawn({
    errorByCommand: {
      'google-chrome': enoent,
      'google-chrome-stable': enoent,
      chromium: enoent,
      'chromium-browser': enoent,
      'microsoft-edge': enoent,
      'microsoft-edge-stable': enoent,
      'brave-browser': enoent,
      'brave-browser-stable': enoent,
    },
  });
  const linuxRes = await launchChromeBrowser({ platform: 'linux', env: {}, spawnImpl: linuxSpawn.spawnImpl });
  assert.deepEqual(linuxRes, { launched: true, command: 'vivaldi', args: [] });

  // Windows fallback to Brave exe
  const winBravePath = 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
  const winSpawn = createFakeSpawn();
  const winRes = await launchChromeBrowser({
    platform: 'win32',
    env: {
      PROGRAMFILES: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
    },
    spawnImpl: winSpawn.spawnImpl,
    existsSync: (p) => p === winBravePath,
  });
  assert.deepEqual(winRes, { launched: true, command: winBravePath, args: [] });
});

test('installAntigravityPlugin uses junction on win32 and dir on POSIX', async () => {
  const { installAntigravityPlugin } = await import('../scripts/install-plugin.mjs');
  const tmp = makeTempDir();
  try {
    const calls = [];
    const fakeSymlink = (target, dest, type) => calls.push({ target, dest, type });

    const winRes = installAntigravityPlugin({
      pluginsRoot: tmp,
      platform: 'win32',
      symlinkSync: fakeSymlink,
    });
    assert.equal(winRes.installed, true);
    assert.equal(winRes.linkType, 'junction');
    assert.equal(calls.at(-1).type, 'junction');

    const macRes = installAntigravityPlugin({
      pluginsRoot: tmp,
      platform: 'darwin',
      symlinkSync: fakeSymlink,
    });
    assert.equal(macRes.installed, true);
    assert.equal(macRes.linkType, 'dir');
    assert.equal(calls.at(-1).type, 'dir');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

