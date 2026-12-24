import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { decideFromRawInput, MAX_HOOK_INPUT_BYTES } from '../scripts/hooks/prod-domain-guard.mjs';
import { ImageCache } from '../src/mcp/image-cache.mjs';
import { writeFileCheckedNoFollow } from '../src/mcp/upload-scope.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const O_EXCL = fs.constants.O_EXCL;

function runGuard(stdinText, env = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'hooks', 'prod-domain-guard.mjs')],
      { cwd: REPO_ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout.trim()))),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText);
  });
}

// ---------------------------------------------------------------------------------------------
// Production-domain guard: a call it cannot inspect is asked about, never waved through
// ---------------------------------------------------------------------------------------------

test('PR5: the production-domain guard asks about a call it cannot inspect', async () => {
  const opts = { confirmDomains: 'prod.example.com', getTabs: async () => null };
  const call = (text) => JSON.stringify({ toolCall: { name: 'javascript_tool', args: { tabId: 1, text } } });

  // Padding after a guarded URL no longer hides it (the old 256 KB cut-off made the JSON unparsable)
  const padded = call(`fetch("https://prod.example.com/api/delete")//${'x'.repeat(300_000)}`);
  const viaCode = await decideFromRawInput(padded, opts);
  assert.equal(viaCode.decision, 'force_ask');
  assert.match(viaCode.reason, /prod\.example\.com/);

  const truncated = await decideFromRawInput(padded.slice(0, 1000), { ...opts, truncated: true });
  assert.equal(truncated.decision, 'force_ask');
  assert.match(truncated.reason, /too large/);

  const garbled = await decideFromRawInput('{"toolCall": {"name": "navigate", "args": {"url": "https://prod.exa', opts);
  assert.equal(garbled.decision, 'force_ask');
  assert.match(garbled.reason, /not valid JSON/);

  // Calls that can be inspected and do not touch a guarded site still pass
  assert.deepEqual(await decideFromRawInput(call('1 + 1'), opts), {});
  assert.deepEqual(await decideFromRawInput('', opts), {});
  // Without guarded domains the hook is a no-op whatever it is given
  assert.deepEqual(await decideFromRawInput('not json', { confirmDomains: '' }), {});
  assert.deepEqual(await decideFromRawInput('{', { confirmDomains: '', truncated: true }), {});
});

test('PR5: the guard process handles large and oversized stdin', async () => {
  const env = { AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com', AGY_CHROME_BRIDGE_STATE: path.join(os.tmpdir(), 'agy-pr5-no-bridge.json') };
  const payload = (text) => JSON.stringify({ toolCall: { name: 'javascript_tool', args: { tabId: 1, text } } });

  const large = await runGuard(payload(`fetch("https://prod.example.com/api/delete")//${'x'.repeat(300_000)}`), env);
  assert.equal(large.decision, 'force_ask');
  assert.match(large.reason, /prod\.example\.com/);

  const oversized = await runGuard(payload('y'.repeat(MAX_HOOK_INPUT_BYTES + 1024)), env);
  assert.equal(oversized.decision, 'force_ask');
  assert.match(oversized.reason, /too large/);

  assert.deepEqual(await runGuard(payload('y'.repeat(MAX_HOOK_INPUT_BYTES + 1024)), { ...env, AGY_CHROME_CONFIRM_DOMAINS: '' }), {});
});

// ---------------------------------------------------------------------------------------------
// Writes on platforms without O_NOFOLLOW (Windows)
// ---------------------------------------------------------------------------------------------

function makeDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pr5-write-'));
  const project = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  return { base, project, outside };
}

