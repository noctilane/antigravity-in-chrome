import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SessionStateTracker } from '../src/mcp/session-markers.mjs';
import { executeMcpTool } from '../src/mcp/tools.mjs';
import { runProdDomainGuardHook } from '../scripts/hooks/prod-domain-guard.mjs';
import { runStopGuardHook } from '../scripts/hooks/stop-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function runHookProcess(relScript, stdinPayload, env = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(REPO_ROOT, relScript)],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        timeout: 5000,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
    child.stdin.end(JSON.stringify(stdinPayload));
  });
}

test('Antigravity subagents (agents/*.md) and hooks.json conform to official schema', () => {
  const agentFiles = ['chrome-operator.md', 'chrome-qa.md'];
  for (const file of agentFiles) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, 'agents', file), 'utf8');
    const match = raw.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, `Missing YAML frontmatter in agents/${file}`);
    const fm = match[1];
    const nameMatch = fm.match(/^name:\s*([a-z0-9_-]+)$/m);
    assert.ok(nameMatch, `Invalid name in agents/${file}`);
    assert.equal(nameMatch[1], file.replace(/\.md$/, ''));
    assert.match(fm, /^description:\s*.+$/m);
    assert.match(fm, /^model:\s*(inherit|flash|flash_lite|pro)$/m);
    assert.match(fm, /^subagent:\s*true$/m);
    assert.match(fm, /^inheritMcp:\s*true$/m);
    assert.match(fm, /^commandExecutionPolicy:\s*off$/m);

    // Every referenced skill must exist under skills/<name>/SKILL.md
    const skillsSection = fm.match(/^skills:\n((?:\s+-\s+.+\n?)+)/m);
    assert.ok(skillsSection, `Missing skills list in agents/${file}`);
    for (const line of skillsSection[1].trim().split('\n')) {
      const skillName = line.replace(/^\s*-\s*/, '').trim();
      assert.ok(
        fs.existsSync(path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md')),
        `Skill "${skillName}" referenced by agents/${file} does not exist`,
      );
    }
  }

  const hooksJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  assert.equal(hooksJson['chrome-bridge-status'].enabled, true);
  assert.equal(hooksJson['chrome-cleanup-guard'].enabled, true);
  assert.equal(hooksJson['chrome-prod-domain-guard'].enabled, false);

  // Flat lists for SessionStart / Stop
  for (const [hookName, eventName] of [
    ['chrome-bridge-status', 'SessionStart'],
    ['chrome-cleanup-guard', 'Stop'],
  ]) {
    const handlers = hooksJson[hookName][eventName];
    assert.ok(Array.isArray(handlers) && handlers.length > 0);
    for (const h of handlers) {
      assert.equal(h.type, 'command');
      assert.ok(typeof h.command === 'string' && h.command.includes('./scripts/hooks/'));
      const rel = h.command.replace(/^node\s+\.\/?/, '');
      assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Hook script missing: ${rel}`);
    }
  }

  // Grouped matcher + hooks for PreToolUse
  const preGroups = hooksJson['chrome-prod-domain-guard'].PreToolUse;
  assert.ok(Array.isArray(preGroups) && preGroups.length === 1);
  assert.ok(typeof preGroups[0].matcher === 'string' && preGroups[0].matcher.length > 0);
  const relPre = preGroups[0].hooks[0].command.replace(/^node\s+\.\/?/, '');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, relPre)));
});

test('SessionStart hook probes local bridge health, fails open when absent, and never leaks bridge token', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-start-'));
  let healthState = { ok: true, pid: process.pid, extensionConnected: true, browserCount: 2 };
  const secretToken = 'hook-test-secret-token-xyz';
  const server = http.createServer((req, res) => {
    if (req.url === '/health' && req.headers['x-agy-bridge-token'] === secretToken) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(healthState));
      return;
    }
    res.writeHead(401);
    res.end('{}');
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    // 1. Missing bridge.json -> empty camelCase object (fail-open)
    const missingOut = await runHookProcess(
      'scripts/hooks/session-start.mjs',
      { conversationId: 'c1', hookEventName: 'SessionStart' },
      { AGY_CHROME_BRIDGE_STATE: path.join(tmpDir, 'does-not-exist.json') },
    );
    assert.deepEqual(missingOut, {});

    // 2. Live bridge with connected browsers -> valid injectSteps camelCase payload
    const stateFile = path.join(tmpDir, 'bridge.json');
    fs.writeFileSync(stateFile, JSON.stringify({ host: '127.0.0.1', port, token: secretToken }));

    const connectedOut = await runHookProcess(
      'scripts/hooks/session-start.mjs',
      { conversationId: 'c1', hookEventName: 'SessionStart' },
      { AGY_CHROME_BRIDGE_STATE: stateFile },
    );
    const rawConnected = JSON.stringify(connectedOut);
    assert.ok(!rawConnected.includes(secretToken), 'Bridge token must never appear in hook output');
    assert.equal(connectedOut.injectSteps.length, 1);
    assert.match(connectedOut.injectSteps[0].systemMessage.systemMessage, /connected \(2 browsers\)/);

    // 3. Bridge running without attached extension -> doctor hint
    healthState = { ok: true, pid: process.pid, extensionConnected: false, browserCount: 0 };
    const detachedOut = await runHookProcess(
      'scripts/hooks/session-start.mjs',
      { conversationId: 'c1', hookEventName: 'SessionStart' },
      { AGY_CHROME_BRIDGE_STATE: stateFile },
    );
    assert.match(detachedOut.injectSteps[0].systemMessage.systemMessage, /npm run doctor/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stop hook reminds once on active emulate/recording state, respects continuationActive, and clears on reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-stop-'));
  const markerPath = path.join(tmpDir, 'active-browser-state.json');
  const tracker = new SessionStateTracker({ stateFilePath: markerPath, persist: true });

  const mockBridge = {
    async callExtension(method, params) {
      return { ok: true, method, params };
    },
  };

  try {
    // No active state yet -> {}
    assert.deepEqual(
      await runHookProcess(
        'scripts/hooks/stop-guard.mjs',
        { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { AGY_CHROME_SESSION_STATE: markerPath },
      ),
      {},
    );

    // Emulate and GIF start write marker via executeMcpTool
    await executeMcpTool(mockBridge, 'emulate', { tabId: 12, width: 390, height: 844 }, { sessionState: tracker });
    await executeMcpTool(mockBridge, 'gif_creator', { tabId: 12, action: 'start_recording' }, { sessionState: tracker });
    assert.ok(fs.existsSync(markerPath));

    // Normal stop triggers single continue reminder
    const remind = await runHookProcess(
      'scripts/hooks/stop-guard.mjs',
      { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { AGY_CHROME_SESSION_STATE: markerPath },
    );
    assert.equal(remind.decision, 'continue');
    assert.match(remind.reason, /emulate/);
    assert.match(remind.reason, /gif_creator/);

    // Loop prevention: continuationActive: true -> {}
    assert.deepEqual(
      await runHookProcess(
        'scripts/hooks/stop-guard.mjs',
        { terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        { AGY_CHROME_SESSION_STATE: markerPath },
      ),
      {},
    );

    // Non-normal stop (USER_CANCELED / ERROR) -> {}
    assert.deepEqual(
      await runHookProcess(
        'scripts/hooks/stop-guard.mjs',
        { terminationReason: 'USER_CANCELED', continuationActive: false },
        { AGY_CHROME_SESSION_STATE: markerPath },
      ),
      {},
    );

    // Dead PID marker is treated as stale -> {}
    assert.deepEqual(
      runStopGuardHook(
        { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { stateFilePath: markerPath, checkPid: () => false },
      ),
      {},
    );

    // Reset emulate + stop gif_creator removes marker -> {}
    await executeMcpTool(mockBridge, 'emulate', { tabId: 12, reset: true }, { sessionState: tracker });
    await executeMcpTool(mockBridge, 'gif_creator', { tabId: 12, action: 'stop_recording' }, { sessionState: tracker });
    assert.equal(fs.existsSync(markerPath), false);
    assert.deepEqual(
      await runHookProcess(
        'scripts/hooks/stop-guard.mjs',
        { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { AGY_CHROME_SESSION_STATE: markerPath },
      ),
      {},
    );
  } finally {
    tracker.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PreToolUse prod-domain-guard hook enforces force_ask only for configured domains', async () => {
  // Unconfigured -> {}
  assert.deepEqual(
    runProdDomainGuardHook(
      { toolCall: { name: 'navigate', args: { url: 'https://prod.example.com/billing' } } },
      { confirmDomains: '' },
    ),
    {},
  );

  // Matching host & subdomain -> force_ask
  const hit = await runHookProcess(
    'scripts/hooks/prod-domain-guard.mjs',
    { toolCall: { name: 'antigravity_in_chrome_navigate', args: { url: 'https://admin.prod.example.com/users' } } },
    { AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com, stripe.com' },
  );
  assert.equal(hit.decision, 'force_ask');
  assert.match(hit.reason, /admin\.prod\.example\.com/);

  // Non-matching domain -> {}
  const miss = await runHookProcess(
    'scripts/hooks/prod-domain-guard.mjs',
    { toolCall: { name: 'antigravity_in_chrome_navigate', args: { url: 'https://staging.example.com' } } },
    { AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' },
  );
  assert.deepEqual(miss, {});

  // Trailing dot, underscore labels, IDN/punycode, and IPv6 literals align with permissions.js
  for (const [confirmDomains, url] of [
    ['prod.example.com', 'https://prod.example.com./billing'],
    ['*.prod.example.com', 'https://a_b.prod.example.com/admin'],
    ['bücher.de', 'https://shop.bücher.de/checkout'],
    ['[::1]', 'http://[::1]:3000/admin'],
  ]) {
    const res = runProdDomainGuardHook(
      { toolCall: { name: 'navigate', args: { url } } },
      { confirmDomains },
    );
    assert.equal(res.decision, 'force_ask', `${confirmDomains} should match ${url}`);
  }
  assert.deepEqual(
    runProdDomainGuardHook(
      { toolCall: { name: 'navigate', args: { url: 'http://[::2]:3000/' } } },
      { confirmDomains: '[::1]' },
    ),
    {},
  );
});
