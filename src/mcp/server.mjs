import readline from 'node:readline';

import { MCP_SERVER_INFO, SUPPORTED_MCP_VERSIONS } from '../shared/constants.mjs';
import { ImageCache } from './image-cache.mjs';
import { PlanState } from './plan-state.mjs';
import { executeMcpTool, TOOL_DEFINITIONS } from './tools.mjs';

const SERVER_INSTRUCTIONS = [
  'Antigravity in Chrome connects directly to the user\'s live Chrome browser session via the Antigravity Chrome Extension.',
  '1. Always start with `tabs_context` to discover open tabIds in the Antigravity tab group (it automatically creates a managed tab when empty and never exposes ungrouped tabs).',
  '2. Prefer `read_page` or `find` to obtain semantic `ref_*` IDs and interact via `computer` (with `ref`) or `form_input` rather than guessing pixel coordinates.',
  '3. Use `computer` with `action: "screenshot"` or `"zoom"` when visual layout verification is needed.',
].join('\n');

export class McpServer {
  constructor({ bridgeClient, input = process.stdin, output = process.stdout, imageCache, planState } = {}) {
    this.bridgeClient = bridgeClient;
    this.input = input;
    this.output = output;
    this.imageCache = imageCache ?? new ImageCache();
    this.planState = planState ?? new PlanState();
    this._rl = null;
    this._toolMap = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));
    this._clientCapabilities = {};
    this._nextOutgoingId = 1;
    this._outgoing = new Map();
    this._inFlight = new Map();
    this._rootsCache = null;
  }

  /** Server → client request (e.g. roots/list). */
  _request(method, params = {}, timeoutMs = 3000) {
    const id = `srv_${this._nextOutgoingId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._outgoing.delete(id);
        reject(new Error(`Client did not answer ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this._outgoing.set(id, { resolve, reject, timer });
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async getClientRoots() {
    if (!this._clientCapabilities?.roots) return null;
    if (!this._rootsCache) {
      this._rootsCache = this._request('roots/list').then(
        (res) => (Array.isArray(res?.roots) ? res.roots : []),
        (err) => {
          this._rootsCache = null;
          throw err;
        },
      );
    }
    return this._rootsCache;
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

    // Responses (no method) are never answered, even late ones whose request already timed out.
    if (msg.method === undefined) {
      const entry = this._outgoing.get(msg.id);
      if (entry) {
        this._outgoing.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'Client error'));
        else entry.resolve(msg.result);
      }
      return;
    }

    // JSON-RPC notifications have no id and must not receive a response
    if (msg.id === undefined) {
      if (msg.method === 'notifications/roots/list_changed') this._rootsCache = null;
      if (msg.method === 'notifications/cancelled') {
        const requestId = msg.params?.requestId;
        const controller = requestId !== undefined ? this._inFlight.get(requestId) : null;
        if (controller && !controller.signal.aborted) {
          controller.abort(new Error(msg.params?.reason || 'Cancelled by client'));
        }
      }
      return;
    }

    const controller = new AbortController();
    this._inFlight.set(msg.id, controller);
    try {
      const result = await this._dispatch(msg.method, msg.params || {}, { signal: controller.signal });
      if (!controller.signal.aborted) {
        this._send({ jsonrpc: '2.0', id: msg.id, result });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const code = err.rpcCode ?? -32603;
        this._send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code, message: err.message || 'Internal error' },
        });
      }
    } finally {
      this._inFlight.delete(msg.id);
    }
  }

  async _dispatch(method, params, { signal } = {}) {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        this._clientCapabilities = params?.capabilities || {};
        this._rootsCache = null;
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
          const content = await executeMcpTool(this.bridgeClient, toolName, params?.arguments || {}, {
            getClientRoots: () => this.getClientRoots(),
            imageCache: this.imageCache,
            planState: this.planState,
            signal,
          });
          return { content, isError: false };
        } catch (toolErr) {
          if (signal?.aborted) throw toolErr;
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
    for (const controller of this._inFlight.values()) {
      if (!controller.signal.aborted) {
        controller.abort(new Error('MCP server closing'));
      }
    }
    this._inFlight.clear();
    if (this._rl) {
      this._rl.removeAllListeners();
      this._rl.close();
      this._rl = null;
    }
    this.imageCache?.clear();
    if (this.bridgeClient) {
      await this.bridgeClient.close();
    }
  }
}
