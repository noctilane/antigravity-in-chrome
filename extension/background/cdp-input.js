import { pickTargetPoint, planCursorPath, planKeyDelays, planMomentumScroll } from './humanize.js';

const SPECIAL_KEYS = {
  // `text` makes Chrome generate keypress/default actions (Enter submits forms, Space toggles).
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
};

const KEY_ALIASES = {
  return: 'Enter',
  enter: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
};

// US QWERTY mapping for printable ASCII (0x20..0x7E) so typeText and describeKey
// emit realistic code, windowsVirtualKeyCode, and Shift modifier values.
const US_ASCII_KEY_MAP = (() => {
  const map = { ' ': { code: 'Space', keyCode: 32, shift: false } };
  for (let i = 0; i < 10; i++) {
    map[String(i)] = { code: `Digit${i}`, keyCode: 48 + i, shift: false };
  }
  for (let i = 0; i < 26; i++) {
    const lower = String.fromCharCode(97 + i);
    const upper = String.fromCharCode(65 + i);
    map[lower] = { code: `Key${upper}`, keyCode: 65 + i, shift: false };
    map[upper] = { code: `Key${upper}`, keyCode: 65 + i, shift: true };
  }
  const pairs = [
    ['`', '~', 'Backquote', 192],
    ['1', '!', 'Digit1', 49],
    ['2', '@', 'Digit2', 50],
    ['3', '#', 'Digit3', 51],
    ['4', '$', 'Digit4', 52],
    ['5', '%', 'Digit5', 53],
    ['6', '^', 'Digit6', 54],
    ['7', '&', 'Digit7', 55],
    ['8', '*', 'Digit8', 56],
    ['9', '(', 'Digit9', 57],
    ['0', ')', 'Digit0', 48],
    ['-', '_', 'Minus', 189],
    ['=', '+', 'Equal', 187],
    ['[', '{', 'BracketLeft', 219],
    [']', '}', 'BracketRight', 221],
    ['\\', '|', 'Backslash', 220],
    [';', ':', 'Semicolon', 186],
    ["'", '"', 'Quote', 222],
    [',', '<', 'Comma', 188],
    ['.', '>', 'Period', 190],
    ['/', '?', 'Slash', 191],
  ];
  for (const [unshifted, shifted, code, keyCode] of pairs) {
    if (!map[unshifted]) map[unshifted] = { code, keyCode, shift: false };
    map[shifted] = { code, keyCode, shift: true };
  }
  return map;
})();

// macOS ignores Cmd shortcuts sent as raw key events; CDP needs the editing command.
const MAC_EDIT_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

/** Builds a CDP Input.dispatchKeyEvent payload (without `type`) for a combo like "shift+a". */
export function describeKey(combo, extraModifiers = '') {
  const raw = String(combo);
  // "+" alone or a trailing "+" (e.g. "ctrl++") means the plus key itself
  const tokens = raw === '+' ? ['+'] : raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+');
  const keyToken = tokens.pop() || 'Enter';
  const baseModifiers = parseModifierMask([...tokens, extraModifiers].filter(Boolean).join('+'));

  const special = SPECIAL_KEYS[KEY_ALIASES[keyToken.toLowerCase()] ?? keyToken];
  if (special) {
    const hasCtrlOrMeta = (baseModifiers & (2 | 4)) !== 0;
    const event = { ...special, modifiers: baseModifiers };
    if (hasCtrlOrMeta) delete event.text;
    return event;
  }

  if (keyToken.length === 1) {
    const ch = keyToken;
    const entry = US_ASCII_KEY_MAP[ch];
    const modifiers = entry?.shift ? baseModifiers | 8 : baseModifiers;
    const hasShift = (modifiers & 8) !== 0;
    const hasCtrlOrMeta = (modifiers & (2 | 4)) !== 0;
    const isLetter = /[a-z]/i.test(ch);
    const key = isLetter ? (hasShift ? ch.toUpperCase() : ch.toLowerCase()) : ch;
    const event = {
      key,
      code: entry?.code ?? (isLetter ? `Key${ch.toUpperCase()}` : /[0-9]/.test(ch) ? `Digit${ch}` : ''),
      windowsVirtualKeyCode: entry?.keyCode ?? (isLetter || /[0-9]/.test(ch) ? ch.toUpperCase().charCodeAt(0) : 0),
      modifiers,
    };
    if (!hasCtrlOrMeta) event.text = key;
    const command = MAC_EDIT_COMMANDS[ch.toLowerCase()];
    if ((modifiers & 4) !== 0 && command) {
      event.commands = [command === 'undo' && hasShift ? 'redo' : command];
    }
    return event;
  }

  // Named keys CDP understands directly (F1..F12, Insert, ...)
  return { key: keyToken, code: keyToken, windowsVirtualKeyCode: 0, modifiers: baseModifiers };
}

export function parseModifierMask(modStr = '') {
  if (!modStr) return 0;
  let mask = 0;
  const parts = modStr.toLowerCase().split(/[+\s]+/).filter(Boolean);
  for (const p of parts) {
    if (p === 'alt' || p === 'option') mask |= 1;
    else if (p === 'ctrl' || p === 'control') mask |= 2;
    else if (p === 'meta' || p === 'cmd' || p === 'command' || p === 'super') mask |= 4;
    else if (p === 'shift') mask |= 8;
  }
  return mask;
}

/** Thrown when a JavaScript dialog opens while an input command is in flight. */
export class DialogOpenedError extends Error {
  constructor(dialog) {
    super(`A JavaScript ${dialog.type} dialog opened: "${dialog.message}"`);
    this.name = 'DialogOpenedError';
    this.dialog = dialog;
  }
}

