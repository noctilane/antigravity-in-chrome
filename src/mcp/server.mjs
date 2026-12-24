import readline from 'node:readline';

import { MCP_SERVER_INFO, SUPPORTED_MCP_VERSIONS } from '../shared/constants.mjs';
import { ImageCache } from './image-cache.mjs';
import { PlanState } from './plan-state.mjs';
import { SessionStateTracker } from './session-markers.mjs';
import { executeMcpTool, TOOL_DEFINITIONS } from './tools.mjs';
import {
  MCP_APP_MIME,
  augmentToolsForUi,
  buildUiStructuredContent,
  detectUiCapabilities,
  executeUiOnlyTool,
  getUiOnlyToolDefinitions,
  listUiResources,
  readUiResource,
} from './ui-apps.mjs';

const SERVER_INSTRUCTIONS = [
  'Antigravity in Chrome connects directly to the user\'s live Chrome browser session via the Antigravity Chrome Extension.',
  '1. Always start with `tabs_context` to discover open tabIds in the Antigravity tab group (it automatically creates a managed tab when empty and never exposes ungrouped tabs).',
  '2. Prefer `read_page` or `find` to obtain semantic `ref_*` IDs and interact via `computer` (with `ref`) or `form_input` rather than guessing pixel coordinates.',
  '3. Use `computer` with `action: "screenshot"` or `"zoom"` when visual layout verification is needed.',
].join('\n');

