(function initAgyPageMonitors(globalScope) {
  if (globalScope.__agyMonitors) return;

  const MAX_BUFFER = 500;

  function installMonitors(target) {
    const consoleLogs = [];
    const networkLogs = [];

    const pushBounded = (arr, item) => {
      if (arr.length >= MAX_BUFFER) arr.shift();
      arr.push(item);
    };

    const formatArg = (arg) => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    };

    const targetConsole = target.console;
    if (targetConsole) {
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const orig = targetConsole[level];
        if (typeof orig !== 'function') continue;
        targetConsole[level] = function wrappedConsole(...args) {
          pushBounded(consoleLogs, {
            level,
            text: args.map(formatArg).join(' '),
            timestamp: Date.now(),
          });
          return orig.apply(this, args);
        };
      }
    }

    target.addEventListener?.('error', (evt) => {
      pushBounded(consoleLogs, {
        level: 'exception',
        text: evt.message || String(evt.error || 'Uncaught error'),
        source: evt.filename,
        line: evt.lineno,
        timestamp: Date.now(),
      });
    });

    target.addEventListener?.('unhandledrejection', (evt) => {
      pushBounded(consoleLogs, {
        level: 'unhandledrejection',
        text: formatArg(evt.reason),
        timestamp: Date.now(),
      });
    });

    if (typeof target.fetch === 'function') {
      const origFetch = target.fetch;
      target.fetch = async function wrappedFetch(input, init) {
        const started = Date.now();
        const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        const url = typeof input === 'string' ? input : input?.url || String(input);
        try {
          const res = await origFetch.call(this, input, init);
          pushBounded(networkLogs, {
            type: 'fetch',
            method,
            url,
            status: res.status,
            ok: res.ok,
            durationMs: Date.now() - started,
            timestamp: started,
          });
          return res;
        } catch (err) {
          pushBounded(networkLogs, {
            type: 'fetch',
            method,
            url,
            status: 0,
            ok: false,
            error: err?.message || String(err),
            durationMs: Date.now() - started,
            timestamp: started,
          });
          throw err;
        }
      };
    }

    if (typeof target.XMLHttpRequest === 'function') {
      const proto = target.XMLHttpRequest.prototype;
      const origOpen = proto.open;
      const origSend = proto.send;

      proto.open = function wrappedOpen(method, url, ...rest) {
        this.__agyMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
        return origOpen.call(this, method, url, ...rest);
      };

      proto.send = function wrappedSend(...args) {
        const started = Date.now();
        const meta = this.__agyMeta || { method: 'GET', url: '' };
        this.addEventListener?.('loadend', () => {
          pushBounded(networkLogs, {
            type: 'xhr',
            method: meta.method,
            url: meta.url,
            status: this.status,
            ok: this.status >= 200 && this.status < 400,
            durationMs: Date.now() - started,
            timestamp: started,
          });
        });
        return origSend.apply(this, args);
      };
    }

    return {
      readConsole({ pattern, onlyErrors = false, limit = 100, clear = false } = {}) {
        const regex = pattern ? new RegExp(pattern, 'i') : null;
        const filtered = consoleLogs.filter((entry) => {
          if (onlyErrors && !['error', 'exception', 'unhandledrejection'].includes(entry.level)) {
            return false;
          }
          if (regex && !regex.test(entry.text)) return false;
          return true;
        });
        const sliced = filtered.slice(-limit);
        if (clear) consoleLogs.length = 0;
        return { count: sliced.length, messages: sliced };
      },

      readNetwork({ urlPattern, limit = 100, clear = false } = {}) {
        const regex = urlPattern ? new RegExp(urlPattern, 'i') : null;
        const filtered = networkLogs.filter((entry) => !regex || regex.test(entry.url));
        const sliced = filtered.slice(-limit);
        if (clear) networkLogs.length = 0;
        return { count: sliced.length, requests: sliced };
      },
    };
  }

  // Non-writable so the page cannot swap in a fake reader. The buffers remain reachable from
  // page code, so results are labelled untrusted; CDP capture is the trusted source.
  const lock = (name, value) =>
    Object.defineProperty(globalScope, name, { value, writable: false, configurable: false, enumerable: false });
  lock('__agyInstallMonitors', installMonitors);
  lock('__agyMonitors', installMonitors(globalScope));
})(typeof globalThis !== 'undefined' ? globalThis : window);
