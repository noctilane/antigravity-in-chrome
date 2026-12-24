#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
export const SIDECAR_NAME = 'antigravity-in-chrome-handoff';

export function buildSidecarManifest({
  nodePath = process.execPath,
  scriptPath = path.join(REPO_ROOT, 'scripts', 'sidecar-handoff.mjs'),
} = {}) {
  return {
    name: SIDECAR_NAME,
    display_name: 'Antigravity in Chrome Handoff',
    description:
      'Opt-in background daemon allowing Chrome Side Panel buttons ("Ask Antigravity" / "Send Demo") to start new Antigravity conversations via agentapi.',
    command: nodePath,
    args: [scriptPath],
    restart_policy: 'on-failure',
    agent_permissions: {
      allow: ['new-conversation'],
    },
  };
}

export function installAntigravitySidecar({
  sidecarsRoot = path.join(os.homedir(), '.gemini', 'config', 'sidecars'),
  uninstall = false,
  nodePath = process.execPath,
  scriptPath = path.join(REPO_ROOT, 'scripts', 'sidecar-handoff.mjs'),
} = {}) {
  const sidecarDir = path.join(sidecarsRoot, SIDECAR_NAME);
  const manifestPath = path.join(sidecarDir, 'sidecar.json');

  if (uninstall) {
    fs.rmSync(sidecarDir, { recursive: true, force: true });
    return { uninstalled: true, path: manifestPath };
  }

  const manifest = buildSidecarManifest({ nodePath, scriptPath });
  fs.mkdirSync(sidecarDir, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return {
    installed: true,
    name: SIDECAR_NAME,
    path: manifestPath,
    manifest,
    nextStep:
      'Open Antigravity App -> Automations to review permissions and enable "Antigravity in Chrome Handoff".',
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const uninstall = args.includes('--uninstall');
  const rootIdx = args.indexOf('--sidecars-root');
  const sidecarsRoot = rootIdx !== -1 && args[rootIdx + 1] ? args[rootIdx + 1] : undefined;
  const res = installAntigravitySidecar({
    ...(sidecarsRoot ? { sidecarsRoot } : {}),
    uninstall,
  });
  console.log(JSON.stringify(res, null, 2));
}