export class CdpInputController {
  constructor({
    chromeApi,
    idleDetachMs = 25_000,
    imageScaler,
    activatePaintDelayMs = 120,
    braveMouseDelayMs = 8,
    isBrave,
    sleepFn,
    onDebug,
  } = {}) {
    this.chrome = chromeApi;
    // A tab that was just brought to the front has no composited frame yet.
    this.activatePaintDelayMs = activatePaintDelayMs;
    this.braveMouseDelayMs = braveMouseDelayMs;
    this._isBrave = typeof isBrave === 'boolean' ? isBrave : null;
    this._sleep = sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._onDebug = typeof onDebug === 'function' ? onDebug : null;
    this.imageScaler =
      imageScaler !== undefined
        ? imageScaler
        : typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function'
          ? scalePngWithOffscreenCanvas
          : null;
    this.idleDetachMs = idleDetachMs;
    this._attachedTabs = new Map();
    this._attaching = new Map(); // tabId -> in-flight attach promise
    this._pinnedTabs = new Map(); // tabId -> Set<owner> kept attached (no idle detach)
    this._emulatedMedia = new Map(); // tabId -> { color_scheme?, reduced_motion? }
    this._emulatedViewports = new Map(); // tabId -> { width, height, deviceScaleFactor, mobile }
    this._dialogs = new Map(); // tabId -> open JavaScript dialog
    this._dialogWaiters = new Map(); // tabId -> Set<(dialog) => void>
    this._cursorByTab = new Map(); // tabId -> { x, y } last dispatched pointer coordinate

    this.chrome.debugger?.onEvent?.addListener?.((source, method, params) => {
      const tabId = source?.tabId;
      if (tabId === undefined) return;
      if (method === 'Page.javascriptDialogOpening') {
        const dialog = {
          type: params?.type || 'alert',
          message: String(params?.message ?? ''),
          url: params?.url || '',
          defaultPrompt: params?.defaultPrompt,
          openedAt: Date.now(),
        };
        this._dialogs.set(tabId, dialog);
        for (const notify of this._dialogWaiters.get(tabId) ?? []) notify(dialog);
      } else if (method === 'Page.javascriptDialogClosed') {
        this._dialogs.delete(tabId);
      }
    });

    this.chrome.debugger?.onDetach?.addListener?.((source) => {
      if (source?.tabId) {
        this._dialogs.delete(source.tabId);
        this._pinnedTabs.delete(source.tabId);
        this._emulatedMedia.delete(source.tabId);
        this._emulatedViewports.delete(source.tabId);
        const timer = this._attachedTabs.get(source.tabId);
        if (timer) clearTimeout(timer);
        this._attachedTabs.delete(source.tabId);
      }
    });
  }

  async _detectBrave(tabId) {
    if (this._isBrave !== null) return this._isBrave;
    const brands = globalThis.navigator?.userAgentData?.brands;
    if (Array.isArray(brands) && brands.some((b) => /brave/i.test(String(b?.brand || '')))) {
      this._isBrave = true;
      return true;
    }
    try {
      const info = await this.sendCdp(tabId, 'Browser.getVersion', {});
      const ua = String(info?.userAgent || '');
      const product = String(info?.product || '');
      this._isBrave = /brave/i.test(ua) || /brave/i.test(product);
    } catch (err) {
      if (err instanceof DialogOpenedError) {
        return false;
      }
      this._isBrave = false;
    }
    return this._isBrave;
  }

  async _maybeBraveDelay(tabId) {
    if (this.braveMouseDelayMs <= 0) return;
    if (await this._detectBrave(tabId)) {
      await this._sleep(this.braveMouseDelayMs);
    }
  }

