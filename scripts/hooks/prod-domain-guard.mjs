#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

import { normalizeDomain } from '../../extension/background/permissions.js';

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

export function runProdDomainGuardHook(
  input = {},
  { confirmDomains = process.env.AGY_CHROME_CONFIRM_DOMAINS || '' } = {},
) {
  const patterns = parseDomains(confirmDomains);
  if (patterns.length === 0) return {};

  const toolName = String(input?.toolCall?.name || '');
  const args = input?.toolCall?.args || {};
  const urls = extractUrls(args);

  for (const rawUrl of urls) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (patterns.some((p) => hostnameMatches(host, p))) {
      return {
        decision: 'force_ask',
        reason: `Target host "${host}" matches AGY_CHROME_CONFIRM_DOMAINS. Confirm before running ${toolName || 'browser tool'}.`,
      };
    }
  }

  return {};
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const raw = await readStdin();
  try {
    const input = raw.trim() ? JSON.parse(raw) : {};
    const out = runProdDomainGuardHook(input);
    process.stdout.write(JSON.stringify(out) + '\n');
  } catch {
    process.stdout.write('{}\n');
  }
}
