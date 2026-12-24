#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

import { normalizeDomain } from '../../extension/background/permissions.js';
import { getDefaultBridgePaths } from '../../src/bridge/hub.mjs';

// Actions that only look at the page never need a confirmation.
const READ_ONLY_COMPUTER_ACTIONS = new Set(['screenshot', 'zoom', 'wait']);

/**
 * Asks the running bridge (never starts one) for the managed tabs and their current URLs.
 * Most browser tools carry only a tabId, so this is the only way to know which site they act on.
 * Resolves to null when the bridge or the extension cannot answer in time.
 */
export function fetchManagedTabs({
  stateFilePath = process.env.AGY_CHROME_BRIDGE_STATE || getDefaultBridgePaths().stateFilePath,
  timeoutMs = 1500,
  createConnection,
} = {}) {
  return new Promise((resolve) => {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    } catch {
      resolve(null);
      return;
    }
    if (!state || !state.token || (!state.ipcSocketPath && !state.port)) {
      resolve(null);
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const body = JSON.stringify({
      method: 'tabs_context',
      params: { createIfEmpty: false },
      timeoutMs: Math.max(200, timeoutMs - 200),
      waitForExtensionMs: 0,
    });
    let req;
    try {
      const endpoint = createConnection
        ? { createConnection }
        : state.ipcSocketPath
          ? { socketPath: state.ipcSocketPath }
          : { hostname: state.host || '127.0.0.1', port: state.port };
      req = http.request({
        ...endpoint,
        ...(createConnection ? {} : { agent: false }),
        path: '/rpc',
        method: 'POST',
        headers: {
          Host: state.host || 'localhost',
          Connection: 'close',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'x-agy-bridge-token': String(state.token),
        },
      });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(parsed?.ok && Array.isArray(parsed.result?.tabs) ? parsed.result.tabs : null);
        } catch {
          finish(null);
        }
      });
      res.on('error', () => finish(null));
    });
    req.on('error', () => finish(null));
    req.end(body);
  });
}

// Large enough for any real tool call; beyond it the call is not parsed at all.
export const MAX_HOOK_INPUT_BYTES = 8 * 1024 * 1024;

function readStdin(maxBytes = MAX_HOOK_INPUT_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else truncated = true;
    });
    process.stdin.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), truncated }));
    process.stdin.on('error', () => resolve({ text: '', truncated: true }));
  });
}

/**
 * Decides from the raw hook input. A call that cannot be inspected (cut off, not JSON, or the
 * check itself failed) is never waved through while guarded domains are configured: the user is
 * asked instead. Without configured domains the hook stays a no-op.
 */
export async function decideFromRawInput(
  text,
  { truncated = false, confirmDomains = process.env.AGY_CHROME_CONFIRM_DOMAINS || '', getTabs = fetchManagedTabs } = {},
) {
  if (parseDomains(confirmDomains).length === 0) return {};
  const uninspected = (why) => ({
    decision: 'force_ask',
    reason: `The production-domain guard could not inspect this tool call (${why}). Confirm before running it.`,
  });
  if (truncated) return uninspected('its input is too large');
  let input;
  try {
    input = String(text || '').trim() ? JSON.parse(text) : {};
  } catch {
    return uninspected('its input is not valid JSON');
  }
  try {
    return await runProdDomainGuardHook(input, { confirmDomains, getTabs });
  } catch (err) {
    console.error(String(err));
    return uninspected('the check failed');
  }
}

function parseDomains(raw) {
  return String(raw || '')
    .split(/[\s,;]+/)
    .map((token) => normalizeDomain(token.trim().replace(/^\.+/, '')))
    .filter(Boolean);
}

function hostnameMatches(hostname, pattern) {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (!host || !pattern) return false;
  if (host === pattern) return true;
  if (pattern.startsWith('[')) return false;
  return host.endsWith(`.${pattern}`);
}

function extractUrls(value, found = []) {
  if (typeof value === 'string') {
    const matches = value.match(/https?:\/\/[^\s"'<>]+/gi);
    if (matches) found.push(...matches);
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractUrls(item, found);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractUrls(v, found);
  }
  return found;
}

function matchingHost(rawUrl, patterns) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return '';
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  return patterns.some((p) => hostnameMatches(host, p)) ? host : '';
}

export async function runProdDomainGuardHook(
  input = {},
  { confirmDomains = process.env.AGY_CHROME_CONFIRM_DOMAINS || '', getTabs = fetchManagedTabs } = {},
) {
  const patterns = parseDomains(confirmDomains);
  if (patterns.length === 0) return {};

  const toolName = String(input?.toolCall?.name || '');
  const args = input?.toolCall?.args || {};
  const ask = (host, where) => ({
    decision: 'force_ask',
    reason: `Target host "${host}"${where} matches AGY_CHROME_CONFIRM_DOMAINS. Confirm before running ${toolName || 'browser tool'}.`,
  });

  // 1. A URL written in the arguments (navigate, tabs_create, code that names the site)
  for (const rawUrl of extractUrls(args)) {
    const host = matchingHost(rawUrl, patterns);
    if (host) return ask(host, '');
  }

  // 2. The site the targeted tab is on right now. Tab-scoped tools (click, type, run JavaScript,
  //    upload, accept a dialog) name only a tabId; a batch of code can reach any managed tab.
  const isCodeBatch = /execute_code/.test(toolName);
  const tabId = Number(args?.tabId);
  if (!isCodeBatch && !Number.isFinite(tabId)) return {};
  if (/computer/.test(toolName) && READ_ONLY_COMPUTER_ACTIONS.has(String(args?.action || ''))) return {};

  let tabs = null;
  try {
    tabs = await getTabs();
  } catch {
    tabs = null;
  }
  if (!Array.isArray(tabs)) return {};
  for (const tab of tabs) {
    if (!isCodeBatch && Number(tab?.tabId) !== tabId) continue;
    const host = matchingHost(String(tab?.url || ''), patterns);
    if (host) return ask(host, ` (current site of tab ${tab.tabId})`);
  }

  return {};
}

export async function main() {
  const { text, truncated } = await readStdin();
  const out = await decideFromRawInput(text, { truncated });
  process.stdout.write(JSON.stringify(out) + '\n');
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