  async _ensureAttached(tabId) {
    if (!this.chrome.debugger) throw new Error('chrome.debugger API unavailable');
    if (!this._attachedTabs.has(tabId)) {
      let inFlight = this._attaching.get(tabId);
      if (!inFlight) {
        inFlight = (async () => {
          try {
            await this.chrome.debugger.attach({ tabId }, '1.3');
          } catch (err) {
            // Only treat our own stale attachment as already-attached; another debugger
            // (DevTools or another extension) must still fail loudly.
            const msg = String(err?.message || '');
            if (!/already attached to this target/i.test(msg)) throw err;
          }
          this._attachedTabs.set(tabId, null);
          // Page domain delivers javascriptDialogOpening/Closed for dialog tracking.
          await this.chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}).catch(() => {});
          // Keep background tabs believing they have focus so input/focus handlers behave normally.
          await this.chrome.debugger
            .sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true })
            .catch(() => {});
        })().finally(() => this._attaching.delete(tabId));
        this._attaching.set(tabId, inFlight);
      }
      await inFlight;
    }
    const prevTimer = this._attachedTabs.get(tabId);
    if (prevTimer) clearTimeout(prevTimer);
    let timer = null;
    if (!this.isPinned(tabId)) {
      timer = setTimeout(() => {
        void this.detach(tabId);
      }, this.idleDetachMs);
      timer.unref?.();
    }
    this._attachedTabs.set(tabId, timer);
  }

  isPinned(tabId) {
    return (this._pinnedTabs.get(tabId)?.size ?? 0) > 0;
  }

  pin(tabId, owner = 'default') {
    let owners = this._pinnedTabs.get(tabId);
    if (!owners) {
      owners = new Set();
      this._pinnedTabs.set(tabId, owners);
    }
    owners.add(owner);
    const timer = this._attachedTabs.get(tabId);
    if (timer) {
      clearTimeout(timer);
      this._attachedTabs.set(tabId, null);
    }
  }

  unpin(tabId, owner = 'default') {
    const owners = this._pinnedTabs.get(tabId);
    if (!owners || !owners.delete(owner)) return;
    if (owners.size > 0) return;
    this._pinnedTabs.delete(tabId);
    if (this._attachedTabs.has(tabId)) {
      const timer = setTimeout(() => void this.detach(tabId), this.idleDetachMs);
      timer.unref?.();
      this._attachedTabs.set(tabId, timer);
    }
  }

  async detach(tabId) {
    this._dialogs.delete(tabId);
    this._pinnedTabs.delete(tabId);
    this._emulatedMedia.delete(tabId);
    this._emulatedViewports.delete(tabId);
    this._cursorByTab.delete(tabId);
    const timer = this._attachedTabs.get(tabId);
    if (timer) clearTimeout(timer);
    this._attachedTabs.delete(tabId);
    try {
      await this.chrome.debugger?.detach({ tabId });
    } catch {
      // already detached
    }
  }

  async detachAll() {
    for (const tabId of [...this._attachedTabs.keys()]) {
      await this.detach(tabId);
    }
  }

  getDialog(tabId) {
    return this._dialogs.get(tabId) ?? null;
  }

  _emitInputDebug(tabId, method, params, durationMs, err = null) {
    if (!this._onDebug) return;
    if (method === 'Input.dispatchMouseEvent') {
      const coords =
        params.x !== undefined && params.y !== undefined ? `(${Math.round(params.x)},${Math.round(params.y)})` : '';
      const extra =
        params.type === 'mouseWheel'
          ? ` dx=${params.deltaX ?? 0} dy=${params.deltaY ?? 0}`
          : params.button
            ? ` button=${params.button} count=${params.clickCount ?? 1}`
            : '';
      this._onDebug({
        kind: 'input',
        tabId,
        durationMs,
        message: `${params.type} ${coords}${extra}${err ? ` ERROR: ${err.message}` : ''}`.trim(),
      });
    } else if (method === 'Input.dispatchKeyEvent') {
      this._onDebug({
        kind: 'input',
        tabId,
        durationMs,
        message: `${params.type} key=${JSON.stringify(params.key ?? '')} code=${params.code ?? ''} mod=${params.modifiers ?? 0}${err ? ` ERROR: ${err.message}` : ''}`,
      });
    } else if (method === 'Input.insertText') {
      this._onDebug({
        kind: 'input',
        tabId,
        durationMs,
        message: `insertText len=${String(params.text ?? '').length}${err ? ` ERROR: ${err.message}` : ''}`,
      });
    }
  }

  async sendCdp(tabId, method, params = {}) {
    await this._ensureAttached(tabId);
    const started = Date.now();
    if (!method.startsWith('Input.') && method !== 'Runtime.evaluate') {
      try {
        const out = await this.chrome.debugger.sendCommand({ tabId }, method, params);
        this._onDebug?.({ kind: 'cdp', tabId, durationMs: Date.now() - started, message: `${method} ok` });
        return out;
      } catch (err) {
        this._onDebug?.({
          kind: 'cdp',
          tabId,
          durationMs: Date.now() - started,
          message: `${method} ERROR: ${err?.message || err}`,
        });
        throw err;
      }
    }
    const open = this._dialogs.get(tabId);
    if (open) throw new DialogOpenedError(open);
    // Input / evaluate calls that trigger alert()/confirm() do not return until the dialog
    // closes, so race them against the dialog-opening event instead of hanging.
    let cleanup;
    const dialogOpened = new Promise((_, reject) => {
      const notify = (dialog) => reject(new DialogOpenedError(dialog));
      if (!this._dialogWaiters.has(tabId)) this._dialogWaiters.set(tabId, new Set());
      this._dialogWaiters.get(tabId).add(notify);
      cleanup = () => this._dialogWaiters.get(tabId)?.delete(notify);
    });
    dialogOpened.catch(() => {});
    try {
      const out = await Promise.race([this.chrome.debugger.sendCommand({ tabId }, method, params), dialogOpened]);
      const durationMs = Date.now() - started;
      this._onDebug?.({ kind: 'cdp', tabId, durationMs, message: `${method} ok` });
      if (method.startsWith('Input.')) this._emitInputDebug(tabId, method, params, durationMs);
      return out;
    } catch (err) {
      const durationMs = Date.now() - started;
      this._onDebug?.({ kind: 'cdp', tabId, durationMs, message: `${method} ERROR: ${err?.message || err}` });
      if (method.startsWith('Input.')) this._emitInputDebug(tabId, method, params, durationMs, err);
      throw err;
    } finally {
      cleanup();
    }
  }

  /**
   * Evaluates JS in the page via CDP Runtime.evaluate (bypasses page CSP `unsafe-eval`
   * restrictions and supports top-level await/return). Returns `null` if the debugger
   * implementation did not return a CDP evaluation payload (e.g. test mocks).
   */
  async evaluate(tabId, code) {
    const run = (expression) =>
      this.sendCdp(tabId, 'Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        replMode: true,
      });

    let res = await run(String(code));
    if (!res || (!('result' in res) && !res.exceptionDetails)) return null;

    if (res.exceptionDetails && /Illegal return statement/i.test(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '')) {
      res = await run(`(async () => {\n${code}\n})()`);
    }

    if (res.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
      throw new Error(msg);
    }
    const remote = res.result;
    if (!remote) return { value: null };
    if ('value' in remote) return { value: remote.value ?? null };
    if (remote.unserializableValue !== undefined) return { value: remote.unserializableValue };
    return { value: remote.description ?? null };
  }

  /** Attaches if needed (Page.enable may re-announce an already open dialog) and reports it. */
  async probeDialog(tabId, waitMs = 300) {
    await this._ensureAttached(tabId);
    if (!this._dialogs.has(tabId)) await new Promise((r) => setTimeout(r, waitMs));
    return this.getDialog(tabId);
  }

  async handleDialog(tabId, { accept, promptText } = {}) {
    await this._ensureAttached(tabId);
    const dialog = this.getDialog(tabId);
    try {
      await this.chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', {
        accept: Boolean(accept),
        ...(promptText !== undefined ? { promptText: String(promptText) } : {}),
      });
    } catch (err) {
      throw new Error(`No JavaScript dialog is open on tab ${tabId} (${err.message})`);
    }
    this._dialogs.delete(tabId);
    return { handled: true, accepted: Boolean(accept), dialog };
  }

  _originCursor(tabId, fallbackX, fallbackY) {
    return (
      this._cursorByTab.get(tabId) || {
        x: Math.max(0, Math.round(fallbackX - 160)),
        y: Math.max(0, Math.round(fallbackY - 120)),
      }
    );
  }

  async _dispatchCursorPath(tabId, points, { modifiers = 0, button } = {}) {
    for (const pt of points) {
      if (pt.delayMs > 0) await this._sleep(pt.delayMs);
      await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
        ...(button ? { button } : {}),
        modifiers,
      });
      this._cursorByTab.set(tabId, { x: pt.x, y: pt.y });
    }
  }

  async mouseClick(tabId, { x, y, button = 'left', clickCount = 1, modifiers = 0, humanize } = {}) {
    if (humanize?.enabled) {
      const rng = humanize.rng || Math.random;
      const speed = humanize.speed || 'fast';
      const landing = pickTargetPoint({ x, y }, humanize.targetRect || null, rng);
      const from = this._originCursor(tabId, landing.x, landing.y);
      const plan = planCursorPath(from, landing, { speed, rng, allowOvershoot: true });
      await this._dispatchCursorPath(tabId, plan.points, { modifiers });
      for (let c = 1; c <= clickCount; c++) {
        await this._maybeBraveDelay(tabId);
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: landing.x,
          y: landing.y,
          button,
          clickCount: c,
          modifiers,
        });
        await this._sleep(plan.dwellMs);
        await this._maybeBraveDelay(tabId);
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: landing.x,
          y: landing.y,
          button,
          clickCount: c,
          modifiers,
        });
        if (c < clickCount) await this._sleep(Math.max(18, Math.round(plan.dwellMs * 0.8)));
      }
      return { clicked: true, x: landing.x, y: landing.y, button, clickCount, humanized: true };
    }

    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers,
    });
    this._cursorByTab.set(tabId, { x, y });
    for (let c = 1; c <= clickCount; c++) {
      await this._maybeBraveDelay(tabId);
      await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: c,
        modifiers,
      });
      await this._maybeBraveDelay(tabId);
      await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        clickCount: c,
        modifiers,
      });
    }
    return { clicked: true, x, y, button, clickCount };
  }

  async mouseHover(tabId, { x, y, modifiers = 0, humanize } = {}) {
    if (humanize?.enabled) {
      const rng = humanize.rng || Math.random;
      const speed = humanize.speed || 'fast';
      const landing = pickTargetPoint({ x, y }, humanize.targetRect || null, rng);
      const from = this._originCursor(tabId, landing.x, landing.y);
      // No overshoot on hover: crossing element edge could fire mouseleave and dismiss menus/tooltips.
      const plan = planCursorPath(from, landing, { speed, rng, allowOvershoot: false });
      await this._dispatchCursorPath(tabId, plan.points, { modifiers });
      await this._maybeBraveDelay(tabId);
      return { hovered: true, x: landing.x, y: landing.y, humanized: true };
    }

    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers,
    });
    this._cursorByTab.set(tabId, { x, y });
    await this._maybeBraveDelay(tabId);
    return { hovered: true, x, y };
  }

  async mouseDrag(tabId, { startX, startY, endX, endY, modifiers = 0, humanize } = {}) {
    if (humanize?.enabled) {
      const rng = humanize.rng || Math.random;
      const speed = humanize.speed || 'fast';
      const from = this._originCursor(tabId, startX, startY);
      const approach = planCursorPath(from, { x: startX, y: startY }, { speed, rng, allowOvershoot: false });
      await this._dispatchCursorPath(tabId, approach.points, { modifiers });
      await this._maybeBraveDelay(tabId);
      await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: startX,
        y: startY,
        button: 'left',
        clickCount: 1,
        modifiers,
      });
      await this._sleep(approach.dwellMs);
      const dragPlan = planCursorPath({ x: startX, y: startY }, { x: endX, y: endY }, { speed, rng, allowOvershoot: false });
      await this._dispatchCursorPath(tabId, dragPlan.points, { modifiers, button: 'left' });
      await this._sleep(dragPlan.dwellMs);
      await this._maybeBraveDelay(tabId);
      await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: endX,
        y: endY,
        button: 'left',
        clickCount: 1,
        modifiers,
      });
      return { dragged: true, from: [startX, startY], to: [endX, endY], humanized: true };
    }

    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: startX,
      y: startY,
      modifiers,
    });
    await this._maybeBraveDelay(tabId);
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: startX,
      y: startY,
      button: 'left',
      clickCount: 1,
      modifiers,
    });
    await this._maybeBraveDelay(tabId);
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: endX,
      y: endY,
      button: 'left',
      modifiers,
    });
    await this._maybeBraveDelay(tabId);
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: endX,
      y: endY,
      button: 'left',
      clickCount: 1,
      modifiers,
    });
    this._cursorByTab.set(tabId, { x: endX, y: endY });
    return { dragged: true, from: [startX, startY], to: [endX, endY] };
  }

  async scroll(tabId, { x = 400, y = 300, direction = 'down', amount = 3, humanize } = {}) {
    const px = (amount || 3) * 120;
    const deltaX = direction === 'left' ? -px : direction === 'right' ? px : 0;
    const deltaY = direction === 'up' ? -px : direction === 'down' ? px : 0;

    if (humanize?.enabled) {
      const rng = humanize.rng || Math.random;
      const speed = humanize.speed || 'fast';
      const ticks = planMomentumScroll({ deltaX, deltaY, speed, rng });
      for (const tick of ticks) {
        if (tick.delayMs > 0) await this._sleep(tick.delayMs);
        await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX: tick.deltaX,
          deltaY: tick.deltaY,
        });
      }
      return { scrolled: true, deltaX, deltaY, ticks: ticks.length, humanized: true };
    }

    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
    return { scrolled: true, deltaX, deltaY };
  }

  async typeText(tabId, text, { humanize } = {}) {
    const str = String(text);
    const chars = [...str];
    const delays = humanize?.enabled
      ? planKeyDelays(str, { speed: humanize.speed || 'fast', rng: humanize.rng || Math.random })
      : null;
    let nonAsciiBuf = '';
    const flushNonAscii = async () => {
      if (!nonAsciiBuf) return;
      const run = nonAsciiBuf;
      nonAsciiBuf = '';
      await this.sendCdp(tabId, 'Input.insertText', { text: run });
    };

    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (delays && i > 0 && delays[i] > 0) {
        await this._sleep(delays[i]);
      }
      if (ch === '\r' || ch === '\n') {
        await flushNonAscii();
        if (ch === '\r' && chars[i + 1] === '\n') i++;
        const enter = SPECIAL_KEYS.Enter;
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...enter, type: 'keyDown' });
        const { text: _t, ...upEnter } = enter;
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...upEnter, type: 'keyUp' });
        continue;
      }
      if (ch === '\t') {
        await flushNonAscii();
        const tab = SPECIAL_KEYS.Tab;
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...tab, type: 'rawKeyDown' });
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...tab, type: 'keyUp' });
        continue;
      }
      const cp = ch.codePointAt(0);
      if (cp >= 0x20 && cp <= 0x7e) {
        await flushNonAscii();
        const entry = US_ASCII_KEY_MAP[ch];
        const base = {
          key: ch,
          code: entry?.code ?? '',
          windowsVirtualKeyCode: entry?.keyCode ?? 0,
          modifiers: entry?.shift ? 8 : 0,
        };
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...base, text: ch, type: 'keyDown' });
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
      } else {
        nonAsciiBuf += ch;
      }
    }
    await flushNonAscii();
    return humanize?.enabled ? { typed: str.length, humanized: true } : { typed: str.length };
  }

  /** Presses one combo ("cmd+a") or a space-separated sequence ("Tab Tab Enter"). */
  async pressKey(tabId, combo, extraModifiers = '', repeat = 1) {
    const count = Math.min(100, Math.max(1, Math.floor(Number(repeat) || 1)));
    const combos = String(combo).trim().split(/\s+/).filter(Boolean);
    const seq = combos.length ? combos : ['Enter'];
    for (let i = 0; i < count; i++) {
      for (const c of seq) {
        const event = describeKey(c, extraModifiers);
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...event, type: event.text ? 'keyDown' : 'rawKeyDown' });
        const { text: _text, commands: _commands, ...upEvent } = event;
        await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...upEvent, type: 'keyUp' });
      }
    }
    return count > 1 ? { pressed: combo, repeat: count } : { pressed: combo };
  }

  /** Sets files on a `<input type="file">` element directly via CDP DOM.setFileInputFiles. */
  async setFileInputFiles(tabId, { selector, files }) {
    if (!selector || typeof selector !== 'string') {
      throw new Error('setFileInputFiles requires a selector');
    }
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('setFileInputFiles requires a non-empty files array');
    }
    const doc = await this.sendCdp(tabId, 'DOM.getDocument', { depth: 1 });
    const rootNodeId = doc?.root?.nodeId;
    if (!rootNodeId) throw new Error('DOM.getDocument returned no root nodeId');
    let found = await this.sendCdp(tabId, 'DOM.querySelector', { nodeId: rootNodeId, selector });
    let nodeId = found?.nodeId || 0;
    if (!nodeId) {
      const pierced = await this.sendCdp(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
      const piercedRootId = pierced?.root?.nodeId;
      if (piercedRootId) {
        found = await this.sendCdp(tabId, 'DOM.querySelector', { nodeId: piercedRootId, selector });
        nodeId = found?.nodeId || 0;
      }
    }
    if (!nodeId) {
      throw new Error(`File input not found for selector: ${selector}`);
    }
    await this.sendCdp(tabId, 'DOM.setFileInputFiles', { nodeId, files });
    return { uploaded: true, mode: 'cdp-file-input', fileCount: files.length };
  }

  /**
   * Resolves the top-level viewport offset of every iframe whose documentElement carries
   * `data-agy-frame-probe="<token>"`, from a single DOM snapshot. Handles duplicate-src and
   * nested iframes. Returns Map<token, { x, y, resolved }>.
   *
   * DOM.getBoxModel quads are relative to the main frame's viewport and already include the
   * position of every ancestor iframe and all scroll offsets (verified against real Chrome), so
   * the offset is the content-box origin of the innermost owner iframe alone: summing the chain
   * or subtracting the page scroll would count them twice.
   */
  async resolveFrameOffsets(tabId, probeTokens) {
    const tokens = [...new Set((probeTokens || []).filter(Boolean))];
    const out = new Map(tokens.map((t) => [t, { x: 0, y: 0, resolved: false }]));
    if (!this.chrome.debugger || tokens.length === 0) return out;
    const doc = await this.sendCdp(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
    if (!doc?.root) return out;

    const wanted = new Set(tokens);
    const owners = new Map(); // token -> backendNodeId of the iframe element that owns the probed document
    const probeOf = (node) => {
      const attrs = node?.attributes;
      if (!Array.isArray(attrs)) return null;
      for (let i = 0; i < attrs.length - 1; i += 2) {
        if (attrs[i] === 'data-agy-frame-probe' && wanted.has(attrs[i + 1])) return attrs[i + 1];
      }
      return null;
    };
    const walk = (node, ownerId) => {
      if (!node || owners.size === wanted.size) return;
      const token = probeOf(node);
      if (token && ownerId && !owners.has(token)) owners.set(token, ownerId);
      if (node.contentDocument) walk(node.contentDocument, node.backendNodeId || ownerId);
      for (const sr of node.shadowRoots || []) walk(sr, ownerId);
      for (const child of node.children || []) walk(child, ownerId);
    };
    walk(doc.root, 0);

    for (const [token, backendNodeId] of owners) {
      const box = await this.sendCdp(tabId, 'DOM.getBoxModel', { backendNodeId }).catch(() => null);
      const content = box?.model?.content;
      if (Array.isArray(content) && content.length >= 2) {
        out.set(token, { x: Math.round(content[0]), y: Math.round(content[1]), resolved: true });
      }
    }
    return out;
  }

  async resolveFrameOffset(tabId, probeToken) {
    if (!probeToken) return { x: 0, y: 0, resolved: false };
    return (await this.resolveFrameOffsets(tabId, [probeToken])).get(probeToken) ?? { x: 0, y: 0, resolved: false };
  }

  isAttached(tabId) {
    return this._attachedTabs.has(tabId);
  }

  hasViewportOverride(tabId) {
    return this._emulatedViewports.has(tabId);
  }

  /**
   * Screenshots are returned in CSS pixels so coordinates read off the image can be passed
   * straight to click/scroll (CDP input is CSS px; captureVisibleTab is device px, 2x on Retina).
   * `getCssViewport` should resolve { width, height } of the page viewport in CSS px.
   */
  async captureScreenshot(
    tabId,
    { region, fullPage = false, preferCdp = false, getCssViewport, format = 'png', quality = 78 } = {},
  ) {
    const useJpeg = format === 'jpeg';
    const clampedQuality = Math.min(100, Math.max(10, Math.round(Number(quality) || 78)));
    const tab = await this.chrome.tabs.get(tabId);
    // captureVisibleTab reads the real window surface, which no longer matches the page's CSS
    // viewport once device metrics are emulated; the debugger renders the emulated viewport itself.
    const useCdpForBackground =
      (!tab.active || preferCdp || this._emulatedViewports.has(tabId)) && Boolean(this.chrome.debugger);
    const justActivated = !tab.active && !this.chrome.debugger;
    if (justActivated) {
      await this.chrome.tabs.update(tabId, { active: true });
    }
    const css = (await getCssViewport?.().catch(() => null)) || null;
    const viewportWidth = css?.width || tab.width || 1280;
    const viewportHeight = css?.height || tab.height || 800;

    if (fullPage && this.chrome.debugger) {
      const MAX_FULL_WIDTH = 4096;
      const MAX_FULL_HEIGHT = 16000;
      const dpr = Math.max(1, Number(css?.dpr) || 1);
      const metrics = await this.sendCdp(tabId, 'Page.getLayoutMetrics').catch(() => null);
      const rawW = metrics?.cssContentSize?.width ?? metrics?.contentSize?.width ?? viewportWidth;
      const rawH = metrics?.cssContentSize?.height ?? metrics?.contentSize?.height ?? viewportHeight;
      const clipW = Math.min(MAX_FULL_WIDTH, Math.max(1, Math.round(rawW)));
      const clipH = Math.min(MAX_FULL_HEIGHT, Math.max(1, Math.round(rawH)));
      const clipScale = dpr > 1 ? Math.round((1 / dpr) * 1000) / 1000 : 1;
      const shot = await this.sendCdp(tabId, 'Page.captureScreenshot', {
        format: useJpeg ? 'jpeg' : 'png',
        ...(useJpeg ? { quality: clampedQuality } : {}),
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: clipW, height: clipH, scale: clipScale },
      });
      if (typeof shot?.data !== 'string' || !shot.data) {
        throw new Error('Full-page capture returned empty screenshot');
      }
      const mimeType = useJpeg ? 'image/jpeg' : 'image/png';
      let base64Data = shot.data;
      let size = imageSize(base64Data, mimeType);
      if (size && (size.width > MAX_FULL_WIDTH || size.height > MAX_FULL_HEIGHT) && this.imageScaler) {
        try {
          base64Data = await this.imageScaler(base64Data, clipW, clipH, { mimeType, quality: clampedQuality });
          size = imageSize(base64Data, mimeType) ?? { width: clipW, height: clipH };
        } catch {
          // keep captured image
        }
      }
      return {
        base64Data,
        mimeType,
        viewportWidth,
        viewportHeight,
        fullPage: true,
        truncated: rawH > MAX_FULL_HEIGHT || rawW > MAX_FULL_WIDTH,
        imageWidth: size?.width,
        imageHeight: size?.height,
        coordinateScale: size ? Math.round((size.width / clipW) * 1000) / 1000 : 1,
      };
    }

    if (Array.isArray(region) && region.length === 4 && this.chrome.debugger) {
      const [x0, y0, x1, y1] = region;
      const clipW = Math.max(1, x1 - x0);
      const clipH = Math.max(1, y1 - y0);
      // Page.captureScreenshot clips are document-relative; region is viewport-relative.
      const metrics = await this.sendCdp(tabId, 'Page.getLayoutMetrics').catch(() => null);
      const pageX = metrics?.cssVisualViewport?.pageX ?? 0;
      const pageY = metrics?.cssVisualViewport?.pageY ?? 0;
      const shot = await this.sendCdp(tabId, 'Page.captureScreenshot', {
        format: useJpeg ? 'jpeg' : 'png',
        ...(useJpeg ? { quality: clampedQuality } : {}),
        clip: { x: x0 + pageX, y: y0 + pageY, width: clipW, height: clipH, scale: 1 },
      });
      const mimeType = useJpeg ? 'image/jpeg' : 'image/png';
      const size = imageSize(shot.data, mimeType);
      return {
        base64Data: shot.data,
        mimeType,
        viewportWidth,
        viewportHeight,
        region,
        imageWidth: size?.width,
        imageHeight: size?.height,
      };
    }

    const captureOpts = useJpeg ? { format: 'jpeg', quality: clampedQuality } : { format: 'png' };
    let mimeType = useJpeg ? 'image/jpeg' : 'image/png';
    let base64Data;
    if (useCdpForBackground) {
      const shot = await this.sendCdp(tabId, 'Page.captureScreenshot', captureOpts);
      if (typeof shot?.data !== 'string' || !shot.data) {
        throw new Error('Debugger capture returned empty screenshot');
      }
      base64Data = shot.data;
    } else {
      if (justActivated && this.activatePaintDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.activatePaintDelayMs));
      }
      try {
        const dataUrl = await this.chrome.tabs.captureVisibleTab(tab.windowId, captureOpts);
        mimeType = /^data:(image\/(?:png|jpeg));base64,/i.exec(dataUrl)?.[1]?.toLowerCase() || mimeType;
        base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
      } catch (captureErr) {
        // captureVisibleTab reads back the window's on-screen surface, which fails
        // ("image readback failed") when the window is occluded, minimized or in the
        // background. The debugger renders the tab itself, so it still works there.
        if (!this.chrome.debugger) throw captureErr;
        let shot;
        try {
          shot = await this.sendCdp(tabId, 'Page.captureScreenshot', captureOpts);
        } catch (cdpErr) {
          throw new Error(`${captureErr?.message || captureErr} (debugger capture also failed: ${cdpErr?.message || cdpErr})`);
        }
        if (typeof shot?.data !== 'string' || !shot.data) throw captureErr;
        base64Data = shot.data;
      }
    }
    let size = imageSize(base64Data, mimeType);
    if (size && size.width > viewportWidth * 1.01 && this.imageScaler) {
      try {
        base64Data = await this.imageScaler(base64Data, viewportWidth, viewportHeight, {
          mimeType,
          quality: clampedQuality,
        });
        size = imageSize(base64Data, mimeType) ?? { width: viewportWidth, height: viewportHeight };
      } catch {
        // keep device-pixel image; coordinateScale below tells the agent how to convert
      }
    }
    const coordinateScale = size ? Math.round((size.width / viewportWidth) * 1000) / 1000 : 1;
    return {
      base64Data,
      mimeType,
      viewportWidth,
      viewportHeight,
      imageWidth: size?.width,
      imageHeight: size?.height,
      // image px per CSS px; 1 means image coordinates can be used for clicks as-is
      coordinateScale,
    };
  }

  async setEmulation(
    tabId,
    { viewport, color_scheme, reduced_motion, timezone, locale, user_agent, reset = false } = {},
  ) {
    if (reset) {
      await this.sendCdp(tabId, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
      await this.sendCdp(tabId, 'Emulation.setEmulatedMedia', { media: '', features: [] }).catch(() => {});
      await this.sendCdp(tabId, 'Emulation.setTimezoneOverride', { timezoneId: '' }).catch(() => {});
      await this.sendCdp(tabId, 'Emulation.setLocaleOverride', { locale: '' }).catch(() => {});
      await this.sendCdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
      this._emulatedMedia.delete(tabId);
      this._emulatedViewports.delete(tabId);
      this.unpin(tabId, 'emulate');
      return { reset: true, tabId };
    }

    const applied = {};
    // A failed or empty call must not drop the pin an earlier successful emulate still relies on.
    const alreadyPinned = Boolean(this._pinnedTabs.get(tabId)?.has('emulate'));
    this.pin(tabId, 'emulate');
    try {
      if (viewport && typeof viewport === 'object') {
        const width = Math.min(4096, Math.max(100, Math.round(Number(viewport.width) || 1280)));
        const height = Math.min(4096, Math.max(100, Math.round(Number(viewport.height) || 800)));
        const deviceScaleFactor = Math.min(4, Math.max(0.5, Number(viewport.deviceScaleFactor) || 1));
        const mobile = Boolean(viewport.mobile);
        await this.sendCdp(tabId, 'Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor,
          mobile,
        });
        applied.viewport = { width, height, deviceScaleFactor, mobile };
        this._emulatedViewports.set(tabId, applied.viewport);
      }

      if (color_scheme || reduced_motion) {
        const merged = { ...(this._emulatedMedia.get(tabId) || {}) };
        if (color_scheme) merged.color_scheme = String(color_scheme);
        if (reduced_motion) merged.reduced_motion = String(reduced_motion);
        const features = [];
        if (merged.color_scheme) features.push({ name: 'prefers-color-scheme', value: merged.color_scheme });
        if (merged.reduced_motion) features.push({ name: 'prefers-reduced-motion', value: merged.reduced_motion });
        await this.sendCdp(tabId, 'Emulation.setEmulatedMedia', { features });
        this._emulatedMedia.set(tabId, merged);
        if (color_scheme) applied.color_scheme = merged.color_scheme;
        if (reduced_motion) applied.reduced_motion = merged.reduced_motion;
      }

      if (typeof timezone === 'string' && timezone.trim()) {
        await this.sendCdp(tabId, 'Emulation.setTimezoneOverride', { timezoneId: timezone.trim() });
        applied.timezone = timezone.trim();
      }
      if (typeof locale === 'string' && locale.trim()) {
        await this.sendCdp(tabId, 'Emulation.setLocaleOverride', { locale: locale.trim() });
        applied.locale = locale.trim();
      }
      if (typeof user_agent === 'string' && user_agent.trim()) {
        await this.sendCdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: user_agent.trim() });
        applied.user_agent = user_agent.trim();
      }
    } catch (err) {
      if (!alreadyPinned && Object.keys(applied).length === 0) this.unpin(tabId, 'emulate');
      throw err;
    }

    if (Object.keys(applied).length === 0) {
      if (!alreadyPinned) this.unpin(tabId, 'emulate');
      throw new Error('emulate requires at least one override (viewport, color_scheme, reduced_motion, timezone, locale, user_agent) or reset=true');
    }
    return { emulated: true, tabId, applied };
  }

  async printToPdf(
    tabId,
    { landscape = false, printBackground = true, scale = 1, paperWidth, paperHeight, pageRanges, preferCSSPageSize = false } = {},
  ) {
    const params = {
      landscape: Boolean(landscape),
      printBackground: printBackground !== false,
      scale: Math.min(2, Math.max(0.1, Number(scale) || 1)),
      preferCSSPageSize: Boolean(preferCSSPageSize),
    };
    if (typeof paperWidth === 'number' && Number.isFinite(paperWidth)) params.paperWidth = paperWidth;
    if (typeof paperHeight === 'number' && Number.isFinite(paperHeight)) params.paperHeight = paperHeight;
    if (typeof pageRanges === 'string' && pageRanges.trim()) params.pageRanges = pageRanges.trim();
    const res = await this.sendCdp(tabId, 'Page.printToPDF', params);
    if (typeof res?.data !== 'string' || !res.data) {
      throw new Error('Page.printToPDF returned empty data');
    }
    return { base64Data: res.data, mimeType: 'application/pdf' };
  }
}

