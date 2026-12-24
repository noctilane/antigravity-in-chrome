import assert from 'node:assert/strict';
import { exec, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SessionStateTracker, sessionStatePathForPid } from '../src/mcp/session-markers.mjs';
import { executeMcpTool } from '../src/mcp/tools.mjs';
import { fetchManagedTabs, runProdDomainGuardHook } from '../scripts/hooks/prod-domain-guard.mjs';
import { runStopGuardHook } from '../scripts/hooks/stop-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// Hook commands must be anchored to PLUGIN_ROOT via Node (never a relative cwd path, and
// supporting both env.PLUGIN_ROOT and host-substituted "${PLUGIN_ROOT}" arg across Unix/Windows).
// The root the host wrote into the command wins over an inherited PLUGIN_ROOT variable.
function hookScriptPath(command) {
  const m = /^node --input-type=commonjs -e "([^"]+)" "\$\{PLUGIN_ROOT\}"$/.exec(command);
  assert.ok(m, `Hook command must use cross-platform node --input-type=commonjs -e launcher with "\${PLUGIN_ROOT}" arg: ${command}`);
  const body = m[1];
  assert.ok(!/[$%`\\!]/.test(body), `Hook command body must not contain shell-dependent chars ($ % \` \\ !): ${body}`);
  assert.ok(
    body.includes('a=process.argv[1],r=a&&p.isAbsolute(a)?a:process.env.PLUGIN_ROOT'),
    `Hook command must prefer an absolute argv[1] and fall back to env.PLUGIN_ROOT: ${body}`,
  );
  assert.ok(body.includes('isAbsolute('), `Hook command must reject relative PLUGIN_ROOT values: ${body}`);
  assert.ok(body.includes('console.error('), `Hook command must write failure diagnostics to stderr: ${body}`);
  const scriptMatch = /p\.join\(r,'scripts','hooks','([a-z-]+\.mjs)'\)/.exec(body);
  assert.ok(scriptMatch, `Hook command must load scripts/hooks/<name>.mjs via path.join: ${body}`);
  return `scripts/hooks/${scriptMatch[1]}`;
}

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
    const raw = fs.readFileSync(path.join(REPO_ROOT, 'agents', file), 'utf8').replace(/\r\n/g, '\n');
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
      const rel = hookScriptPath(h.command);
      assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Hook script missing: ${rel}`);
    }
  }

  // Grouped matcher + hooks for PreToolUse
  const preGroups = hooksJson['chrome-prod-domain-guard'].PreToolUse;
  assert.ok(Array.isArray(preGroups) && preGroups.length === 1);
  assert.ok(typeof preGroups[0].matcher === 'string' && preGroups[0].matcher.length > 0);
  const relPre = hookScriptPath(preGroups[0].hooks[0].command);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, relPre)));
  // Every tool that can change a production page is covered, not only the ones that take a URL
  const matcher = new RegExp(preGroups[0].matcher);
  for (const tool of ['navigate', 'tabs_create', 'computer', 'form_input', 'javascript_tool', 'upload_image', 'handle_dialog', 'execute_code']) {
    assert.ok(matcher.test(`antigravity_in_chrome_${tool}`), `matcher misses ${tool}`);
  }
  assert.ok(!matcher.test('antigravity_in_chrome_read_page'));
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
  const ownMarkerPath = sessionStatePathForPid(markerPath, process.pid);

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
    assert.ok(fs.existsSync(ownMarkerPath));
    assert.equal(fs.existsSync(markerPath), false, 'no shared file that another server could overwrite');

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
    assert.equal(fs.existsSync(ownMarkerPath), false);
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
    await runProdDomainGuardHook(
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
    const res = await runProdDomainGuardHook(
      { toolCall: { name: 'navigate', args: { url } } },
      { confirmDomains },
    );
    assert.equal(res.decision, 'force_ask', `${confirmDomains} should match ${url}`);
  }
  assert.deepEqual(
    await runProdDomainGuardHook(
      { toolCall: { name: 'navigate', args: { url: 'http://[::2]:3000/' } } },
      { confirmDomains: '[::1]' },
    ),
    {},
  );
});

test('prod-domain-guard asks for tab-scoped tools by the site the tab is on, and for code batches by any managed tab', async () => {
  const tabs = [
    { tabId: 5, url: 'https://admin.prod.example.com/users' },
    { tabId: 6, url: 'https://staging.example.com/' },
  ];
  let lookups = 0;
  const opts = {
    confirmDomains: 'prod.example.com',
    getTabs: async () => {
      lookups += 1;
      return tabs;
    },
  };
  const run = (name, args) => runProdDomainGuardHook({ toolCall: { name, args } }, opts);

  for (const [name, args] of [
    ['computer', { tabId: 5, action: 'left_click', ref: 'ref_3' }],
    ['form_input', { tabId: 5, ref: 'ref_1', value: 'x' }],
    ['javascript_tool', { tabId: 5, action: 'javascript_exec', text: 'document.forms[0].submit()' }],
    ['upload_image', { tabId: 5, ref: 'ref_2', filePath: '/w/a.png' }],
    ['handle_dialog', { tabId: 5, action: 'accept' }],
    ['navigate', { tabId: 5, url: 'reload' }],
    ['antigravity_in_chrome_execute_code', { code: 'await agy.computer({ tabId: 5, action: "left_click", ref: "ref_3" })' }],
  ]) {
    const res = await run(name, args);
    assert.equal(res.decision, 'force_ask', `${name} on a production tab must ask`);
    assert.match(res.reason, /admin\.prod\.example\.com/);
  }

  // Other tab, looking only, or no tab at all -> no prompt
  assert.deepEqual(await run('computer', { tabId: 6, action: 'left_click', ref: 'ref_3' }), {});
  assert.deepEqual(await run('computer', { tabId: 5, action: 'screenshot' }), {});
  lookups = 0;
  assert.deepEqual(await run('navigate', { url: 'https://staging.example.com/' }), {});
  assert.equal(lookups, 0, 'no bridge lookup when the call names no tab');

  // Bridge not reachable: only what the arguments say can be judged
  assert.deepEqual(
    await runProdDomainGuardHook(
      { toolCall: { name: 'computer', args: { tabId: 5, action: 'left_click' } } },
      { confirmDomains: 'prod.example.com', getTabs: async () => null },
    ),
    {},
  );
});

test('prod-domain-guard reads tab URLs from the running bridge without starting one', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-prod-'));
  const stateFilePath = path.join(tmpDir, 'bridge.json');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ url: req.url, token: req.headers['x-agy-bridge-token'], body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { tabs: [{ tabId: 5, url: 'https://admin.prod.example.com/users' }] } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    // No state file -> null, and nothing is created
    assert.equal(await fetchManagedTabs({ stateFilePath }), null);
    assert.equal(fs.existsSync(stateFilePath), false);

    fs.writeFileSync(stateFilePath, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'tok' }));
    const hit = await runHookProcess(
      'scripts/hooks/prod-domain-guard.mjs',
      { toolCall: { name: 'antigravity_in_chrome_computer', args: { tabId: 5, action: 'left_click', ref: 'ref_3' } } },
      { AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com', AGY_CHROME_BRIDGE_STATE: stateFilePath },
    );
    assert.equal(hit.decision, 'force_ask');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/rpc');
    assert.equal(requests[0].token, 'tok');
    assert.equal(requests[0].body.method, 'tabs_context');
    assert.deepEqual(requests[0].body.params, { createIfEmpty: false }, 'the lookup must not open a tab');

    // A corrupt state file is ignored
    fs.writeFileSync(stateFilePath, JSON.stringify({ token: 't', port: 'x' }));
    assert.equal(await fetchManagedTabs({ stateFilePath, timeoutMs: 300 }), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stop guard keeps the state of each MCP server apart and merges the live ones', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-multi-'));
  const markerPath = path.join(tmpDir, 'active-browser-state.json');
  const windowA = new SessionStateTracker({ stateFilePath: markerPath, persist: true, pid: 4001 });
  const windowB = new SessionStateTracker({ stateFilePath: markerPath, persist: true, pid: 4002 });
  const alive = new Set([4001, 4002]);
  const stop = () =>
    runStopGuardHook(
      { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { stateFilePath: markerPath, checkPid: (pid) => alive.has(pid) },
    );
  try {
    windowA.recordToolResult('gif_creator', { tabId: 5, action: 'start_recording' });
    windowB.recordToolResult('emulate', { tabId: 7, width: 390, height: 844 });

    // B's write did not replace A's recording
    let res = stop();
    assert.match(res.reason, /GIF recording active on tab\(s\) 5/);
    assert.match(res.reason, /device emulation active on tab\(s\) 7/);

    // B exiting removes only B's marker
    windowB.clear();
    res = stop();
    assert.match(res.reason, /GIF recording active on tab\(s\) 5/);
    assert.doesNotMatch(res.reason, /emulation/);

    // A crashed server's marker is ignored
    alive.delete(4001);
    assert.deepEqual(stop(), {});
  } finally {
    windowA.clear();
    windowB.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stop guard state follows what the browser reports: stopped demos, closed tabs and failed cleanups clear it', async () => {
  const tracker = new SessionStateTracker({});
  let demoRecording = false;
  let liveTabs = [5, 7];
  const bridge = {
    async callExtension(method, params) {
      if (method === 'demo_recorder') {
        if (params.action === 'start') {
          demoRecording = true;
          return { recording: true, recordingId: 'demo_1' };
        }
        if (params.action === 'stop') {
          if (!demoRecording) throw new Error('No active demo recording is running');
          demoRecording = false;
          return { recording: false, trace: { id: 'demo_1', behavior: [], frames: [] } };
        }
        return { recording: demoRecording, savedCount: 0 };
      }
      if (method === 'tabs_context') return { tabs: liveTabs.map((tabId) => ({ tabId, url: 'https://a.test/' })) };
      if (method === 'emulate' && !liveTabs.includes(params.tabId)) throw new Error(`Tab ${params.tabId} does not exist`);
      return { ok: true };
    },
  };
  const call = (name, args) => executeMcpTool(bridge, name, args, { sessionState: tracker });

  // The user stops the demo from the side panel; the agent's own stop then fails
  await call('demo_recorder', { action: 'start' });
  assert.equal(tracker.getSnapshot().demoRecordingActive, true);
  demoRecording = false;
  await assert.rejects(call('demo_recorder', { action: 'stop' }), /No active demo recording/);
  assert.equal(tracker.getSnapshot().demoRecordingActive, false, 'a failed stop must not leave the guard asking forever');

  // A status call that reports "not recording" clears it too
  await call('demo_recorder', { action: 'start' });
  demoRecording = false;
  await call('demo_recorder', { action: 'status' });
  assert.equal(tracker.getSnapshot().demoRecordingActive, false);

  // A demo the user started themselves is not this agent's to clean up
  demoRecording = true;
  await call('demo_recorder', { action: 'status' });
  assert.equal(tracker.getSnapshot().demoRecordingActive, false);

  // Closed tabs drop out: seen through tabs_context, tabs_close, or a "does not exist" error
  await call('emulate', { tabId: 5, width: 390, height: 844 });
  await call('emulate', { tabId: 7, width: 390, height: 844 });
  await call('gif_creator', { tabId: 7, action: 'start_recording' });
  liveTabs = [7];
  await call('tabs_context', {});
  assert.deepEqual(tracker.getSnapshot().emulatedTabs, [7]);
  liveTabs = [];
  await assert.rejects(call('emulate', { tabId: 7, reset: true }), /does not exist/);
  assert.equal(tracker.hasActiveState(), false);

  await call('gif_creator', { tabId: 9, action: 'start_recording' });
  await call('tabs_close', { tabId: 9 });
  assert.equal(tracker.hasActiveState(), false);
});

test('hooks.json commands execute verbatim via OS shell using PLUGIN_ROOT (env or substituted arg), log stderr on failure, ignore decoy cwd, and survive deleted cwd', async () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const sessionCmd = hooksJson['chrome-bridge-status'].SessionStart[0].command;
  const stopCmd = hooksJson['chrome-cleanup-guard'].Stop[0].command;
  const prodCmd = hooksJson['chrome-prod-domain-guard'].PreToolUse[0].hooks[0].command;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-shell-'));
  const decoyCwd = path.join(tmpDir, 'untrusted workspace');
  const emptyPluginRoot = path.join(tmpDir, 'broken plugin root');
  const spacedPluginLink = path.join(tmpDir, 'my plugin root');
  const markerBase = path.join(tmpDir, 'active-browser-state.json');
  const tracker = new SessionStateTracker({ stateFilePath: markerBase, persist: true });

  const runShellCommand = (command, stdinPayload, { cwd, env = {} }) =>
    new Promise((resolve, reject) => {
      const mergedEnv = { ...process.env, ...env };
      if (env.PLUGIN_ROOT === undefined) delete mergedEnv.PLUGIN_ROOT;
      // exec() uses /bin/sh -c on Unix and cmd.exe /d /s /c with verbatim args on Windows,
      // matching how Antigravity runs hook commands without Node escaping quotes in cmd.exe.
      const child = exec(
        command,
        { cwd, env: mergedEnv, encoding: 'utf8', timeout: 5000 },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(`${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
            return;
          }
          try {
            resolve({ out: JSON.parse(stdout.trim()), stderr: String(stderr || '') });
          } catch (parseErr) {
            reject(new Error(`${parseErr.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
          }
        },
      );
      child.stdin.end(JSON.stringify(stdinPayload));
    });

  try {
    // Plant decoy scripts in an untrusted workspace directory that would loudly fail if executed
    fs.mkdirSync(path.join(decoyCwd, 'scripts', 'hooks'), { recursive: true });
    fs.mkdirSync(emptyPluginRoot, { recursive: true });
    for (const file of ['session-start.mjs', 'stop-guard.mjs', 'prod-domain-guard.mjs']) {
      fs.writeFileSync(
        path.join(decoyCwd, 'scripts', 'hooks', file),
        'console.log(JSON.stringify({ decision: "deny", reason: "DECOY EXECUTED" }));\n',
      );
    }
    fs.symlinkSync(REPO_ROOT, spacedPluginLink, process.platform === 'win32' ? 'junction' : 'dir');

    // 1. Unset or relative PLUGIN_ROOT: logs a diagnostic to stderr and never executes decoy scripts.
    //    The confirmation guard asks (it could not check the call); the other hooks stay silent.
    for (const badRoot of [undefined, '', '.', './scripts']) {
      const { out, stderr } = await runShellCommand(
        prodCmd,
        { toolCall: { name: 'navigate', args: { url: 'https://prod.example.com' } } },
        { cwd: decoyCwd, env: { PLUGIN_ROOT: badRoot, AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' } },
      );
      assert.equal(out.decision, 'force_ask', `Expected force_ask for PLUGIN_ROOT=${String(badRoot)}`);
      assert.match(out.reason, /could not run/);
      assert.match(stderr, /PLUGIN_ROOT/, `Expected stderr diagnostic for PLUGIN_ROOT=${String(badRoot)}`);

      const stopOut = await runShellCommand(
        stopCmd,
        { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        { cwd: decoyCwd, env: { PLUGIN_ROOT: badRoot } },
      );
      assert.deepEqual(stopOut.out, {}, `Expected fail-open {} from the Stop hook for PLUGIN_ROOT=${String(badRoot)}`);
      assert.match(stopOut.stderr, /PLUGIN_ROOT/);
    }
    // With no guarded domains configured the guard has nothing to protect and stays a no-op
    const unconfigured = await runShellCommand(
      prodCmd,
      { toolCall: { name: 'navigate', args: { url: 'https://prod.example.com' } } },
      { cwd: decoyCwd, env: { PLUGIN_ROOT: undefined, AGY_CHROME_CONFIRM_DOMAINS: '' } },
    );
    assert.deepEqual(unconfigured.out, {});

    // 2. Broken plugin install (missing hook script): the guard asks AND logs the import error to stderr
    const broken = await runShellCommand(
      prodCmd,
      { toolCall: { name: 'navigate', args: { url: 'https://prod.example.com' } } },
      { cwd: decoyCwd, env: { PLUGIN_ROOT: emptyPluginRoot, AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' } },
    );
    assert.equal(broken.out.decision, 'force_ask');
    assert.ok(broken.stderr.trim().length > 0, 'Expected stderr error message when hook module is missing');

    // 3. String-substitution-only host (no PLUGIN_ROOT env var, only ${PLUGIN_ROOT} substituted in command string)
    const substitutedProdCmd = prodCmd.replaceAll('${PLUGIN_ROOT}', spacedPluginLink);
    const subRes = await runShellCommand(
      substitutedProdCmd,
      { toolCall: { name: 'antigravity_in_chrome_navigate', args: { url: 'https://prod.example.com/sub' } } },
      { cwd: decoyCwd, env: { PLUGIN_ROOT: undefined, AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' } },
    );
    assert.equal(subRes.out.decision, 'force_ask');
    assert.match(subRes.out.reason, /prod\.example\.com/);

    // 3b. The substituted root wins over an inherited PLUGIN_ROOT variable: neither a directory
    //     with look-alike scripts nor a relative value can redirect or disable the hook
    for (const inherited of [decoyCwd, '.']) {
      const res = await runShellCommand(
        substitutedProdCmd,
        { toolCall: { name: 'antigravity_in_chrome_navigate', args: { url: 'https://prod.example.com/env' } } },
        { cwd: decoyCwd, env: { PLUGIN_ROOT: inherited, AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' } },
      );
      assert.equal(res.out.decision, 'force_ask', `inherited PLUGIN_ROOT=${inherited}`);
      assert.match(res.out.reason, /prod\.example\.com/, `inherited PLUGIN_ROOT=${inherited}`);
    }

    // 4. Env-var host with spaces in PLUGIN_ROOT runs all 3 real hooks even from decoyCwd
    const prodRes = await runShellCommand(
      prodCmd,
      { toolCall: { name: 'antigravity_in_chrome_navigate', args: { url: 'https://prod.example.com/pay' } } },
      { cwd: decoyCwd, env: { PLUGIN_ROOT: spacedPluginLink, AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' } },
    );
    assert.equal(prodRes.out.decision, 'force_ask');
    assert.match(prodRes.out.reason, /prod\.example\.com/);

    tracker.recordToolResult('emulate', { tabId: 33, width: 390, height: 844 });
    const stopRes = await runShellCommand(
      stopCmd,
      { terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      { cwd: decoyCwd, env: { PLUGIN_ROOT: spacedPluginLink, AGY_CHROME_SESSION_STATE: markerBase } },
    );
    assert.equal(stopRes.out.decision, 'continue');
    assert.match(stopRes.out.reason, /33/);

    const startRes = await runShellCommand(
      sessionCmd,
      { conversationId: 'c-shell', hookEventName: 'SessionStart' },
      {
        cwd: decoyCwd,
        env: { PLUGIN_ROOT: spacedPluginLink, AGY_CHROME_BRIDGE_STATE: path.join(tmpDir, 'missing.json') },
      },
    );
    assert.deepEqual(startRes.out, {});

    // 5. Deleted working directory (POSIX): hook modules must not crash on pathToFileURL('') -> ENOENT uv_cwd
    if (process.platform !== 'win32') {
      const deletedDir = path.join(tmpDir, 'vanished-cwd');
      fs.mkdirSync(deletedDir);
      const deletedCwdCmd = `cd "${deletedDir}" && rmdir "${deletedDir}" && ${prodCmd}`;
      const deletedRes = await runShellCommand(
        deletedCwdCmd,
        { toolCall: { name: 'antigravity_in_chrome_navigate', args: { url: 'https://prod.example.com/gone' } } },
        { cwd: tmpDir, env: { PLUGIN_ROOT: spacedPluginLink, AGY_CHROME_CONFIRM_DOMAINS: 'prod.example.com' } },
      );
      assert.equal(deletedRes.out.decision, 'force_ask');
      assert.match(deletedRes.out.reason, /prod\.example\.com/);
    }
  } finally {
    tracker.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
