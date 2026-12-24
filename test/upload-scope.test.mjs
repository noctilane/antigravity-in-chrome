import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { McpServer } from '../src/mcp/server.mjs';
import {
  assertFileInsideRoots,
  assertWritablePathInsideRoots,
  PLUGIN_ROOT,
  readFileNoFollow,
  resolveUploadRoots,
  writeFileNoFollow,
} from '../src/mcp/upload-scope.mjs';

function makeProject() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-upload-')));
  const project = path.join(base, 'project');
  const outside = path.join(base, 'secret');
  fs.mkdirSync(path.join(project, 'assets'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, 'assets', 'logo.png'), 'png');
  fs.writeFileSync(path.join(outside, 'id_rsa'), 'key');
  fs.symlinkSync(path.join(outside, 'id_rsa'), path.join(project, 'assets', 'link.png'));
  fs.writeFileSync(path.join(base, 'project-evil.txt'), 'x'); // sibling with shared prefix
  return { base, project, outside };
}

test('upload_image paths are confined to the project directory', () => {
  const { base, project, outside } = makeProject();
  const roots = [project];
  assert.equal(assertFileInsideRoots(path.join(project, 'assets', 'logo.png'), roots), path.join(project, 'assets', 'logo.png'));
  assert.throws(() => assertFileInsideRoots(path.join(outside, 'id_rsa'), roots), /project directory/);
  assert.throws(() => assertFileInsideRoots(path.join(project, '..', 'secret', 'id_rsa'), roots), /project directory/);
  assert.throws(() => assertFileInsideRoots(path.join(project, 'assets', 'link.png'), roots), /project directory/);
  assert.throws(() => assertFileInsideRoots(path.join(base, 'project-evil.txt'), roots), /project directory/);
  assert.throws(() => assertFileInsideRoots(path.join(project, 'assets'), roots), /regular file/);
  assert.throws(() => assertFileInsideRoots(path.join(project, 'nope.png'), roots), /not found/);
  assert.throws(() => assertFileInsideRoots(path.join(project, 'assets', 'logo.png'), []), /disabled/);
  // Names that merely start with ".." are ordinary files inside the project
  fs.writeFileSync(path.join(project, '..notes.png'), 'n');
  assert.ok(assertFileInsideRoots(path.join(project, '..notes.png'), roots));
  assert.ok(assertWritablePathInsideRoots(path.join(project, '..demo.gif'), roots));
});

test('readFileNoFollow and writeFileNoFollow enforce size cap and refuse symlinks', () => {
  const { project, outside } = makeProject();
  const file = path.join(project, 'assets', 'logo.png');
  const link = path.join(project, 'assets', 'link.png');
  assert.equal(readFileNoFollow(file).toString(), 'png');
  assert.throws(() => readFileNoFollow(file, { maxBytes: 2 }), /too large/);
  assert.throws(() => readFileNoFollow(link), /ELOOP|symbolic|Not a regular/i);

  assert.throws(() => writeFileNoFollow(link, Buffer.from('pwn')), /ELOOP|symbolic/i);
  assert.equal(fs.readFileSync(path.join(outside, 'id_rsa'), 'utf8'), 'key');
  const out = path.join(project, 'assets', 'written.txt');
  writeFileNoFollow(out, Buffer.from('first-longer-content'));
  writeFileNoFollow(out, Buffer.from('short'));
  assert.equal(fs.readFileSync(out, 'utf8'), 'short');
});

test('gif export destinations are confined to the project directory and .gif files', () => {
  const { base, project, outside } = makeProject();
  const roots = [project];
  assert.equal(assertWritablePathInsideRoots(path.join(project, 'out', 'new', 'flow.gif'), roots), path.join(project, 'out', 'new', 'flow.gif'));
  assert.throws(() => assertWritablePathInsideRoots(path.join(project, 'flow.png'), roots), /\.gif/);
  assert.throws(() => assertWritablePathInsideRoots(path.join(project, '.zshrc'), roots), /\.gif/);
  assert.throws(() => assertWritablePathInsideRoots(path.join(outside, 'flow.gif'), roots), /project directory/);
  assert.throws(() => assertWritablePathInsideRoots(path.join(project, '..', 'x.gif'), roots), /project directory/);
  // directory symlink escaping the project
  fs.symlinkSync(outside, path.join(project, 'escape'));
  assert.throws(() => assertWritablePathInsideRoots(path.join(project, 'escape', 'flow.gif'), roots), /project directory/);
  // existing symlinked file inside the project pointing elsewhere
  fs.writeFileSync(path.join(outside, 'victim.gif'), 'v');
  fs.symlinkSync(path.join(outside, 'victim.gif'), path.join(project, 'link.gif'));
  assert.throws(() => assertWritablePathInsideRoots(path.join(project, 'link.gif'), roots), /symlink/);
  assert.throws(() => assertWritablePathInsideRoots(path.join(project, 'a.gif'), []), /disabled/);
  assert.ok(base);
});

test('upload roots: env override, then MCP client roots, then cwd (never home or /)', async () => {
  const { project, outside } = makeProject();
  assert.deepEqual(await resolveUploadRoots({ env: { AGY_CHROME_UPLOAD_ROOTS: outside }, cwd: project }), [outside]);
  assert.deepEqual(
    await resolveUploadRoots({ env: {}, cwd: outside, getClientRoots: async () => [{ uri: pathToFileURL(project).href }] }),
    [project],
  );
  assert.deepEqual(await resolveUploadRoots({ env: {}, cwd: project, getClientRoots: async () => null }), [project]);
  assert.deepEqual(await resolveUploadRoots({ env: {}, cwd: os.homedir() }), []);
  assert.deepEqual(await resolveUploadRoots({ env: {}, cwd: '/' }), []);
  // Plugin MCP servers run with the plugin dir as cwd: never treat it as the project
  assert.deepEqual(await resolveUploadRoots({ env: {}, cwd: PLUGIN_ROOT }), []);
  assert.deepEqual(await resolveUploadRoots({ env: {}, cwd: project, pluginRoot: project }), []);
});

test('McpServer asks the client for roots/list and caches until roots change', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new McpServer({ bridgeClient: { ensureHub: async () => ({}), close: async () => {} }, input, output }).start();
  let rootsRequests = 0;
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (msg.method === 'roots/list') {
        rootsRequests++;
        input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: 'file:///work/app' }] } }) + '\n');
      }
    }
  });
  try {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { roots: {} } } }) + '\n');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await server.getClientRoots(), [{ uri: 'file:///work/app' }]);
    await server.getClientRoots();
    assert.equal(rootsRequests, 1);
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }) + '\n');
    await new Promise((r) => setTimeout(r, 10));
    await server.getClientRoots();
    assert.equal(rootsRequests, 2);
  } finally {
    await server.close();
  }
});
