#!/usr/bin/env node
import { BridgeClient } from '../bridge/client.mjs';
import { McpServer } from './server.mjs';

const autoLaunchBrowser = !['0', 'false', 'no'].includes(
  String(process.env.AGY_CHROME_AUTO_LAUNCH || '').toLowerCase(),
);
const bridgeClient = new BridgeClient({ unref: true, autoLaunchBrowser });
const mcpServer = new McpServer({ bridgeClient }).start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    await mcpServer.close();
    process.exit(0);
  });
}
