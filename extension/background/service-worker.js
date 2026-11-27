import { CdpInputController, parseModifierMask } from './cdp-input.js';
import { PermissionController } from './permissions.js';
import { TabGroupManager } from './tab-manager.js';

const NATIVE_HOST_NAME = 'com.antigravity.chrome';
const DEFAULT_WS_PORT = 47321;
const KEEPALIVE_ALARM = 'agy-bridge-keepalive';

export function createExtensionRuntime({ chromeApi, wsFactory } = {}) {
  const chrome = chromeApi;
  const storage = chrome.storage?.local;

  const activityLog = [];
  const gifSessions = new Map(); // tabId -> { recording: boolean, frames: Array }
  let shortcuts = [];
  let wsPort = DEFAULT_WS_PORT;
  let nativePort = null;
  let wsSocket = null;
  let connectionStatus = 'disconnected'; // 'connected-native' | 'connected-ws' | 'disconnected'

  const broadcastState = () => {
    const pendingCount = permissions.listPending().length;
    chrome.action?.setBadgeText?.({ text: pendingCount > 0 ? String(pendingCount) : '' });
    chrome.action?.setBadgeBackgroundColor?.({ color: '#EF4444' });
    chrome.runtime?.sendMessage?.({ type: 'agy:state-updated', state: getPublicState() }).catch?.(() => {});
  };

  const permissions = new PermissionController({ storage, onStateChange: broadcastState });
  const tabManager = new TabGroupManager({ chromeApi: chrome });
  const cdpInput = new CdpInputController({ chromeApi: chrome });

  function logActivity(entry) {
    activityLog.unshift({ ...entry, ts: Date.now() });
    if (activityLog.length > 50) activityLog.length = 50;
    broadcastState();
  }

  function getPublicState() {
    return {
      connectionStatus,
      wsPort,
      permissionMode: permissions.mode,
      allowedDomains: [...permissions.allowedDomains],
      pendingApprovals: permissions.listPending(),
      activityLog: activityLog.slice(0, 25),
      shortcuts,
    };
  }

  async function execInContent(tabId, func, args = [], world = 'ISOLATED') {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world,
      func,
      args,
    });
    const first = results?.[0];
    if (!first) throw new Error(`Failed to execute content script in tab ${tabId}`);
    return first.result;
  }

  async function notifyOverlay(tabId, label) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'agy:overlay-show', label, autoHideMs: 3500 });
    } catch {
      // Content script may not be loaded on about:blank
    }
  }

  async function maybeRecordGifFrame(tabId) {
    const session = gifSessions.get(tabId);
    if (!session?.recording) return;
    try {
      const shot = await cdpInput.captureScreenshot(tabId);
      if (session.frames.length < 60) {
        session.frames.push({ pngBase64: shot.base64Data, delayMs: 600 });
      }
    } catch {
      // ignore frame capture errors during navigation transitions
    }
  }

  async function handleComputer(params) {
    const { tabId, action, ref, coordinate, start_coordinate, text, modifiers, scroll_direction, scroll_amount, region } =
      params;

    if (action === 'screenshot' || action === 'zoom') {
      return cdpInput.captureScreenshot(tabId, { region: action === 'zoom' ? region : undefined });
    }

    let x = coordinate?.[0];
    let y = coordinate?.[1];
    if (ref || x === undefined || y === undefined) {
      const located = await execInContent(
        tabId,
        (p) => globalThis.__agyDomAgent?.locateTarget(p),
        [{ ref, coordinate }],
      );
      if (located) {
        x = located.x;
        y = located.y;
      }
    }

    const modMask = parseModifierMask(modifiers);

    try {
      if (action === 'left_click') return await cdpInput.mouseClick(tabId, { x, y, button: 'left', clickCount: 1, modifiers: modMask });
      if (action === 'right_click') return await cdpInput.mouseClick(tabId, { x, y, button: 'right', clickCount: 1, modifiers: modMask });
      if (action === 'middle_click') return await cdpInput.mouseClick(tabId, { x, y, button: 'middle', clickCount: 1, modifiers: modMask });
      if (action === 'double_click') return await cdpInput.mouseClick(tabId, { x, y, button: 'left', clickCount: 2, modifiers: modMask });
      if (action === 'triple_click') return await cdpInput.mouseClick(tabId, { x, y, button: 'left', clickCount: 3, modifiers: modMask });
      if (action === 'hover') return await cdpInput.mouseHover(tabId, { x, y, modifiers: modMask });
      if (action === 'left_click_drag') {
        if (!Array.isArray(start_coordinate) || !Array.isArray(coordinate)) {
          throw new Error('start_coordinate and coordinate are required for left_click_drag');
        }
        return await cdpInput.mouseDrag(tabId, {
          startX: start_coordinate[0],
          startY: start_coordinate[1],
          endX: coordinate[0],
          endY: coordinate[1],
          modifiers: modMask,
        });
      }
      if (action === 'scroll') {
        return await cdpInput.scroll(tabId, { x, y, direction: scroll_direction, amount: scroll_amount });
      }
      if (action === 'type') return await cdpInput.typeText(tabId, text || '');
      if (action === 'key') return await cdpInput.pressKey(tabId, text || 'Enter', modifiers);
    } catch {
      // Fallback to content-script synthetic action if debugger attachment is restricted
      return execInContent(tabId, (p) => globalThis.__agyDomAgent?.syntheticDomAction(p), [params]);
    }

    throw new Error(`Unsupported computer action: ${action}`);
  }

  async function dispatchCommand(method, params = {}) {
    const started = Date.now();
    try {
      let tabUrl = '';
      if (params.tabId !== undefined && method !== 'tabs_context' && method !== 'tabs_create') {
        const tab = await tabManager.ensureManagedTab(params.tabId);
        tabUrl = tab.url || '';
      }

      await permissions.check({ method, params, tabUrl });

      if (params.tabId !== undefined && method !== 'tabs_close') {
        void notifyOverlay(params.tabId, `Antigravity · ${method}`);
      }

      let result;
      switch (method) {
        case 'tabs_context':
          result = await tabManager.getContext(params);
          break;
        case 'tabs_create':
          result = await tabManager.createTab(params);
          break;
        case 'tabs_close':
          result = await tabManager.closeTab(params);
          break;
        case 'navigate':
          result = await tabManager.navigate(params);
          await maybeRecordGifFrame(params.tabId);
          break;
        case 'resize_window':
          result = await tabManager.resizeWindow(params);
          break;
        case 'read_page':
          result = await execInContent(params.tabId, (p) => globalThis.__agyDomAgent.readPage(p), [params]);
          break;
        case 'find':
          result = await execInContent(params.tabId, (p) => globalThis.__agyDomAgent.findElements(p), [params]);
          break;
        case 'get_page_text':
          result = await execInContent(params.tabId, (p) => globalThis.__agyDomAgent.getPageText(p), [params]);
          break;
        case 'form_input':
          result = await execInContent(params.tabId, (p) => globalThis.__agyDomAgent.formInput(p), [params]);
          await maybeRecordGifFrame(params.tabId);
          break;
        case 'computer':
          result = await handleComputer(params);
          if (params.action !== 'screenshot' && params.action !== 'zoom') {
            await maybeRecordGifFrame(params.tabId);
          }
          break;
        case 'javascript_tool':
          result = await execInContent(
            params.tabId,
            async (code) => {
              // eslint-disable-next-line no-new-func
              const fn = new Function(`return (async () => { ${code.includes('return ') ? code : 'return (' + code + ')'} })();`);
              const val = await fn();
              return { value: val ?? null };
            },
            [params.text],
            'MAIN',
          );
          await maybeRecordGifFrame(params.tabId);
          break;
        case 'read_console_messages':
          result = await execInContent(
            params.tabId,
            (p) => globalThis.__agyMonitors?.readConsole(p) ?? { count: 0, messages: [] },
            [params],
            'MAIN',
          );
          break;
        case 'read_network_requests':
          result = await execInContent(
            params.tabId,
            (p) => globalThis.__agyMonitors?.readNetwork(p) ?? { count: 0, requests: [] },
            [params],
            'MAIN',
          );
          break;
        case 'upload_image':
          result = await execInContent(params.tabId, (p) => globalThis.__agyDomAgent.uploadFile(p), [params]);
          await maybeRecordGifFrame(params.tabId);
          break;
        case 'gif_creator': {
          const { tabId, action } = params;
          if (action === 'start_recording') {
            gifSessions.set(tabId, { recording: true, frames: [] });
            await maybeRecordGifFrame(tabId);
            result = { recording: true, frameCount: gifSessions.get(tabId).frames.length };
          } else if (action === 'capture_frame') {
            if (!gifSessions.has(tabId)) gifSessions.set(tabId, { recording: true, frames: [] });
            await maybeRecordGifFrame(tabId);
            result = { frameCount: gifSessions.get(tabId).frames.length };
          } else if (action === 'stop_recording') {
            const s = gifSessions.get(tabId);
            if (s) {
              await maybeRecordGifFrame(tabId);
              s.recording = false;
            }
            result = { recording: false, frameCount: s?.frames.length ?? 0 };
          } else if (action === 'export') {
            const s = gifSessions.get(tabId);
            result = { frames: s?.frames ?? [] };
          } else if (action === 'clear') {
            gifSessions.delete(tabId);
            result = { cleared: true };
          } else {
            throw new Error(`Unknown gif_creator action: ${action}`);
          }
          break;
        }
        case 'shortcuts_list': {
          const filter = params.name?.toLowerCase();
          const list = filter
            ? shortcuts.filter((s) => s.name.toLowerCase().includes(filter))
            : shortcuts;
          result = { count: list.length, shortcuts: list };
          break;
        }
        default:
          throw new Error(`Unsupported command: ${method}`);
      }

      logActivity({ method, tabId: params.tabId ?? null, status: 'ok', durationMs: Date.now() - started });
      return result;
    } catch (err) {
      logActivity({
        method,
        tabId: params.tabId ?? null,
        status: 'error',
        error: err.message,
        durationMs: Date.now() - started,
      });
      throw err;
    }
  }

  function sendBridgePayload(payload) {
    if (nativePort) {
      nativePort.postMessage(payload);
    } else if (wsSocket && wsSocket.readyState === 1) {
      wsSocket.send(JSON.stringify(payload));
    }
  }

  async function onIncomingBridgeMessage(msg) {
    if (!msg || msg.type !== 'command') return;
    try {
      const result = await dispatchCommand(msg.method, msg.params || {});
      sendBridgePayload({ id: msg.id, result });
    } catch (err) {
      sendBridgePayload({ id: msg.id, error: { message: err.message || String(err) } });
    }
  }

  function connectTransport() {
    if (connectionStatus !== 'disconnected') return;

    // 1. Try Native Messaging first
    if (chrome.runtime?.connectNative) {
      try {
        const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
        let established = false;
        port.onMessage.addListener((msg) => {
          if (!established) {
            established = true;
            connectionStatus = 'connected-native';
            broadcastState();
          }
          void onIncomingBridgeMessage(msg);
        });
        port.onDisconnect.addListener(() => {
          nativePort = null;
          if (connectionStatus === 'connected-native') {
            connectionStatus = 'disconnected';
            broadcastState();
          }
          connectWebSocketFallback();
        });
        nativePort = port;
        port.postMessage({ type: 'hello', meta: { extensionVersion: '0.1.0', transport: 'native' } });
        return;
      } catch {
        nativePort = null;
      }
    }

    connectWebSocketFallback();
  }

  function connectWebSocketFallback() {
    if (nativePort || (wsSocket && wsSocket.readyState <= 1)) return;
    const createWs = wsFactory || ((url) => new WebSocket(url));
    try {
      const ws = createWs(`ws://127.0.0.1:${wsPort}/ws`);
      wsSocket = ws;
      ws.onopen = () => {
        connectionStatus = 'connected-ws';
        ws.send(JSON.stringify({ type: 'hello', meta: { extensionVersion: '0.1.0', transport: 'ws' } }));
        broadcastState();
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
          void onIncomingBridgeMessage(msg);
        } catch {
          // ignore invalid frame
        }
      };
      ws.onclose = () => {
        if (wsSocket === ws) wsSocket = null;
        if (connectionStatus === 'connected-ws') {
          connectionStatus = 'disconnected';
          broadcastState();
        }
      };
      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
    } catch {
      wsSocket = null;
    }
  }

  async function emergencyStop() {
    permissions.rejectAll('Stopped by user');
    await cdpInput.detachAll();
    const ctx = await tabManager.getContext().catch(() => ({ tabs: [] }));
    for (const t of ctx.tabs) {
      chrome.tabs.sendMessage?.(t.tabId, { type: 'agy:overlay-hide' }).catch?.(() => {});
    }
    logActivity({ method: 'emergency_stop', tabId: null, status: 'ok', durationMs: 0 });
  }

  async function init() {
    await permissions.load();
    const stored = (await storage?.get?.(['wsPort', 'shortcuts'])) || {};
    if (stored.wsPort) wsPort = Number(stored.wsPort);
    if (Array.isArray(stored.shortcuts)) shortcuts = stored.shortcuts;

    chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch?.(() => {});
    chrome.alarms?.create?.(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
    chrome.alarms?.onAlarm?.addListener?.((alarm) => {
      if (alarm.name === KEEPALIVE_ALARM) {
        if (connectionStatus === 'disconnected') connectTransport();
        else sendBridgePayload({ type: 'ping', ts: Date.now() });
      }
    });

    chrome.runtime?.onMessage?.addListener?.((msg, _sender, sendResponse) => {
      (async () => {
        switch (msg?.type) {
          case 'agy:get-state':
            return { ok: true, state: getPublicState(), context: await tabManager.getContext({ includeAllTabs: true }) };
          case 'agy:attach-active-tab': {
            const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (!active) throw new Error('No active tab found');
            await tabManager.attachTab(active.id);
            return { ok: true, tabId: active.id };
          }
          case 'agy:detach-tab':
            await tabManager.detachTab(msg.tabId);
            return { ok: true };
          case 'agy:set-permission-mode':
            await permissions.setMode(msg.mode);
            return { ok: true };
          case 'agy:resolve-approval':
            await permissions.resolveApproval(msg.id, msg.decision);
            return { ok: true };
          case 'agy:save-shortcuts':
            shortcuts = Array.isArray(msg.shortcuts) ? msg.shortcuts : [];
            await storage?.set?.({ shortcuts });
            broadcastState();
            return { ok: true };
          case 'agy:set-port':
            wsPort = Number(msg.wsPort) || DEFAULT_WS_PORT;
            await storage?.set?.({ wsPort });
            if (wsSocket) wsSocket.close();
            connectTransport();
            return { ok: true };
          case 'agy:reconnect':
            if (wsSocket) wsSocket.close();
            connectionStatus = 'disconnected';
            connectTransport();
            return { ok: true };
          case 'agy:user-stop':
            await emergencyStop();
            return { ok: true };
          default:
            return null;
        }
      })()
        .then((res) => {
          if (res !== null) sendResponse(res);
        })
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    });

    connectTransport();
  }

  return {
    init,
    dispatchCommand,
    emergencyStop,
    permissions,
    tabManager,
    cdpInput,
    getPublicState,
  };
}

if (typeof globalThis.chrome?.runtime?.id === 'string') {
  const runtime = createExtensionRuntime({ chromeApi: globalThis.chrome });
  void runtime.init();
}
