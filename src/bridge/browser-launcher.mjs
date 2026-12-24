import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const EXTENSION_NOT_CONNECTED_PREFIX = 'Antigravity in Chrome extension is not connected';

export function isExtensionNotConnectedError(err) {
  return typeof err?.message === 'string' && err.message.includes(EXTENSION_NOT_CONNECTED_PREFIX);
}

function spawnDetached(command, args, { spawnImpl = spawn, windowsHide = false } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawnImpl(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide,
      });
    } catch (err) {
      reject(err);
      return;
    }

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref?.();
      resolve({ launched: true, command, args });
    });
  });
}

function runLauncherCommand(command, args, { spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawnImpl(command, args, {
        detached: true,
        stdio: 'ignore',
      });
    } catch (err) {
      reject(err);
      return;
    }

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ launched: true, command, args });
      } else {
        reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`));
      }
    });
  });
}

const WIN32_BROWSER_REL_PATHS = [
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
  ['Vivaldi', 'Application', 'vivaldi.exe'],
  ['Programs', 'Opera', 'opera.exe'],
  ['Opera', 'opera.exe'],
];

export function getBrowserCandidates({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    return [
      'Google Chrome',
      'Google Chrome Canary',
      'Chromium',
      'Microsoft Edge',
      'Brave Browser',
      'Vivaldi',
      'Opera',
    ];
  }

  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    const candidates = [];
    for (const relParts of WIN32_BROWSER_REL_PATHS) {
      for (const root of roots) {
        candidates.push(path.win32.join(root, ...relParts));
      }
    }
    return candidates;
  }

  return [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    'microsoft-edge-stable',
    'brave-browser',
    'brave-browser-stable',
    'vivaldi',
    'vivaldi-stable',
    'opera',
  ];
}

export async function launchChromeBrowser({
  platform = process.platform,
  env = process.env,
  spawnImpl = spawn,
  existsSync = fs.existsSync,
} = {}) {
  const customBinary = env.AGY_CHROME_BINARY?.trim();
  if (customBinary) {
    return spawnDetached(customBinary, [], { spawnImpl, windowsHide: platform === 'win32' });
  }

  const candidates = getBrowserCandidates({ platform, env });

  if (platform === 'darwin') {
    let lastErr;
    for (const appName of candidates) {
      try {
        return await runLauncherCommand('open', ['-a', appName], { spawnImpl });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Failed to launch Google Chrome on macOS');
  }

  if (platform === 'win32') {
    for (const exe of candidates) {
      if (existsSync(exe)) {
        return spawnDetached(exe, [], { spawnImpl, windowsHide: true });
      }
    }
    return spawnDetached('cmd', ['/c', 'start', '', 'chrome'], { spawnImpl, windowsHide: true });
  }

  let lastErr;
  for (const bin of candidates) {
    try {
      return await spawnDetached(bin, [], { spawnImpl });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to launch Google Chrome on Linux');
}
