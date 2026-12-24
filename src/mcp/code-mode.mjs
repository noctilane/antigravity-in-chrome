import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'code-mode-worker.mjs');

export const DEFAULT_CODE_TIMEOUT_MS = 30_000;
export const MAX_CODE_TIMEOUT_MS = 90_000;
export const DEFAULT_MAX_TOOL_CALLS = 100;
export const MAX_TOOL_CALLS_CAP = 250;
export const MAX_CODE_RESULT_CHARS = 40_000;

/**
 * Converts MCP content array returned by `executeMcpTool` into a clean JS value
 * for `await chrome.<tool>(args)` inside `execute_code`.
 */
export function unwrapToolContent(content) {
  if (!Array.isArray(content) || content.length === 0) return null;

  // Screenshot / zoom returns [imageBlock, metadataTextBlock] -> return parsed metadata (includes imageId, savedPath, dimensions)
  const imageBlock = content.find((b) => b?.type === 'image');
  const textBlocks = content.filter((b) => b?.type === 'text' && typeof b.text === 'string');

  if (imageBlock && textBlocks.length > 0) {
    try {
      return JSON.parse(textBlocks[textBlocks.length - 1].text);
    } catch {
      return { mimeType: imageBlock.mimeType };
    }
  }

  if (textBlocks.length === 1) {
    const raw = textBlocks[0].text;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  if (textBlocks.length > 1) {
    // e.g. read_console_messages / read_network_requests with untrusted notice + formatted lines
    return textBlocks.map((b) => b.text).join('\n');
  }

  return content;
}

/**
 * Runs LLM-authored async JavaScript inside an isolated worker_threads + node:vm sandbox.
 * Exposes `chrome.<tool>(args)` (and alias `agy.<tool>(args)`), `sleep(ms)`, and `console`.
 */
export async function runExecuteCode({
  code,
  toolNames,
  callTool,
  timeoutMs = DEFAULT_CODE_TIMEOUT_MS,
  maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
  signal,
} = {}) {
  if (typeof code !== 'string' || code.trim() === '') {
    throw new Error('execute_code requires a non-empty "code" string');
  }
  if (typeof callTool !== 'function') {
    throw new Error('execute_code requires a callTool dispatcher');
  }
  if (signal?.aborted) {
    throw new Error('execute_code cancelled');
  }

  const effectiveTimeoutMs = Math.min(MAX_CODE_TIMEOUT_MS, Math.max(100, Math.floor(Number(timeoutMs) || DEFAULT_CODE_TIMEOUT_MS)));
  const effectiveMaxCalls = Math.min(MAX_TOOL_CALLS_CAP, Math.max(1, Math.floor(Number(maxToolCalls) || DEFAULT_MAX_TOOL_CALLS)));
  const allowedTools = new Set((toolNames || []).filter((n) => n !== 'execute_code'));

  const startedAt = Date.now();
  let toolCallCount = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(WORKER_PATH, {
      workerData: {
        code,
        toolNames: [...allowedTools],
      },
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
      },
    });

    const onAbort = () => {
      finish(() => reject(new Error(`execute_code cancelled (${toolCallCount} tool calls completed)`)));
    };

    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      void worker.terminate().catch(() => {});
      fn();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      finish(() => {
        reject(new Error(`execute_code timed out after ${effectiveTimeoutMs}ms (${toolCallCount} tool calls completed)`));
      });
    }, effectiveTimeoutMs);
    timer.unref?.();

    worker.on('message', async (msg) => {
      if (settled || !msg || typeof msg !== 'object') return;

      if (msg.type === 'tool_call') {
        const { callId, toolName, argsJson } = msg;
        if (!allowedTools.has(toolName)) {
          worker.postMessage({
            type: 'tool_result',
            callId,
            ok: false,
            error: `Tool "${toolName}" is not available inside execute_code`,
          });
          return;
        }
        toolCallCount += 1;
        if (toolCallCount > effectiveMaxCalls) {
          worker.postMessage({
            type: 'tool_result',
            callId,
            ok: false,
            error: `execute_code exceeded maxToolCalls budget (${effectiveMaxCalls})`,
          });
          return;
        }
        let parsedArgs = {};
        try {
          parsedArgs = argsJson ? JSON.parse(argsJson) : {};
        } catch (err) {
          worker.postMessage({
            type: 'tool_result',
            callId,
            ok: false,
            error: `Invalid tool arguments JSON: ${err.message}`,
          });
          return;
        }

        try {
          const content = await callTool(toolName, parsedArgs);
          const unwrapped = unwrapToolContent(content);
          worker.postMessage({
            type: 'tool_result',
            callId,
            ok: true,
            json: JSON.stringify(unwrapped ?? null),
          });
        } catch (err) {
          worker.postMessage({
            type: 'tool_result',
            callId,
            ok: false,
            error: err?.message || String(err),
          });
        }
        return;
      }

      if (msg.type === 'done') {
        const durationMs = Date.now() - startedAt;
        if (!msg.ok) {
          finish(() => {
            const logSuffix =
              Array.isArray(msg.logs) && msg.logs.length > 0
                ? `\nConsole logs before error:\n${msg.logs.map((l) => `[${l.level}] ${l.text}`).join('\n')}`
                : '';
            reject(new Error(`execute_code failed: ${msg.error}${logSuffix}`));
          });
          return;
        }

        let value = null;
        let truncated = false;
        const rawJson = typeof msg.resultJson === 'string' ? msg.resultJson : 'null';
        if (rawJson.length > MAX_CODE_RESULT_CHARS) {
          value = `${rawJson.slice(0, MAX_CODE_RESULT_CHARS)}…[+${rawJson.length - MAX_CODE_RESULT_CHARS} chars]`;
          truncated = true;
        } else {
          try {
            value = JSON.parse(rawJson);
          } catch {
            value = rawJson;
          }
        }

        finish(() => {
          resolve({
            value,
            ...(truncated ? { truncated: true, originalChars: rawJson.length } : {}),
            toolCalls: toolCallCount,
            durationMs,
            ...(Array.isArray(msg.logs) && msg.logs.length > 0 ? { logs: msg.logs } : {}),
          });
        });
      }
    });

    worker.on('error', (err) => {
      finish(() => reject(new Error(`execute_code sandbox worker error: ${err.message || String(err)}`)));
    });

    worker.on('exit', (exitCode) => {
      if (!settled) {
        finish(() => reject(new Error(`execute_code sandbox worker exited unexpectedly (code ${exitCode})`)));
      }
    });
  });
}
