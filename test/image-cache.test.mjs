import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ImageCache } from '../src/mcp/image-cache.mjs';
import { PlanState } from '../src/mcp/plan-state.mjs';

test('ImageCache enforces maxEntries LRU eviction and refreshes order on get()', () => {
  const cache = new ImageCache({ maxEntries: 2, maxBytes: 1024, ttlMs: 60_000 });
  try {
    const id1 = cache.set(Buffer.from('one'), { mimeType: 'image/png' });
    const id2 = cache.set(Buffer.from('two'), { mimeType: 'image/jpeg' });
    assert.equal(cache.size, 2);

    // Touch id1 so id2 becomes least recently used
    const entry1 = cache.get(id1);
    assert.equal(entry1.buffer.toString(), 'one');
    assert.equal(entry1.mimeType, 'image/png');
    assert.match(entry1.fileName, /\.png$/);

    const id3 = cache.set(Buffer.from('three'), { mimeType: 'image/webp' });
    assert.equal(cache.size, 2);
    assert.equal(cache.get(id2), null);
    assert.ok(cache.get(id1));
    assert.ok(cache.get(id3));
  } finally {
    cache.clear();
  }
});

test('ImageCache enforces maxBytes cap', () => {
  const cache = new ImageCache({ maxEntries: 10, maxBytes: 10, ttlMs: 60_000 });
  try {
    const id1 = cache.set(Buffer.alloc(6, 1));
    const id2 = cache.set(Buffer.alloc(4, 2));
    assert.equal(cache.totalBytes, 10);

    // Adding 5 bytes evicts id1 (6 bytes), leaving id2 (4) + id3 (5) = 9 bytes
    const id3 = cache.set(Buffer.alloc(5, 3));
    assert.equal(cache.get(id1), null);
    assert.ok(cache.get(id2));
    assert.ok(cache.get(id3));
    assert.equal(cache.totalBytes, 9);

    // Single entry exceeding maxBytes returns null and preserves existing cache entries
    const idHuge = cache.set(Buffer.alloc(20, 4));
    assert.equal(idHuge, null);
    assert.ok(cache.get(id2));
    assert.ok(cache.get(id3));
    assert.equal(cache.totalBytes, 9);
  } finally {
    cache.clear();
  }
});

test('ImageCache expires entries after ttlMs and unlinks materialized temp files', () => {
  let clock = 1000;
  const cache = new ImageCache({ maxEntries: 5, maxBytes: 1024, ttlMs: 500, now: () => clock });
  try {
    const id1 = cache.set(Buffer.from('pngdata'), { mimeType: 'image/png' });
    const tempPath = cache.materializeTempFile(id1);
    assert.ok(fs.existsSync(tempPath));
    assert.equal(fs.readFileSync(tempPath, 'utf8'), 'pngdata');
    // Reuses cached temp file path
    assert.equal(cache.materializeTempFile(id1), tempPath);

    // Check private permissions on POSIX
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.dirname(tempPath)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(tempPath).mode & 0o777, 0o600);
    }

    clock += 500;
    assert.equal(cache.get(id1), null);
    assert.equal(fs.existsSync(tempPath), false);
    assert.throws(() => cache.materializeTempFile(id1), /not found or expired/);
  } finally {
    cache.clear();
  }
});

test('ImageCache cleans up temp files on eviction and clear()', () => {
  const cache = new ImageCache({ maxEntries: 1, maxBytes: 1024, ttlMs: 60_000 });
  const id1 = cache.set(Buffer.from('first'), { mimeType: 'image/png' });
  const p1 = cache.materializeTempFile(id1);
  assert.ok(fs.existsSync(p1));

  const id2 = cache.set(Buffer.from('second'), { mimeType: 'image/jpeg' });
  assert.equal(fs.existsSync(p1), false);

  const p2 = cache.materializeTempFile(id2);
  const dir = path.dirname(p2);
  assert.ok(fs.existsSync(p2));

  cache.clear();
  assert.equal(fs.existsSync(p2), false);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(cache.size, 0);
  assert.equal(cache.totalBytes, 0);
});

test('ImageCache prefers PLUGIN_DATA when set and respects explicit baseTempDir', () => {
  const prevPluginData = process.env.PLUGIN_DATA;
  const fakePluginData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plugin-data-'));
  try {
    process.env.PLUGIN_DATA = fakePluginData;
    const cache = new ImageCache({ maxEntries: 2, maxBytes: 1024, ttlMs: 60_000 });
    try {
      const id = cache.set(Buffer.from('img'), { mimeType: 'image/png' });
      const filePath = cache.materializeTempFile(id);
      assert.ok(filePath.startsWith(path.join(fakePluginData, 'image-cache') + path.sep));
    } finally {
      cache.clear();
    }
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    fs.rmSync(fakePluginData, { recursive: true, force: true });
  }
});

test('PlanState validates and normalizes steps cleanly', () => {
  const plan = new PlanState();
  const initial = plan.get();
  assert.equal(initial.title, null);
  assert.deepEqual(initial.steps, []);

  const updated = plan.update({
    title: 'Checkout flow',
    steps: [
      'Open cart',
      { id: 'pay', title: 'Complete payment', status: 'in_progress' },
    ],
    currentStep: 'pay',
    notes: 'Testing card input',
  });
  assert.equal(updated.title, 'Checkout flow');
  assert.equal(updated.steps.length, 2);
  assert.deepEqual(updated.steps[0], { id: 'step_1', title: 'Open cart', status: 'pending' });
  assert.deepEqual(updated.steps[1], { id: 'pay', title: 'Complete payment', status: 'in_progress' });
  assert.equal(updated.currentStep, 'pay');
  assert.equal(updated.notes, 'Testing card input');
  assert.ok(updated.updatedAt);

  // Snapshot is cloned (mutating it does not mutate internal state)
  updated.steps[0].status = 'completed';
  assert.equal(plan.get().steps[0].status, 'pending');

  // Validation errors
  assert.throws(() => plan.update({ steps: 'not-an-array' }), /array/);
  assert.throws(() => plan.update({ steps: ['   '] }), /non-empty/);
  assert.throws(() => plan.update({ steps: [{ title: '' }] }), /non-empty/);
  assert.throws(() => plan.update({ steps: [{ title: 'Step', status: 'bogus' }] }), /Invalid status/);
});