test('PR5: the checked write path creates, overwrites and refuses links without O_NOFOLLOW', () => {
  const { base, project, outside } = makeDirs();
  try {
    const out = path.join(project, 'out.txt');
    writeFileCheckedNoFollow(out, Buffer.from('first-longer-content'));
    writeFileCheckedNoFollow(out, Buffer.from('short'));
    assert.equal(fs.readFileSync(out, 'utf8'), 'short');
    assert.throws(() => writeFileCheckedNoFollow(out, Buffer.from('x'), { exclusive: true }), /EEXIST/);
    assert.equal(fs.readFileSync(out, 'utf8'), 'short');

    const fresh = path.join(project, 'fresh.txt');
    writeFileCheckedNoFollow(fresh, Buffer.from('new'), { exclusive: true });
    assert.equal(fs.readFileSync(fresh, 'utf8'), 'new');

    fs.writeFileSync(path.join(outside, 'victim.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(project, 'link.txt'));
    fs.symlinkSync(path.join(outside, 'missing.txt'), path.join(project, 'dangling.txt'));
    for (const exclusive of [false, true]) {
      assert.throws(() => writeFileCheckedNoFollow(path.join(project, 'link.txt'), Buffer.from('pwn'), { exclusive }), /ELOOP|symbolic/i);
      assert.throws(() => writeFileCheckedNoFollow(path.join(project, 'dangling.txt'), Buffer.from('pwn'), { exclusive }), /ELOOP|symbolic/i);
    }
    assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'secret');
    assert.equal(fs.existsSync(path.join(outside, 'missing.txt')), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('PR5: a link swapped in between the check and the open never receives data or leaves a file outside', () => {
  const { base, project, outside } = makeDirs();
  try {
    // An open() that follows links even for a create, as on a platform where O_EXCL does not stop it
    const followingOpen = (swap) => ({
      ...fs,
      openSync(p, flags, mode) {
        swap(p);
        return fs.openSync(p, flags & ~O_EXCL, mode);
      },
    });

    // New file: the swap makes the open create the link's target outside the project
    for (const exclusive of [false, true]) {
      const dest = path.join(project, `new-${exclusive}.pdf`);
      const target = path.join(outside, `planted-${exclusive}.pdf`);
      const fsOps = followingOpen((p) => fs.symlinkSync(target, p));
      assert.throws(() => writeFileCheckedNoFollow(dest, Buffer.from('downloaded bytes'), { exclusive, fsOps }), /ELOOP|symbolic/i);
      assert.equal(fs.existsSync(target), false, 'the empty file created through the link is removed');
    }

    // Existing file replaced by a link to a file outside: that file is neither truncated nor written
    const dest = path.join(project, 'report.pdf');
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(dest, 'old');
    fs.writeFileSync(victim, 'secret');
    const swapExisting = followingOpen((p) => {
      fs.unlinkSync(p);
      fs.symlinkSync(victim, p);
    });
    assert.throws(() => writeFileCheckedNoFollow(dest, Buffer.from('new'), { fsOps: swapExisting }), /ELOOP|symbolic/i);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'secret');

    // A link to an existing empty file outside is not mistaken for a file this call created
    const emptyVictim = path.join(outside, 'empty.txt');
    fs.writeFileSync(emptyVictim, '');
    const dest2 = path.join(project, 'report2.pdf');
    fs.writeFileSync(dest2, 'old');
    const swapToEmpty = followingOpen((p) => {
      fs.unlinkSync(p);
      fs.symlinkSync(emptyVictim, p);
    });
    assert.throws(() => writeFileCheckedNoFollow(dest2, Buffer.from('new'), { fsOps: swapToEmpty }), /ELOOP|symbolic/i);
    assert.equal(fs.existsSync(emptyVictim), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('PR5: a file that appears or vanishes between the check and the open is handled by looking again', () => {
  const { base, project } = makeDirs();
  try {
    const once = (action) => {
      let done = false;
      return {
        ...fs,
        openSync(p, flags, mode) {
          if (!done) {
            done = true;
            action(p);
          }
          return fs.openSync(p, flags, mode);
        },
      };
    };
    const appeared = path.join(project, 'appeared.txt');
    writeFileCheckedNoFollow(appeared, Buffer.from('mine'), { fsOps: once((p) => fs.writeFileSync(p, 'someone else wrote a longer file')) });
    assert.equal(fs.readFileSync(appeared, 'utf8'), 'mine');

    const vanished = path.join(project, 'vanished.txt');
    fs.writeFileSync(vanished, 'old');
    writeFileCheckedNoFollow(vanished, Buffer.from('mine'), { fsOps: once((p) => fs.unlinkSync(p)) });
    assert.equal(fs.readFileSync(vanished, 'utf8'), 'mine');

    // An exclusive write never overwrites a file that appeared in the meantime
    const taken = path.join(project, 'taken.txt');
    assert.throws(
      () => writeFileCheckedNoFollow(taken, Buffer.from('mine'), { exclusive: true, fsOps: once((p) => fs.writeFileSync(p, 'theirs')) }),
      /EEXIST/,
    );
    assert.equal(fs.readFileSync(taken, 'utf8'), 'theirs');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Screenshot temp files
// ---------------------------------------------------------------------------------------------

test('PR5: a screenshot temp file is never written through something already at its path', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pr5-img-'));
  const cache = new ImageCache({ maxEntries: 4, maxBytes: 1024 * 1024, ttlMs: 60_000 });
  try {
    const victim = path.join(base, 'victim.txt');
    fs.writeFileSync(victim, 'secret');
    const imageId = cache.set(Buffer.from('png-bytes'), { mimeType: 'image/png' });
    const planted = path.join(cache._ensureTempDir(), `${imageId}.png`);
    fs.symlinkSync(victim, planted);

    const tempPath = cache.materializeTempFile(imageId);
    assert.equal(tempPath, planted);
    assert.equal(fs.lstatSync(tempPath).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(tempPath, 'utf8'), 'png-bytes');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'secret');
  } finally {
    cache.clear();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