/** Reads width/height from a base64 PNG's IHDR without decoding the image. */
export function pngSize(base64) {
  try {
    const head = atob(String(base64).slice(0, 44));
    if (head.length < 24 || head.slice(1, 4) !== 'PNG') return null;
    const u32 = (o) => ((head.charCodeAt(o) << 24) | (head.charCodeAt(o + 1) << 16) | (head.charCodeAt(o + 2) << 8) | head.charCodeAt(o + 3)) >>> 0;
    return { width: u32(16), height: u32(20) };
  } catch {
    return null;
  }
}

/** Reads width/height from a base64 JPEG's SOF marker without decoding the image. */
export function jpegSize(base64) {
  try {
    const bin = atob(String(base64).slice(0, 8192));
    if (bin.length < 4 || bin.charCodeAt(0) !== 0xff || bin.charCodeAt(1) !== 0xd8) return null;
    let i = 2;
    while (i + 9 < bin.length) {
      if (bin.charCodeAt(i) !== 0xff) break;
      const marker = bin.charCodeAt(i + 1);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = (bin.charCodeAt(i + 5) << 8) | bin.charCodeAt(i + 6);
        const width = (bin.charCodeAt(i + 7) << 8) | bin.charCodeAt(i + 8);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      const segLen = (bin.charCodeAt(i + 2) << 8) | bin.charCodeAt(i + 3);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
    return null;
  } catch {
    return null;
  }
}

export function imageSize(base64, mimeType = 'image/png') {
  return mimeType === 'image/jpeg' ? jpegSize(base64) || pngSize(base64) : pngSize(base64) || jpegSize(base64);
}

/** Default scaler for MV3 service workers (OffscreenCanvas + createImageBitmap). */
export async function scalePngWithOffscreenCanvas(base64, width, height, { mimeType = 'image/png', quality = 78 } = {}) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }), {
    resizeWidth: w,
    resizeHeight: h,
    resizeQuality: 'high',
  });
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const blobOpts = mimeType === 'image/jpeg' ? { type: 'image/jpeg', quality: quality / 100 } : { type: 'image/png' };
  const out = new Uint8Array(await (await canvas.convertToBlob(blobOpts)).arrayBuffer());
  let str = '';
  for (let i = 0; i < out.length; i += 0x8000) str += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return btoa(str);
}
