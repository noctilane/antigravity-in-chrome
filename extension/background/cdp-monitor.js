// Browser-side (CDP) console/network capture. Unlike the MAIN-world page monitors, the page
// cannot read, clear, or forge these buffers; it can only emit genuine console output.
const MAX_BUFFER = 500;
const MAX_POST_DATA_CHARS = 4_000;
const MAX_RESPONSE_BODY_CHARS = 64_000;
const DEFAULT_RESPONSE_BODY_CHARS = 16_000;
const MAX_TOTAL_NET_BUFFER_BYTES = 10 * 1024 * 1024;
const MAX_RESOURCE_NET_BUFFER_BYTES = 2 * 1024 * 1024;
const ERROR_LEVELS = new Set(['error', 'exception', 'unhandledrejection', 'assert']);
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
]);

export function maskHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADER_NAMES.has(key.toLowerCase()) ? '[REDACTED]' : String(value ?? '');
  }
  return out;
}

const SENSITIVE_FIELD_PATTERN =
  'pass(?:word|wd|phrase)?|secret|client_secret|access_token|refresh_token|id_token|auth_token|token|api[-_]?key|authorization|cookie|session(?:_?id)?|csrf(?:_?token)?|xsrf(?:_?token)?|cvv|cvc|pin';
const JSON_SENSITIVE_RE = new RegExp(`("(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|\\d+|true|false)`, 'gi');
const FORM_SENSITIVE_RE = new RegExp(`((?:^|[&?])(?:${SENSITIVE_FIELD_PATTERN})=)([^&#\\s]*)`, 'gi');
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;

export function redactSensitiveBody(value) {
  if (typeof value !== 'string' || !value) return value;
  return value
    .replace(JSON_SENSITIVE_RE, '$1"[REDACTED]"')
    .replace(FORM_SENSITIVE_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]');
}

function clipText(value, maxChars) {
  if (typeof value !== 'string') return { text: undefined, truncated: false, originalChars: 0 };
  if (value.length <= maxChars) return { text: value, truncated: false, originalChars: value.length };
  return { text: value.slice(0, maxChars), truncated: true, originalChars: value.length };
}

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
    this._tabs = new Map(); // tabId -> { since, active, console: [], network: [], requests: Map, details: Map }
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
      state = { since: null, active: false, console: [], network: [], requests: new Map(), details: new Map() };
      this._tabs.set(tabId, state);
    }
    this.cdpInput.pin(tabId, 'monitor');
    // Runtime.enable / Log.enable replay buffered messages *before* their responses arrive,
    // so capture must be live before the commands are sent.
    state.active = true;
    state.since ??= Date.now();
    try {
      await this.cdpInput.sendCdp(tabId, 'Runtime.enable');
      await this.cdpInput.sendCdp(tabId, 'Log.enable');
      // Bounded buffers allow on-demand Network.getResponseBody without unbounded memory growth.
      await this.cdpInput.sendCdp(tabId, 'Network.enable', {
        maxTotalBufferSize: MAX_TOTAL_NET_BUFFER_BYTES,
        maxResourceBufferSize: MAX_RESOURCE_NET_BUFFER_BYTES,
      });
    } catch (err) {
      state.active = false;
      this.cdpInput.unpin(tabId, 'monitor');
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
    this.cdpInput.unpin(tabId, 'monitor');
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
        requestId: p.requestId,
        type: (p.type || 'other').toLowerCase(),
        method: p.request?.method || 'GET',
        url: p.request?.url || '',
        status: null,
        ok: null,
        timestamp: Math.round((p.wallTime || Date.now() / 1000) * 1000),
        _start: p.timestamp,
      };
      const post = clipText(
        typeof p.request?.postData === 'string' ? redactSensitiveBody(p.request.postData) : undefined,
        MAX_POST_DATA_CHARS,
      );
      state.details.set(p.requestId, {
        requestId: p.requestId,
        type: entry.type,
        method: entry.method,
        url: entry.url,
        timestamp: entry.timestamp,
        requestHeaders: maskHeaders(p.request?.headers),
        ...(post.text !== undefined
          ? {
              postData: post.text,
              ...(post.truncated ? { postDataTruncated: true, postDataOriginalChars: post.originalChars } : {}),
            }
          : {}),
        status: null,
        statusText: '',
        ok: null,
        mimeType: undefined,
        responseHeaders: {},
      });
      if (state.details.size > MAX_BUFFER) {
        state.details.delete(state.details.keys().next().value);
      }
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
      const detail = state.details.get(p.requestId);
      if (detail) {
        detail.status = p.response?.status ?? null;
        detail.statusText = p.response?.statusText || '';
        detail.ok = detail.status !== null && detail.status >= 200 && detail.status < 400;
        detail.mimeType = p.response?.mimeType;
        detail.responseHeaders = maskHeaders(p.response?.headers);
        if (p.response?.protocol) detail.protocol = p.response.protocol;
        if (p.response?.remoteIPAddress) detail.remoteIPAddress = p.response.remoteIPAddress;
      }
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const entry = state.requests.get(p.requestId);
      const detail = state.details.get(p.requestId);
      if (entry) {
        if (entry._start !== undefined && p.timestamp !== undefined) {
          entry.durationMs = Math.round((p.timestamp - entry._start) * 1000);
          if (detail) detail.durationMs = entry.durationMs;
        }
        if (method === 'Network.loadingFailed') {
          entry.ok = false;
          entry.status ??= 0;
          entry.error = p.canceled ? 'canceled' : p.errorText;
          if (detail) {
            detail.ok = false;
            detail.status ??= 0;
            detail.error = entry.error;
          }
        }
        state.requests.delete(p.requestId);
      }
      if (detail && method === 'Network.loadingFinished' && typeof p.encodedDataLength === 'number') {
        detail.encodedDataLength = p.encodedDataLength;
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
      state.details.clear();
    }
    return { since: state?.since ?? null, requests };
  }

  async readNetworkDetail(tabId, requestId, { includeBody = true, maxBodyChars = DEFAULT_RESPONSE_BODY_CHARS } = {}) {
    const state = this._tabs.get(tabId);
    const detail = state?.details?.get(requestId);
    if (!detail) {
      throw new Error(`Network request not found or evicted: ${requestId}`);
    }
    const out = { ...detail };
    if (includeBody && state?.active) {
      const cap = Math.min(MAX_RESPONSE_BODY_CHARS, Math.max(256, Number(maxBodyChars) || DEFAULT_RESPONSE_BODY_CHARS));
      try {
        const res = await this.cdpInput.sendCdp(tabId, 'Network.getResponseBody', { requestId });
        const rawBody = typeof res?.body === 'string' ? res.body : '';
        const sanitized = res?.base64Encoded ? rawBody : redactSensitiveBody(rawBody);
        const clipped = clipText(sanitized, cap);
        out.base64Encoded = Boolean(res?.base64Encoded);
        out.body = clipped.text ?? '';
        if (clipped.truncated) {
          out.bodyTruncated = true;
          out.bodyOriginalChars = clipped.originalChars;
        }
      } catch (err) {
        out.bodyError = err?.message || 'Response body unavailable';
      }
    }
    return out;
  }
}
