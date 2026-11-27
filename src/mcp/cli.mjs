#!/usr/bin/env node
import { BridgeClient } from '../bridge/client.mjs';
import { McpServer } from './server.mjs';

const bridgeClient = new BridgeClient({ unref: true });
const mcpServer = new McpServer({ bridgeClient }).start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    await mcpServer.close();
    process.exit(0);
  });
}
