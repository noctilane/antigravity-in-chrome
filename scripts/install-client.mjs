#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CLI_PATH = path.join(REPO_ROOT, 'src', 'mcp', 'cli.mjs');
const DEFAULT_SERVER_NAME = 'antigravity_in_chrome';

export const SUPPORTED_CLIENTS = [
  'antigravity',
  'claude-code',
  'claude-desktop',
  'cursor',
  'codex',
  'windsurf',
  'generic',
];

function normalizeServerName(name) {
  const clean = String(name || DEFAULT_SERVER_NAME).trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(clean)) {
    throw new Error(`Invalid MCP server name "${clean}". Use only letters, digits, underscores, and hyphens.`);
  }
  return clean;
}

export function getDefaultClientConfigPath(
  client,
  { homeDir = os.homedir(), platform = process.platform, env = process.env } = {},
) {
  switch (client) {
    case 'antigravity':
      return path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
    case 'claude-code':
      return path.join(homeDir, '.claude.json');
    case 'claude-desktop': {
      if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'win32') {
        const appData = env?.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
        return path.join(appData, 'Claude', 'claude_desktop_config.json');
      }
      return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
    }
    case 'cursor':
      return path.join(homeDir, '.cursor', 'mcp.json');
    case 'codex':
      return path.join(homeDir, '.codex', 'config.toml');
    case 'windsurf':
      return path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    case 'generic':
      return null;
    default:
      throw new Error(
        `Unsupported client "${client}". Supported clients: ${SUPPORTED_CLIENTS.join(', ')}`,
      );
  }
}

function escapeTomlString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// The Node binary running this installer is pinned (as install:host and install:sidecar do):
// apps started from the Dock or Start menu do not inherit the shell PATH, so a bare `node`
// fails there when Node comes from nvm, fnm, asdf or Homebrew.
function buildServerEntry({ cliPath = DEFAULT_CLI_PATH, uploadRoots = '', nodePath = process.execPath } = {}) {
  const entry = {
    command: nodePath || 'node',
    args: [cliPath],
  };
  const trimmedRoots = String(uploadRoots || '').trim();
  if (trimmedRoots) {
    entry.env = {
      AGY_CHROME_UPLOAD_ROOTS: trimmedRoots,
    };
  }
  return entry;
}

export function mergeJsonMcpConfig(existingContent, serverName, entry, { remove = false } = {}) {
  const cleanName = normalizeServerName(serverName);
  let parsed = {};
  const trimmed = String(existingContent || '').trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Existing JSON config is invalid and cannot be safely merged: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Existing JSON config root must be a JSON object.');
    }
  }

  const next = { ...parsed };
  const servers =
    next.mcpServers && typeof next.mcpServers === 'object' && !Array.isArray(next.mcpServers)
      ? { ...next.mcpServers }
      : {};

  if (remove) {
    delete servers[cleanName];
  } else {
    servers[cleanName] = entry;
  }
  next.mcpServers = servers;
  return JSON.stringify(next, null, 2) + '\n';
}

function formatTomlSection(serverName, entry) {
  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${entry.args.map((a) => `"${escapeTomlString(a)}"`).join(', ')}]`,
  ];
  if (entry.env && Object.keys(entry.env).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${serverName}.env]`);
    for (const [k, v] of Object.entries(entry.env)) {
      lines.push(`${k} = "${escapeTomlString(v)}"`);
    }
  }
  return lines.join('\n');
}

const TOML_KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"[^"\n]*"|'[^'\n]*')`;
// `[table]` or `[[array.of.tables]]`, optionally followed by a comment.
const TOML_HEADER_RE = new RegExp(
  String.raw`^\s*(\[\[|\[)\s*(${TOML_KEY_PART}(?:\s*\.\s*${TOML_KEY_PART})*)\s*(\]\]|\])\s*(?:#.*)?$`,
);
const TOML_KEY_PART_RE = new RegExp(TOML_KEY_PART, 'g');

