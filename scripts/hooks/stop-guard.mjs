#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { getDefaultSessionStatePath, listSessionStateFiles } from '../../src/mcp/session-markers.mjs';

const STALE_MS = 6 * 60 * 60 * 1000;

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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

export function runStopGuardHook(
  input = {},
  {
    stateFilePath = process.env.AGY_CHROME_SESSION_STATE || getDefaultSessionStatePath(),
    now = () => Date.now(),
    checkPid = isPidAlive,
  } = {},
) {
  if (!input || input.continuationActive === true) {
    return {};
  }
  if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
    return {};
  }

  // One marker per MCP server process; a marker whose process is gone or that is stale is ignored.
  const emulatedTabs = new Set();
  const gifRecordingTabs = new Set();
  let demoRecordingActive = false;
  for (const file of listSessionStateFiles(stateFilePath)) {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!state || typeof state !== 'object') continue;
    if (state.pid !== undefined && !checkPid(state.pid)) continue;
    if (state.updatedAt) {
      const ageMs = now() - Date.parse(state.updatedAt);
      if (!Number.isFinite(ageMs) || ageMs > STALE_MS) continue;
    }
    for (const tabId of Array.isArray(state.emulatedTabs) ? state.emulatedTabs : []) emulatedTabs.add(tabId);
    for (const tabId of Array.isArray(state.gifRecordingTabs) ? state.gifRecordingTabs : []) gifRecordingTabs.add(tabId);
    if (state.demoRecordingActive === true) demoRecordingActive = true;
  }

  const byNumber = (a, b) => a - b;
  const pending = [];
  if (emulatedTabs.size > 0) {
    pending.push(`device emulation active on tab(s) ${[...emulatedTabs].sort(byNumber).join(', ')} (call emulate with reset: true)`);
  }
  if (gifRecordingTabs.size > 0) {
    pending.push(`GIF recording active on tab(s) ${[...gifRecordingTabs].sort(byNumber).join(', ')} (call gif_creator stop_recording)`);
  }
  if (demoRecordingActive) {
    pending.push('demo recording is still active (call demo_recorder stop)');
  }

  if (pending.length === 0) {
    return {};
  }

  return {
    decision: 'continue',
    reason: `Antigravity in Chrome still has active browser state: ${pending.join('; ')}. Clean this up before finishing, or tell the user if you intentionally left it active.`,
  };
}

export async function main() {
  const raw = await readStdin();
  try {
    const input = raw.trim() ? JSON.parse(raw) : {};
    const out = runStopGuardHook(input);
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
