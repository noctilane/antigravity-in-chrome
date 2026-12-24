import vm from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';

const { code = '', toolNames = [] } = workerData || {};

let nextCallId = 1;
const pendingCalls = new Map();

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'tool_result') return;
  const entry = pendingCalls.get(msg.callId);
  if (!entry) return;
  pendingCalls.delete(msg.callId);
  if (msg.ok) {
    entry.onOk(String(msg.json ?? 'null'));
  } else {
    entry.onErr(String(msg.error ?? 'Tool execution failed'));
  }
});

// Null-prototype trampoline: exposes no outer Object/Function prototype chain to the VM realm,
// and exchanges only primitive strings with the host port.
const rawInvoke = Object.setPrototypeOf((toolName, argsJson, onOk, onErr) => {
  try {
    const callId = nextCallId++;
    pendingCalls.set(callId, { onOk, onErr });
    parentPort.postMessage({
      type: 'tool_call',
      callId,
      toolName: String(toolName),
      argsJson: String(argsJson ?? '{}'),
    });
  } catch (err) {
    onErr(String(err?.message || 'Tool dispatch failed'));
  }
}, null);

const rawSleep = Object.setPrototypeOf((ms, onDone) => {
  try {
    const delay = Math.min(30_000, Math.max(0, Number(ms) || 0));
    const timer = setTimeout(() => onDone(), delay);
    timer.unref?.();
  } catch {
    onDone();
  }
}, null);

const logs = [];
const MAX_LOGS = 50;
const MAX_LOG_CHARS = 1000;

const rawLog = Object.setPrototypeOf((level, text) => {
  try {
    if (logs.length >= MAX_LOGS) return;
    const str = String(text ?? '');
    logs.push({
      level: String(level),
      text: str.length > MAX_LOG_CHARS ? `${str.slice(0, MAX_LOG_CHARS)}…` : str,
    });
  } catch {
    // ignore logging error
  }
}, null);

const sandbox = Object.create(null);
sandbox.__rawInvoke = rawInvoke;
sandbox.__rawSleep = rawSleep;
sandbox.__rawLog = rawLog;
sandbox.__toolNames = JSON.stringify(toolNames);

const context = vm.createContext(sandbox, {
  name: 'antigravity-code-mode',
  codeGeneration: {
    strings: false,
    wasm: false,
  },
});

const bootstrapScript = new vm.Script(
  `(() => {
    'use strict';
    const invoke = globalThis.__rawInvoke;
    const hostSleep = globalThis.__rawSleep;
    const hostLog = globalThis.__rawLog;
    const names = JSON.parse(globalThis.__toolNames);
    delete globalThis.__rawInvoke;
    delete globalThis.__rawSleep;
    delete globalThis.__rawLog;
    delete globalThis.__toolNames;

    const formatArg = (v) => {
      if (typeof v === 'string') return v;
      try {
        return JSON.stringify(v);
      } catch {
        return String(v);
      }
    };

    const consoleObj = Object.freeze({
      log: (...args) => hostLog('log', args.map(formatArg).join(' ')),
      info: (...args) => hostLog('info', args.map(formatArg).join(' ')),
      warn: (...args) => hostLog('warn', args.map(formatArg).join(' ')),
      error: (...args) => hostLog('error', args.map(formatArg).join(' ')),
    });

    const sleep = (ms = 0) =>
      new Promise((resolve) => {
        hostSleep(Number(ms) || 0, () => resolve());
      });

    const api = Object.create(null);
    for (const name of names) {
      api[name] = (input = {}) =>
        new Promise((resolve, reject) => {
          let serialized = '{}';
          try {
            serialized = JSON.stringify(input ?? {});
          } catch (err) {
            reject(new Error('Failed to serialize tool arguments for ' + name + ': ' + (err && err.message ? err.message : String(err))));
            return;
          }
          invoke(
            name,
            serialized,
            (resJson) => {
              try {
                resolve(JSON.parse(resJson));
              } catch {
                resolve(resJson);
              }
            },
            (errMsg) => {
              reject(new Error(String(errMsg)));
            },
          );
        });
    }
    api.sleep = sleep;

    const frozenApi = Object.freeze(api);
    Object.defineProperty(globalThis, 'chrome', { value: frozenApi, enumerable: true, configurable: false, writable: false });
    Object.defineProperty(globalThis, 'agy', { value: frozenApi, enumerable: true, configurable: false, writable: false });
    Object.defineProperty(globalThis, 'console', { value: consoleObj, enumerable: true, configurable: false, writable: false });
    Object.defineProperty(globalThis, 'sleep', { value: sleep, enumerable: true, configurable: false, writable: false });
  })();`,
  { filename: 'code-mode-bootstrap.js' },
);

bootstrapScript.runInContext(context);

function buildUserWrapper(rawCode) {
  const trimmed = String(rawCode ?? '').trim();
  const noTrailingSemi = trimmed.replace(/;+\s*$/, '');
  // Try single-expression async wrapper first so expressions like `await chrome.tabs_context()` return naturally.
  try {
    return new vm.Script(
      `(async () => (\n${noTrailingSemi || 'undefined'}\n))()`,
      { filename: 'execute_code.js' },
    );
  } catch {
    return new vm.Script(
      `(async () => {\n${rawCode}\n})()`,
      { filename: 'execute_code.js' },
    );
  }
}

(async () => {
  try {
    const userScript = buildUserWrapper(code);
    const value = await userScript.runInContext(context);
    let serializedResult = 'null';
    if (value !== undefined) {
      try {
        serializedResult = JSON.stringify(value) ?? 'null';
      } catch {
        serializedResult = JSON.stringify(String(value));
      }
    }
    parentPort.postMessage({
      type: 'done',
      ok: true,
      resultJson: serializedResult,
      logs,
    });
  } catch (err) {
    parentPort.postMessage({
      type: 'done',
      ok: false,
      error: err?.stack || err?.message || String(err),
      logs,
    });
  }
})();
