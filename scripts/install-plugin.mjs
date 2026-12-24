#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export function installAntigravityPlugin({
  pluginsRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins'),
  uninstall = false,
  platform = process.platform,
  symlinkSync = fs.symlinkSync,
} = {}) {
  const dest = path.join(pluginsRoot, 'antigravity-in-chrome');
  if (uninstall) {
    fs.rmSync(dest, { recursive: true, force: true });
    return { uninstalled: true, path: dest };
  }

  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  const linkType = platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(REPO_ROOT, dest, linkType);
  return {
    installed: true,
    path: dest,
    linkType,
    customizationUri: 'customization://antigravity-in-chrome',
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const uninstall = process.argv.includes('--uninstall');
  const res = installAntigravityPlugin({ uninstall });
  console.log(JSON.stringify(res, null, 2));
}
