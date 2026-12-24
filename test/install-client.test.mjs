import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SUPPORTED_CLIENTS,
  buildClientSnippet,
  getDefaultClientConfigPath,
  installClientConfig,
  mergeJsonMcpConfig,
  mergeTomlMcpConfig,
} from '../scripts/install-client.mjs';

test('install-client generates valid dry-run snippets for all supported MCP clients without writing files', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-client-dry-'));
  try {
    for (const client of SUPPORTED_CLIENTS) {
      const res = installClientConfig(client, {
        homeDir: tmpHome,
        cliPath: '/opt/agy/src/mcp/cli.mjs',
      });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.written, false);
      assert.ok(res.snippet.includes('/opt/agy/src/mcp/cli.mjs'));
      if (res.format === 'json') {
        const parsed = JSON.parse(res.snippet);
        // The installer's own Node binary is pinned: GUI apps do not inherit the shell PATH
        assert.equal(parsed.mcpServers.antigravity_in_chrome.command, process.execPath);
      } else {
        assert.match(res.snippet, /^\[mcp_servers\.antigravity_in_chrome\]/m);
      }
      if (res.targetPath) {
        assert.equal(fs.existsSync(res.targetPath), false);
      }
    }

    const claudeCode = buildClientSnippet('claude-code', {
      homeDir: tmpHome,
      cliPath: '/opt/agy/src/mcp/cli.mjs',
      uploadRoots: '/work/proj',
    });
    assert.match(claudeCode.cliCommand, /claude mcp add --transport stdio -e AGY_CHROME_UPLOAD_ROOTS="\/work\/proj"/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('getDefaultClientConfigPath resolves OS-specific Claude Desktop paths', () => {
  assert.equal(
    getDefaultClientConfigPath('claude-desktop', { homeDir: '/Users/dev', platform: 'darwin' }),
    path.join('/Users/dev', 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
  );
  assert.equal(
    getDefaultClientConfigPath('claude-desktop', {
      homeDir: 'C:\\Users\\dev',
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
    }),
    path.join('C:\\Users\\dev\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'),
  );
  assert.equal(
    getDefaultClientConfigPath('claude-desktop', { homeDir: '/home/dev', platform: 'linux' }),
    path.join('/home/dev', '.config', 'Claude', 'claude_desktop_config.json'),
  );
});

test('installClientConfig safely merges JSON configs with backup, preserves other servers, and uninstalls cleanly', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-client-json-'));
  try {
    const cursorPath = path.join(tmpHome, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
    fs.writeFileSync(
      cursorPath,
      JSON.stringify(
        {
          theme: 'dark',
          mcpServers: { existing_tool: { command: 'python3', args: ['srv.py'] } },
        },
        null,
        2,
      ),
    );

    const writeRes = installClientConfig('cursor', {
      write: true,
      homeDir: tmpHome,
      cliPath: '/repo/src/mcp/cli.mjs',
      uploadRoots: '/workspace/app',
    });
    assert.equal(writeRes.written, true);
    assert.equal(writeRes.backupPath, `${cursorPath}.bak`);
    assert.ok(fs.existsSync(writeRes.backupPath));

    const merged = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    assert.equal(merged.theme, 'dark');
    assert.deepEqual(merged.mcpServers.existing_tool, { command: 'python3', args: ['srv.py'] });
    assert.deepEqual(merged.mcpServers.antigravity_in_chrome, {
      command: process.execPath,
      args: ['/repo/src/mcp/cli.mjs'],
      env: { AGY_CHROME_UPLOAD_ROOTS: '/workspace/app' },
    });

    const removeRes = installClientConfig('cursor', {
      write: true,
      uninstall: true,
      homeDir: tmpHome,
    });
    assert.equal(removeRes.uninstalled, true);
    const afterRemove = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    assert.equal(afterRemove.mcpServers.antigravity_in_chrome, undefined);
    assert.deepEqual(afterRemove.mcpServers.existing_tool, { command: 'python3', args: ['srv.py'] });

    // Refuses to corrupt invalid JSON
    assert.throws(() => mergeJsonMcpConfig('{ broken json', 'antigravity_in_chrome', { command: 'node', args: [] }), /invalid/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('installClientConfig safely merges and uninstalls Codex TOML configs without touching other sections', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-client-toml-'));
  try {
    const codexPath = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.writeFileSync(
      codexPath,
      [
        'model = "gpt-5-codex"',
        '',
        '[mcp_servers.other]',
        'command = "npx"',
        'args = ["-y", "other-mcp"]',
        '',
      ].join('\n'),
    );

    installClientConfig('codex', {
      write: true,
      homeDir: tmpHome,
      cliPath: 'C:\\repo\\src\\mcp\\cli.mjs',
      uploadRoots: 'C:\\work',
    });

    const first = fs.readFileSync(codexPath, 'utf8');
    assert.match(first, /model = "gpt-5-codex"/);
    assert.match(first, /\[mcp_servers\.other\]/);
    assert.match(first, /\[mcp_servers\.antigravity_in_chrome\]/);
    assert.match(first, /C:\\\\repo\\\\src\\\\mcp\\\\cli\.mjs/);
    assert.match(first, /\[mcp_servers\.antigravity_in_chrome\.env\]/);
    assert.match(first, /AGY_CHROME_UPLOAD_ROOTS = "C:\\\\work"/);

    // Repeat write replaces in place instead of duplicating section
    installClientConfig('codex', {
      write: true,
      homeDir: tmpHome,
      cliPath: '/repo/src/mcp/cli.mjs',
    });
    const second = fs.readFileSync(codexPath, 'utf8');
    assert.equal((second.match(/\[mcp_servers\.antigravity_in_chrome\]/g) || []).length, 1);
    assert.ok(!second.includes('AGY_CHROME_UPLOAD_ROOTS'));

    // Uninstall removes only our section
    const removed = mergeTomlMcpConfig(second, 'antigravity_in_chrome', null, { remove: true });
    assert.ok(!removed.includes('antigravity_in_chrome'));
    assert.match(removed, /\[mcp_servers\.other\]/);
    assert.match(removed, /model = "gpt-5-codex"/);

    // generic requires --config when --write is set
    assert.throws(() => installClientConfig('generic', { write: true, homeDir: tmpHome }), /Pass --config/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
