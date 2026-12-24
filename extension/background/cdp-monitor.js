// Browser-side (CDP) console/network capture. Unlike the MAIN-world page monitors, the page
// cannot read, clear, or forge these buffers; it can only emit genuine console output.
const MAX_BUFFER = 500;
const ERROR_LEVELS = new Set(['error', 'exception', 'unhandledrejection', 'assert']);

const CONSOLE_TYPE_TO_LEVEL = {
  log: 'log',
  info: 'info',
  warning: 'warn',
  error: 'error',
  debug: 'debug',
  assert: 'assert',
  trace: 'debug',
};

function pushBounded(arr, item) {
  if (arr.length >= MAX_BUFFER) arr.shift();
  arr.push(item);
}

function formatRemoteObject(obj) {
  if (!obj) return '';
  if (obj.type === 'string') return obj.value;
  if (obj.unserializableValue) return obj.unserializableValue;
  if ('value' in obj) {
    try {
      return JSON.stringify(obj.value);
    } catch {
      return String(obj.value);
    }
  }
  return obj.description || obj.type || '';
}

function safeRegex(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
}

export class CdpMonitor {
  constructor({ chromeApi, cdpInput }) {
    this.chrome = chromeApi;
    this.cdpInput = cdpInput;
    this._tabs = new Map(); // tabId -> { since, active, console: [], network: [], requests: Map }
    this._ensuring = new Map(); // tabId -> in-flight ensure() promise

    this.chrome.debugger?.onEvent?.addListener?.((source, method, params) => {
      if (source?.tabId !== undefined) this._onEvent(source.tabId, method, params || {});
    });
    this.chrome.debugger?.onDetach?.addListener?.((source) => {
      const state = this._tabs.get(source?.tabId);
      if (state) state.active = false;
    });
    this.chrome.tabs?.onRemoved?.addListener?.((tabId) => this._tabs.delete(tabId));
  }

  isMonitoring(tabId) {
    return Boolean(this._tabs.get(tabId)?.active);
  }

  getInFlightCount(tabId) {
    return this._tabs.get(tabId)?.requests?.size ?? 0;
  }

  /** Attaches the debugger (kept attached while monitoring) and enables capture domains. */
  ensure(tabId) {
    if (this._tabs.get(tabId)?.active) return Promise.resolve(this._tabs.get(tabId));
    if (!this._ensuring.has(tabId)) {
      const p = this._enable(tabId).finally(() => this._ensuring.delete(tabId));
      this._ensuring.set(tabId, p);
    }
    return this._ensuring.get(tabId);
  }

  async _enable(tabId) {
    let state = this._tabs.get(tabId);
    if (!state) {
      state = { since: null, active: false, console: [], network: [], requests: new Map() };
      this._tabs.set(tabId, state);
    }
    this.cdpInput.pin(tabId);
    // Runtime.enable / Log.enable replay buffered messages *before* their responses arrive,
    // so capture must be live before the commands are sent.
    state.active = true;
    state.since ??= Date.now();
    try {
      await this.cdpInput.sendCdp(tabId, 'Runtime.enable');
      await this.cdpInput.sendCdp(tabId, 'Log.enable');
      // 0-byte buffers: metadata events only, no response bodies retained.
      await this.cdpInput.sendCdp(tabId, 'Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
    } catch (err) {
      state.active = false;
      this.cdpInput.unpin(tabId);
      throw err;
    }
    return state;
  }

  stopAll() {
    for (const tabId of this._tabs.keys()) void this.stop(tabId);
  }

  async stop(tabId) {
    const state = this._tabs.get(tabId);
    if (state) state.active = false;
    this.cdpInput.unpin(tabId);
  }

  _onEvent(tabId, method, p) {
    const state = this._tabs.get(tabId);
    if (!state?.active) return;

    if (method === 'Runtime.consoleAPICalled') {
      pushBounded(state.console, {
        level: CONSOLE_TYPE_TO_LEVEL[p.type] || p.type || 'log',
        text: (p.args || []).map(formatRemoteObject).join(' '),
        source: p.stackTrace?.callFrames?.[0]?.url,
        line: p.stackTrace?.callFrames?.[0]?.lineNumber,
        timestamp: Math.round(p.timestamp || Date.now()),
      });
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      pushBounded(state.console, {
        level: 'exception',
        text: d.exception?.description || d.text || 'Uncaught exception',
        source: d.url,
        line: d.lineNumber,
        timestamp: Math.round(p.timestamp || Date.now()),
      });
    } else if (method === 'Log.entryAdded') {
      const e = p.entry || {};
      pushBounded(state.console, {
        level: e.level === 'warning' ? 'warn' : e.level === 'verbose' ? 'debug' : e.level || 'info',
        text: e.text || '',
        source: e.url,
        category: e.source,
        timestamp: Math.round(e.timestamp || Date.now()),
      });
    } else if (method === 'Network.requestWillBeSent') {
      const entry = {
        type: (p.type || 'other').toLowerCase(),
        method: p.request?.method || 'GET',
        url: p.request?.url || '',
        status: null,
        ok: null,
        timestamp: Math.round((p.wallTime || Date.now() / 1000) * 1000),
        _start: p.timestamp,
      };
      state.requests.set(p.requestId, entry);
      // Long-lived/never-finished requests (SSE, websockets) must not grow the map forever.
      if (state.requests.size > MAX_BUFFER) {
        state.requests.delete(state.requests.keys().next().value);
      }
      pushBounded(state.network, entry);
    } else if (method === 'Network.responseReceived') {
      const entry = state.requests.get(p.requestId);
      if (entry) {
        entry.status = p.response?.status ?? null;
        entry.ok = entry.status !== null && entry.status >= 200 && entry.status < 400;
        entry.mimeType = p.response?.mimeType;
      }
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const entry = state.requests.get(p.requestId);
      if (entry) {
        if (entry._start !== undefined && p.timestamp !== undefined) {
          entry.durationMs = Math.round((p.timestamp - entry._start) * 1000);
        }
        if (method === 'Network.loadingFailed') {
          entry.ok = false;
          entry.status ??= 0;
          entry.error = p.canceled ? 'canceled' : p.errorText;
        }
        state.requests.delete(p.requestId);
      }
    }
  }

  readConsole(tabId, { pattern, onlyErrors = false, limit = 100, clear = false } = {}) {
    const state = this._tabs.get(tabId);
    const regex = safeRegex(pattern);
    const all = state?.console ?? [];
    const filtered = all.filter(
      (m) => (!onlyErrors || ERROR_LEVELS.has(m.level)) && (!regex || regex.test(m.text)),
    );
    const n = Number(limit);
    const messages = Number.isFinite(n) && n <= 0 ? [] : filtered.slice(-(Number.isFinite(n) ? n : 100));
    if (clear && state) state.console.length = 0;
    return { since: state?.since ?? null, messages };
  }

  readNetwork(tabId, { urlPattern, limit = 100, clear = false } = {}) {
    const state = this._tabs.get(tabId);
    const regex = safeRegex(urlPattern);
    const filtered = (state?.network ?? []).filter((r) => !regex || regex.test(r.url));
    const n = Number(limit);
    const sliced = Number.isFinite(n) && n <= 0 ? [] : filtered.slice(-(Number.isFinite(n) ? n : 100));
    const requests = sliced.map(({ _start, ...rest }) => rest);
    if (clear && state) {
      state.network.length = 0;
      state.requests.clear();
    }
    return { since: state?.since ?? null, requests };
  }
}