/** Key path of a table header line (`[a."b".c] # note` -> ['a','b','c']), or null for any other line. */
function parseTomlHeader(line) {
  const m = TOML_HEADER_RE.exec(line);
  if (!m || (m[1] === '[[') !== (m[3] === ']]')) return null;
  return m[2].match(TOML_KEY_PART_RE).map((part) => (/^["']/.test(part) ? part.slice(1, -1) : part));
}

/**
 * Tracks whether the next line starts inside a multi-line string or array, where a line that
 * looks like `[x]` is a value and not a table header.
 */
function scanTomlLine(line, state) {
  let i = 0;
  while (i < line.length) {
    if (state.multi) {
      const end = line.indexOf(state.multi, i);
      if (end === -1) return;
      i = end + 3;
      state.multi = null;
      continue;
    }
    const ch = line[i];
    if (ch === '#') return;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multi = line.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < line.length && line[i] !== ch) {
        if (ch === '"' && line[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '[') state.depth += 1;
    else if (ch === ']') state.depth = Math.max(0, state.depth - 1);
    i += 1;
  }
}

export function mergeTomlMcpConfig(existingContent, serverName, entry, { remove = false } = {}) {
  const cleanName = normalizeServerName(serverName);
  const raw = String(existingContent || '');
  const lines = raw ? raw.replace(/\r\n/g, '\n').split('\n') : [];

  const isOwnTable = (keyPath) =>
    keyPath[0] === 'mcp_servers' &&
    keyPath[1] === cleanName &&
    (keyPath.length === 2 || (keyPath.length === 3 && keyPath[2] === 'env'));
  const namePattern = `(?:${cleanName}|"${cleanName}"|'${cleanName}')`;
  const inlineInServers = new RegExp(String.raw`^\s*${namePattern}\s*(?:=|\.)`);
  const inlineAtRoot = new RegExp(String.raw`^\s*mcp_servers\s*(?:=|\.\s*${namePattern}\s*(?:=|\.))`);

  const kept = [];
  let skipping = false;
  let section = []; // key path of the table the current line belongs to ([] = top of file)
  const state = { multi: null, depth: 0 };
  for (const line of lines) {
    const insideValue = Boolean(state.multi) || state.depth > 0;
    const header = insideValue ? null : parseTomlHeader(line);
    if (header) {
      section = header;
      skipping = isOwnTable(header);
      if (skipping) continue;
    } else {
      if (!insideValue && !skipping) {
        const inline =
          (section.length === 0 && inlineAtRoot.test(line)) ||
          (section.length === 1 && section[0] === 'mcp_servers' && inlineInServers.test(line));
        if (inline) {
          // A table header for the same server would be a duplicate definition, and an inline
          // table cannot be extended: writing would leave a file the client rejects.
          throw new Error(
            `Existing TOML config defines mcp_servers or mcp_servers.${cleanName} inline ("${line.trim().slice(0, 60)}"). ` +
              `Replace it with a [mcp_servers.${cleanName}] table (or remove it) and run this again.`,
          );
        }
      }
      scanTomlLine(line, state);
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === '') {
    kept.pop();
  }

  if (!remove) {
    if (kept.length > 0) kept.push('');
    kept.push(formatTomlSection(cleanName, entry));
  }

  return kept.length > 0 ? kept.join('\n') + '\n' : '';
}

export function buildClientSnippet(
  client,
  {
    cliPath = DEFAULT_CLI_PATH,
    serverName = DEFAULT_SERVER_NAME,
    uploadRoots = '',
    homeDir = os.homedir(),
    platform = process.platform,
    env = process.env,
    nodePath = process.execPath,
  } = {},
) {
  if (!SUPPORTED_CLIENTS.includes(client)) {
    throw new Error(
      `Unsupported client "${client}". Supported clients: ${SUPPORTED_CLIENTS.join(', ')}`,
    );
  }
  const cleanName = normalizeServerName(serverName);
  const entry = buildServerEntry({ cliPath, uploadRoots, nodePath });
  const configPath = getDefaultClientConfigPath(client, { homeDir, platform, env });
  const format = client === 'codex' ? 'toml' : 'json';

  const snippet =
    format === 'toml'
      ? formatTomlSection(cleanName, entry)
      : JSON.stringify({ mcpServers: { [cleanName]: entry } }, null, 2);

  const notes = [];
  let cliCommand = null;

  if (client === 'antigravity') {
    notes.push(
      'Recommended for Antigravity: run `npm run install:plugin` to enable the full native plugin (subagents, hooks, eager/lazy tools, skills, and MCP Apps) instead of standalone MCP config.',
    );
  }
  if (client === 'claude-code') {
    const envFlag = uploadRoots ? ` -e AGY_CHROME_UPLOAD_ROOTS="${uploadRoots}"` : '';
    cliCommand = `claude mcp add --transport stdio${envFlag} ${cleanName} -- "${entry.command}" "${cliPath}"`;
    notes.push(`Quick CLI command: ${cliCommand}`);
  }
  if (client === 'claude-desktop' || client === 'codex' || client === 'windsurf' || client === 'generic') {
    if (!uploadRoots) {
      notes.push(
        'Tip: if this client does not support MCP roots/list, pass `--upload-roots /path/to/workspace` (or set AGY_CHROME_UPLOAD_ROOTS) so upload_image, downloads(copy_to_workspace), and save_to_disk know which directory is allowed.',
      );
    }
  }
  notes.push('Also run `npm run install:host` once so Chrome can launch the local Native Messaging bridge.');

  return {
    client,
    serverName: cleanName,
    format,
    configPath,
    entry,
    snippet,
    cliCommand,
    notes,
  };
}

export function installClientConfig(
  client,
  {
    write = false,
    uninstall = false,
    configPath: customConfigPath = null,
    cliPath = DEFAULT_CLI_PATH,
    serverName = DEFAULT_SERVER_NAME,
    uploadRoots = '',
    homeDir = os.homedir(),
    platform = process.platform,
    env = process.env,
    nodePath = process.execPath,
  } = {},
) {
  const info = buildClientSnippet(client, {
    cliPath,
    serverName,
    uploadRoots,
    homeDir,
    platform,
    env,
    nodePath,
  });
  const targetPath = customConfigPath || info.configPath;

  if (!write) {
    return {
      ...info,
      targetPath,
      mode: 'dry-run',
      written: false,
      uninstalled: false,
    };
  }

  if (!targetPath) {
    throw new Error(`Client "${client}" has no default config path. Pass --config <path> to write.`);
  }

  const existed = fs.existsSync(targetPath);
  const existing = existed ? fs.readFileSync(targetPath, 'utf8') : '';
  const updated =
    info.format === 'toml'
      ? mergeTomlMcpConfig(existing, info.serverName, info.entry, { remove: uninstall })
      : mergeJsonMcpConfig(existing, info.serverName, info.entry, { remove: uninstall });

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let backupPath = null;
  if (existed) {
    backupPath = `${targetPath}.bak`;
    fs.copyFileSync(targetPath, backupPath);
  }
  fs.writeFileSync(targetPath, updated, 'utf8');

  return {
    ...info,
    targetPath,
    backupPath,
    mode: uninstall ? 'uninstall' : 'write',
    written: !uninstall,
    uninstalled: uninstall,
  };
}

function parseCliArgs(argv) {
  const opts = {
    client: null,
    write: false,
    uninstall: false,
    configPath: null,
    uploadRoots: '',
    serverName: DEFAULT_SERVER_NAME,
    json: false,
    list: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write') {
      opts.write = true;
    } else if (arg === '--uninstall') {
      opts.uninstall = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--client' || arg === '--target') {
      opts.client = argv[++i] || null;
    } else if (arg === '--config') {
      opts.configPath = argv[++i] || null;
    } else if (arg === '--upload-roots') {
      opts.uploadRoots = argv[++i] || '';
    } else if (arg === '--server-name') {
      opts.serverName = argv[++i] || DEFAULT_SERVER_NAME;
    } else if (!arg.startsWith('-') && !opts.client) {
      opts.client = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: npm run install:client -- <client> [options]

Supported clients:
  ${SUPPORTED_CLIENTS.join(', ')}

Options:
  --write                 Merge configuration into the client's config file (creates .bak backup).
                          Without --write, prints a dry-run snippet without modifying files.
  --uninstall             Remove the MCP server entry (combine with --write to modify file).
  --config <path>         Override the target config file path.
  --upload-roots <paths>  Set AGY_CHROME_UPLOAD_ROOTS for clients without MCP roots/list.
  --server-name <name>    Custom MCP server key (default: ${DEFAULT_SERVER_NAME}).
  --json                  Output machine-readable JSON.
  --list                  List supported client targets and default config paths.
  -h, --help              Show this help message.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    if (opts.list || !opts.client) {
      const listing = SUPPORTED_CLIENTS.map((c) => ({
        client: c,
        defaultConfigPath: getDefaultClientConfigPath(c),
      }));
      if (opts.json) {
        console.log(JSON.stringify({ clients: listing }, null, 2));
      } else {
        printUsage();
        console.log('\nDefault config paths on this machine:');
        for (const item of listing) {
          console.log(`  - ${item.client}: ${item.defaultConfigPath || '(pass --config <path>)'}`);
        }
      }
      process.exit(0);
    }

    const res = installClientConfig(opts.client, {
      write: opts.write,
      uninstall: opts.uninstall,
      configPath: opts.configPath,
      uploadRoots: opts.uploadRoots,
      serverName: opts.serverName,
    });

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const header =
        res.mode === 'dry-run'
          ? `[dry-run] MCP configuration for ${res.client}`
          : res.uninstalled
            ? `[removed] Removed ${res.serverName} from ${res.targetPath}`
            : `[written] Merged ${res.serverName} into ${res.targetPath}`;
      console.log(header);
      if (res.targetPath) {
        console.log(`Target file: ${res.targetPath}`);
      }
      if (res.backupPath) {
        console.log(`Backup saved: ${res.backupPath}`);
      }
      console.log('\nConfiguration snippet:\n');
      console.log(res.snippet);
      if (res.notes.length > 0) {
        console.log('\nNotes:');
        for (const note of res.notes) {
          console.log(`- ${note}`);
        }
      }
      if (res.mode === 'dry-run' && res.targetPath) {
        console.log(`\nRe-run with --write to apply automatically.`);
      }
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