export class McpServer {
  constructor({ bridgeClient, input = process.stdin, output = process.stdout, imageCache, planState, sessionState } = {}) {
    this.bridgeClient = bridgeClient;
    this.input = input;
    this.output = output;
    this.imageCache = imageCache ?? new ImageCache();
    this.planState = planState ?? new PlanState();
    this.sessionState = sessionState ?? new SessionStateTracker({ persist: Boolean(process.env.PLUGIN_DATA?.trim()) });
    this._rl = null;
    this._toolMap = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));
    this._clientCapabilities = {};
    this._uiCapabilities = detectUiCapabilities({});
    this._uiOnlyToolNames = new Set();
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
        this._uiCapabilities = detectUiCapabilities(this._clientCapabilities);
        this._uiOnlyToolNames = new Set(getUiOnlyToolDefinitions(this._uiCapabilities).map((t) => t.name));
        this._rootsCache = null;
        const protocolVersion = SUPPORTED_MCP_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_MCP_VERSIONS[0];
        // Pre-warm bridge hub in background so extension can attach immediately
        void this.bridgeClient.ensureHub().catch(() => {});
        const capabilities = {
          tools: { listChanged: false },
          prompts: { listChanged: true },
          resources: { subscribe: false, listChanged: false },
        };
        if (this._uiCapabilities.supportsMcpApps) {
          capabilities.extensions = {
            'io.modelcontextprotocol/ui': {
              mimeTypes: [MCP_APP_MIME],
            },
          };
        }
        return {
          protocolVersion,
          capabilities,
          serverInfo: MCP_SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        };
      }

      case 'ping':
        return {};

      case 'tools/list':
        return { tools: augmentToolsForUi(TOOL_DEFINITIONS, this._uiCapabilities) };

      case 'tools/call': {
        const toolName = params?.name;
        const isUiOnly = Boolean(toolName && this._uiOnlyToolNames.has(toolName));
        if (!toolName || (!this._toolMap.has(toolName) && !isUiOnly)) {
          const err = new Error(`Unknown tool: ${toolName}`);
          err.rpcCode = -32602;
          throw err;
        }
        try {
          if (isUiOnly) {
            const uiRes = await executeUiOnlyTool(toolName, params?.arguments || {}, {
              bridgeClient: this.bridgeClient,
              signal,
            });
            if (uiRes) return uiRes;
          }

          let rawResult;
          const content = await executeMcpTool(this.bridgeClient, toolName, params?.arguments || {}, {
            getClientRoots: () => this.getClientRoots(),
            imageCache: this.imageCache,
            planState: this.planState,
            sessionState: this.sessionState,
            onRawResult: this._uiCapabilities.supportsMcpApps ? (raw) => { rawResult = raw; } : undefined,
            signal,
          });
          this._notifyPromptsAvailable();
          if (this._uiCapabilities.supportsMcpApps && rawResult !== undefined) {
            const structuredContent = buildUiStructuredContent(toolName, params?.arguments || {}, rawResult);
            if (structuredContent !== undefined) {
              return { content, structuredContent, isError: false };
            }
          }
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
        return { resources: this._listResources() };

      case 'resources/read':
        return this._readResource(params?.uri, { signal });

      case 'prompts/list':
        return this._listPrompts({ signal });

      case 'prompts/get':
        return this._getPrompt(params, { signal });

      default: {
        const err = new Error(`Method not found: ${method}`);
        err.rpcCode = -32601;
        throw err;
      }
    }
  }

  _listResources() {
    return [
      {
        uri: 'chrome://status',
        name: 'Chrome Bridge Status',
        description:
          'Live Antigravity in Chrome bridge connectivity, connected Chromium browsers, and transport metadata.',
        mimeType: 'application/json',
      },
      {
        uri: 'chrome://tabs',
        name: 'Managed Antigravity Chrome Tabs',
        description:
          'Open tabs inside the isolated Antigravity tab group (never exposes ungrouped personal tabs).',
        mimeType: 'application/json',
      },
      ...listUiResources(this._uiCapabilities),
    ];
  }

  async _readResource(uri, { signal } = {}) {
    if (typeof uri !== 'string' || !uri.trim()) {
      const err = new Error('resources/read requires a non-empty uri');
      err.rpcCode = -32602;
      throw err;
    }

    if (uri.startsWith('ui://')) {
      const uiResource = readUiResource(uri, this._uiCapabilities);
      if (uiResource) return uiResource;
      const err = new Error(`Unknown resource: ${uri}`);
      err.rpcCode = -32602;
      throw err;
    }

    if (uri === 'chrome://status') {
      let browsers = [];
      let error = null;
      try {
        if (typeof this.bridgeClient?.listBrowsers === 'function') {
          const list = await this.bridgeClient.listBrowsers({ timeoutMs: 2500 });
          if (Array.isArray(list)) browsers = list;
        }
      } catch (err) {
        error = err?.message || String(err);
      }

      const rawState =
        typeof this.bridgeClient?.readExistingState === 'function'
          ? this.bridgeClient.readExistingState()
          : null;
      const hub = rawState
        ? {
            pid: rawState.pid ?? null,
            transport: rawState.ipcSocketPath ? 'ipc' : 'tcp',
            startedAt: rawState.startedAt ?? null,
          }
        : null;

      return {
        contents: [
          {
            uri: 'chrome://status',
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                connected: browsers.length > 0,
                browserCount: browsers.length,
                browsers,
                hub,
                ...(error ? { note: error } : {}),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (uri === 'chrome://tabs') {
      let payload;
      try {
        const res = await this.bridgeClient.callExtension(
          'tabs_context',
          { createIfEmpty: false },
          { timeoutMs: 3000, waitForExtensionMs: 300, autoLaunch: false, signal },
        );
        payload = {
          connected: true,
          ...res,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        payload = {
          connected: false,
          tabs: [],
          note: err?.message || 'Chrome extension is not connected.',
        };
      }
      return {
        contents: [
          {
            uri: 'chrome://tabs',
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }

    const err = new Error(`Unknown resource: ${uri}`);
    err.rpcCode = -32602;
    throw err;
  }

  async _listPrompts({ signal } = {}) {
    try {
      const res = await this.bridgeClient.callExtension(
        'shortcuts_list',
        {},
        { timeoutMs: 2500, waitForExtensionMs: 250, autoLaunch: false, signal },
      );
      const shortcuts = Array.isArray(res?.shortcuts) ? res.shortcuts : [];
      this._promptsListUnavailable = false;
      return {
        prompts: shortcuts
          .filter((s) => s && typeof s.name === 'string' && s.name.trim())
          .map((s) => {
            const cleanName = s.name.trim();
            const preview =
              typeof s.prompt === 'string' && s.prompt.trim()
                ? s.prompt.trim().slice(0, 120)
                : `Run saved Chrome shortcut "${cleanName}"`;
            return {
              name: `shortcut:${cleanName}`,
              description: preview,
              arguments: [
                {
                  name: 'notes',
                  description: 'Optional extra instructions or focus to append to this shortcut.',
                  required: false,
                },
              ],
            };
          }),
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      // The browser was not reachable: remember that this (empty) list is not the real one, so
      // the client is told to ask again once a tool call shows the extension is connected.
      this._promptsListUnavailable = true;
      return { prompts: [] };
    }
  }

  _notifyPromptsAvailable() {
    if (!this._promptsListUnavailable) return;
    this._promptsListUnavailable = false;
    this._send({ jsonrpc: '2.0', method: 'notifications/prompts/list_changed' });
  }

  async _getPrompt(params, { signal } = {}) {
    const rawName = String(params?.name || '').trim();
    if (!rawName.startsWith('shortcut:') || rawName.length <= 'shortcut:'.length) {
      const err = new Error(`Unknown prompt: ${rawName || '(empty)'}`);
      err.rpcCode = -32602;
      throw err;
    }
    const shortcutName = rawName.slice('shortcut:'.length).trim();
    // Reading a prompt is not an agent action: shortcuts_list is read-only in the extension, so
    // it needs no side-panel approval (Ask mode) and is not recorded as browser interaction.
    let res;
    try {
      const listed = await this.bridgeClient.callExtension(
        'shortcuts_list',
        {},
        { timeoutMs: 5000, waitForExtensionMs: 500, autoLaunch: false, signal },
      );
      const shortcuts = Array.isArray(listed?.shortcuts) ? listed.shortcuts : [];
      const needle = shortcutName.toLowerCase();
      const nameOf = (s) => String(s?.name ?? '').trim().toLowerCase();
      res = shortcuts.find((s) => nameOf(s) === needle) || shortcuts.find((s) => nameOf(s).includes(needle));
      if (!res) throw new Error(`Shortcut "${shortcutName}" not found`);
    } catch (err) {
      if (signal?.aborted) throw err;
      const rpcErr = new Error(err?.message || `Prompt "${rawName}" not found`);
      rpcErr.rpcCode = -32602;
      throw rpcErr;
    }

    const basePrompt = String(res?.prompt || '').trim();
    const notes = typeof params?.arguments?.notes === 'string' ? params.arguments.notes.trim() : '';
    const text = notes ? `${basePrompt}\n\nAdditional instructions:\n${notes}` : basePrompt;

    return {
      description: `Saved Chrome shortcut: ${res?.name || shortcutName}`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text,
          },
        },
      ],
    };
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
    this.sessionState?.clear();
    if (this.bridgeClient) {
      await this.bridgeClient.close();
    }
  }
}
