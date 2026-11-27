import readline from 'node:readline';

import { MCP_SERVER_INFO, SUPPORTED_MCP_VERSIONS } from '../shared/constants.mjs';
import { executeMcpTool, TOOL_DEFINITIONS } from './tools.mjs';

const SERVER_INSTRUCTIONS = [
  'Antigravity in Chrome connects directly to the user\'s live Chrome browser session via the Antigravity Chrome Extension.',
  '1. Always start with `tabs_context` (with `createIfEmpty: true` if needed) to discover open tabIds in the Antigravity tab group.',
  '2. Prefer `read_page` or `find` to obtain semantic `ref_*` IDs and interact via `computer` (with `ref`) or `form_input` rather than guessing pixel coordinates.',
  '3. Use `computer` with `action: "screenshot"` or `"zoom"` when visual layout verification is needed.',
].join('\n');

export class McpServer {
  constructor({ bridgeClient, input = process.stdin, output = process.stdout } = {}) {
    this.bridgeClient = bridgeClient;
    this.input = input;
    this.output = output;
    this._rl = null;
    this._toolMap = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));
  }

  start() {
    this._rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    this._rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this._handleRawLine(trimmed);
    });
    this._rl.on('close', () => {
      void this.close();
    });
    return this;
  }

  _send(payload) {
    this.output.write(JSON.stringify(payload) + '\n');
  }

  async _handleRawLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this._send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    // JSON-RPC notifications have no id and must not receive a response
    if (msg.id === undefined) {
      return;
    }

    try {
      const result = await this._dispatch(msg.method, msg.params || {});
      this._send({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      const code = err.rpcCode ?? -32603;
      this._send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code, message: err.message || 'Internal error' },
      });
    }
  }

  async _dispatch(method, params) {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_MCP_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_MCP_VERSIONS[0];
        // Pre-warm bridge hub in background so extension can attach immediately
        void this.bridgeClient.ensureHub().catch(() => {});
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        };
      }

      case 'ping':
        return {};

      case 'tools/list':
        return { tools: TOOL_DEFINITIONS };

      case 'tools/call': {
        const toolName = params?.name;
        if (!toolName || !this._toolMap.has(toolName)) {
          const err = new Error(`Unknown tool: ${toolName}`);
          err.rpcCode = -32602;
          throw err;
        }
        try {
          const content = await executeMcpTool(this.bridgeClient, toolName, params?.arguments || {});
          return { content, isError: false };
        } catch (toolErr) {
          return {
            content: [{ type: 'text', text: `Error: ${toolErr.message || String(toolErr)}` }],
            isError: true,
          };
        }
      }

      case 'resources/list':
        return { resources: [] };

      case 'prompts/list':
        return { prompts: [] };

      default: {
        const err = new Error(`Method not found: ${method}`);
        err.rpcCode = -32601;
        throw err;
      }
    }
  }

  async close() {
    if (this._rl) {
      this._rl.removeAllListeners();
      this._rl.close();
      this._rl = null;
    }
    if (this.bridgeClient) {
      await this.bridgeClient.close();
    }
  }
}
