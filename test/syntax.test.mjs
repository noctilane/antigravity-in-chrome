import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// UI scripts (side panel, overlay) have no behavioural tests; a parse error there silently
// breaks the whole panel, so at least make sure every shipped script parses.
test('Every shipped JavaScript file parses', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(m?js)$/.test(entry.name)) files.push(full);
    }
  };
  for (const dir of ['extension', 'src', 'scripts']) walk(path.join(ROOT, dir));
  assert.ok(files.length > 15);
  for (const file of files) {
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }), path.relative(ROOT, file));
  }
});
