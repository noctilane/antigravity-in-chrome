import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const EXT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const read = (p) => fs.readFileSync(path.join(EXT, p), 'utf8');
const locales = fs.readdirSync(path.join(EXT, '_locales'));
const messages = Object.fromEntries(locales.map((l) => [l, JSON.parse(read(`_locales/${l}/messages.json`))]));

test('Every locale defines exactly the English keys with matching placeholders', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.default_locale, 'en');
  assert.ok(locales.length >= 10);
  const enKeys = Object.keys(messages.en).sort();
  for (const [locale, msgs] of Object.entries(messages)) {
    assert.deepEqual(Object.keys(msgs).sort(), enKeys, locale);
    for (const [key, entry] of Object.entries(msgs)) {
      assert.ok(entry.message.trim(), `${locale}.${key} is empty`);
      const used = (entry.message.match(/\$([A-Z_]+)\$/g) || []).map((m) => m.slice(1, -1).toLowerCase()).sort();
      assert.deepEqual(used, Object.keys(entry.placeholders || {}).sort(), `${locale}.${key} placeholders`);
    }
    // Chrome Web Store limits
    assert.ok(msgs.extName.message.length <= 75, `${locale} name too long`);
    assert.ok(msgs.extDescription.message.length <= 132, `${locale} description ${msgs.extDescription.message.length} chars`);
  }
});

test('Every message key referenced by the extension exists', () => {
  const refs = new Set();
  const manifest = read('manifest.json');
  for (const m of manifest.matchAll(/__MSG_(\w+)__/g)) refs.add(m[1]);
  for (const m of read('sidepanel/sidepanel.html').matchAll(/data-i18n(?:-placeholder|-title)?="(\w+)"/g)) refs.add(m[1]);
  for (const m of read('sidepanel/sidepanel.js').matchAll(/\bt\('(\w+)'/g)) refs.add(m[1]);
  for (const m of read('sidepanel/sidepanel.js').matchAll(/emptyKey: '(\w+)'/g)) refs.add(m[1]);
  for (const m of read('sidepanel/sidepanel.js').matchAll(/: '(mode\w+Desc)'/g)) refs.add(m[1]);
  for (const m of read('content/overlay.js').matchAll(/msg\('(\w+)'/g)) refs.add(m[1]);
  for (const m of read('background/permissions.js').matchAll(/summaryKey: (?:[^'\n]*\? )?'(\w+)'(?: : '(\w+)')?/g)) {
    refs.add(m[1]);
    if (m[2]) refs.add(m[2]);
  }
  assert.ok(refs.size > 40, `found ${refs.size} references`);
  for (const key of refs) assert.ok(messages.en[key], `missing en message: ${key}`);
});

test('Every major-language README exists and cross-links cleanly', () => {
  const ROOT = path.join(EXT, '..');
  const readmes = [
    'README.md',
    'README.ko.md',
    'README.ja.md',
    'README.zh-CN.md',
    'README.zh-TW.md',
    'README.es.md',
    'README.fr.md',
    'README.de.md',
    'README.pt-BR.md',
    'README.ru.md',
  ];
  for (const file of readmes) {
    const full = path.join(ROOT, file);
    assert.ok(fs.existsSync(full), `missing ${file}`);
    const content = fs.readFileSync(full, 'utf8');
    assert.match(content, /https:\/\/noctilane\.github\.io\/antigravity-in-chrome\//, `${file} should link to GitHub Pages`);
    for (const target of readmes) {
      if (target === file) continue;
      assert.ok(content.includes(`./${target}`), `${file} missing link to ./${target}`);
    }
  }
});

test('GitHub Pages docs/data/i18n.js has complete 10-language UI keys and matches all MCP TOOL_DEFINITIONS', async () => {
  const vm = await import('node:vm');
  const { TOOL_DEFINITIONS } = await import('../src/mcp/tools.mjs');
  const ROOT = path.join(EXT, '..');
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'docs', 'data', 'i18n.js'), 'utf8');
  const sandbox = {};
  vm.runInNewContext(i18nSrc, sandbox);
  const { LANGUAGES, UI, TOOLS } = sandbox.AGY_I18N;

  assert.equal(LANGUAGES.length, 10);
  const enKeys = Object.keys(UI.en).sort();
  for (const { code } of LANGUAGES) {
    assert.ok(UI[code], `missing UI locale ${code}`);
    assert.deepEqual(Object.keys(UI[code]).sort(), enKeys, `UI key mismatch for ${code}`);
  }

  const expectedTools = TOOL_DEFINITIONS.map((t) => t.name).sort();
  const docsTools = Array.from(TOOLS, (t) => t.name).sort();
  assert.deepEqual(docsTools, expectedTools);
});


