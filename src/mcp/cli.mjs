#!/usr/bin/env node
import { BridgeClient } from '../bridge/client.mjs';
import { McpServer } from './server.mjs';
import { SessionStateTracker } from './session-markers.mjs';

const autoLaunchBrowser = !['0', 'false', 'no'].includes(
  String(process.env.AGY_CHROME_AUTO_LAUNCH || '').toLowerCase(),
);
const bridgeClient = new BridgeClient({ unref: true, autoLaunchBrowser });
const sessionState = new SessionStateTracker({ persist: true });
const mcpServer = new McpServer({ bridgeClient, sessionState }).start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    await mcpServer.close();
    process.exit(0);
  });
}
