import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MCP_SERVER_INFO } from '../src/shared/constants.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

// The version is written in several places that ship separately (npm package, Antigravity plugin,
// Chrome extension, MCP server, MCP Apps views, docs). A release must move all of them together.
test('every place that states the version agrees with package.json', () => {
  const version = JSON.parse(read('package.json')).version;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'Chrome manifest versions are digits and dots only');

  assert.equal(JSON.parse(read('plugin.json')).version, version, 'plugin.json');
  assert.equal(JSON.parse(read('extension/manifest.json')).version, version, 'extension/manifest.json');
  assert.equal(MCP_SERVER_INFO.version, version, 'src/shared/constants.mjs');

  // The extension reports its version to the bridge on both transports
  const reported = [...read('extension/background/service-worker.js').matchAll(/extensionVersion: '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(reported, [version, version], 'extension/background/service-worker.js');

  for (const app of fs.readdirSync(path.join(REPO_ROOT, 'src', 'mcp', 'apps')).filter((f) => f.endsWith('.html'))) {
    const m = /appInfo: \{ name: '[^']+', version: '([^']+)' \}/.exec(read(`src/mcp/apps/${app}`));
    assert.ok(m, `src/mcp/apps/${app} declares appInfo`);
    assert.equal(m[1], version, `src/mcp/apps/${app}`);
  }

  const readmes = fs.readdirSync(REPO_ROOT).filter((f) => /^README(\.[A-Za-z-]+)?\.md$/.test(f));
  assert.ok(readmes.length >= 10);
  for (const file of readmes) {
    const status = read(file).split('\n').find((line) => line.startsWith('> ') && /`\d+\.\d+\.\d+`/.test(line));
    assert.ok(status, `${file} has a status line with the version`);
    assert.ok(status.includes(`\`${version}\``), `${file}: ${status}`);
  }

  assert.ok(read('docs/index.html').includes(`<span>v${version}</span>`), 'docs/index.html');
});
