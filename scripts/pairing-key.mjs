#!/usr/bin/env node
// Prints (or rotates) the pairing key the Chrome extension needs for the WebSocket fallback.
import { getDefaultBridgePaths } from '../src/bridge/hub.mjs';
import { loadOrCreatePairingKey } from '../src/shared/bridge-auth.mjs';

const rotate = process.argv.includes('--rotate');
const { pairingKeyPath } = getDefaultBridgePaths();
const key = loadOrCreatePairingKey(pairingKeyPath, { rotate });
process.stdout.write(`${key}\n`);
process.stderr.write(
  `${rotate ? 'Rotated' : 'Pairing key'} (${pairingKeyPath}). Paste it into the Antigravity Side Panel → Bridge Pairing.` +
    (rotate ? ' Restart running MCP servers so the hub reloads it.' : '') +
    '\n',
);
