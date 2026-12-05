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

// macOS ignores Cmd shortcuts sent as raw key events; CDP needs the editing command.
const MAC_EDIT_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

/** Builds a CDP Input.dispatchKeyEvent payload (without `type`) for a combo like "shift+a". */
export function describeKey(combo, extraModifiers = '') {
  const raw = String(combo);
  // "+" alone or a trailing "+" (e.g. "ctrl++") means the plus key itself
  const tokens = raw === '+' ? ['+'] : raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+');
  const keyToken = tokens.pop() || 'Enter';
  const modifiers = parseModifierMask([...tokens, extraModifiers].filter(Boolean).join('+'));
  const hasShift = (modifiers & 8) !== 0;
  const hasCtrlOrMeta = (modifiers & (2 | 4)) !== 0;

  const special = SPECIAL_KEYS[KEY_ALIASES[keyToken.toLowerCase()] ?? keyToken];
  if (special) {
    const event = { ...special, modifiers };
    if (hasCtrlOrMeta) delete event.text;
    return event;
  }

  if (keyToken.length === 1) {
    const ch = keyToken;
    const isLetter = /[a-z]/i.test(ch);
    const key = isLetter ? (hasShift ? ch.toUpperCase() : ch.toLowerCase()) : ch;
    const event = {
      key,
      code: isLetter ? `Key${ch.toUpperCase()}` : /[0-9]/.test(ch) ? `Digit${ch}` : '',
      windowsVirtualKeyCode: isLetter || /[0-9]/.test(ch) ? ch.toUpperCase().charCodeAt(0) : 0,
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
  return { key: keyToken, code: keyToken, windowsVirtualKeyCode: 0, modifiers };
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
  constructor({ chromeApi, idleDetachMs = 25_000, imageScaler, activatePaintDelayMs = 120 } = {}) {
    this.chrome = chromeApi;
    // A tab that was just brought to the front has no composited frame yet.
    this.activatePaintDelayMs = activatePaintDelayMs;
    this.imageScaler =
      imageScaler !== undefined
        ? imageScaler
        : typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function'
          ? scalePngWithOffscreenCanvas
          : null;
    this.idleDetachMs = idleDetachMs;
    this._attachedTabs = new Map();
    this._attaching = new Map(); // tabId -> in-flight attach promise
    this._pinnedTabs = new Set(); // kept attached (no idle detach) while CDP monitoring is on
    this._dialogs = new Map(); // tabId -> open JavaScript dialog
    this._dialogWaiters = new Map(); // tabId -> Set<(dialog) => void>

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
        const timer = this._attachedTabs.get(source.tabId);
        if (timer) clearTimeout(timer);
        this._attachedTabs.delete(source.tabId);
      }
    });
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
        })().finally(() => this._attaching.delete(tabId));
        this._attaching.set(tabId, inFlight);
      }
      await inFlight;
    }
    const prevTimer = this._attachedTabs.get(tabId);
    if (prevTimer) clearTimeout(prevTimer);
    let timer = null;
    if (!this._pinnedTabs.has(tabId)) {
      timer = setTimeout(() => {
        void this.detach(tabId);
      }, this.idleDetachMs);
      timer.unref?.();
    }
    this._attachedTabs.set(tabId, timer);
  }

  pin(tabId) {
    this._pinnedTabs.add(tabId);
    const timer = this._attachedTabs.get(tabId);
    if (timer) {
      clearTimeout(timer);
      this._attachedTabs.set(tabId, null);
    }
  }

  unpin(tabId) {
    if (!this._pinnedTabs.delete(tabId)) return;
    if (this._attachedTabs.has(tabId)) {
      const timer = setTimeout(() => void this.detach(tabId), this.idleDetachMs);
      timer.unref?.();
      this._attachedTabs.set(tabId, timer);
    }
  }

  async detach(tabId) {
    this._dialogs.delete(tabId);
    this._pinnedTabs.delete(tabId);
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

  async sendCdp(tabId, method, params = {}) {
    await this._ensureAttached(tabId);
    if (!method.startsWith('Input.') && method !== 'Runtime.evaluate') {
      return this.chrome.debugger.sendCommand({ tabId }, method, params);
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
      return await Promise.race([this.chrome.debugger.sendCommand({ tabId }, method, params), dialogOpened]);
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

  async mouseClick(tabId, { x, y, button = 'left', clickCount = 1, modifiers = 0 }) {
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers,
    });
    for (let c = 1; c <= clickCount; c++) {
      await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: c,
        modifiers,
      });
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

  async mouseHover(tabId, { x, y, modifiers = 0 }) {
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers,
    });
    return { hovered: true, x, y };
  }

  async mouseDrag(tabId, { startX, startY, endX, endY, modifiers = 0 }) {
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: startX,
      y: startY,
      modifiers,
    });
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: startX,
      y: startY,
      button: 'left',
      clickCount: 1,
      modifiers,
    });
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: endX,
      y: endY,
      button: 'left',
      modifiers,
    });
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: endX,
      y: endY,
      button: 'left',
      clickCount: 1,
      modifiers,
    });
    return { dragged: true, from: [startX, startY], to: [endX, endY] };
  }

  async scroll(tabId, { x = 400, y = 300, direction = 'down', amount = 3 }) {
    const px = (amount || 3) * 120;
    const deltaX = direction === 'left' ? -px : direction === 'right' ? px : 0;
    const deltaY = direction === 'up' ? -px : direction === 'down' ? px : 0;
    await this.sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
    return { scrolled: true, deltaX, deltaY };
  }

  async typeText(tabId, text) {
    await this.sendCdp(tabId, 'Input.insertText', { text: String(text) });
    return { typed: String(text).length };
  }

  /** Presses one combo ("cmd+a") or a space-separated sequence ("Tab Tab Enter"). */
  async pressKey(tabId, combo, extraModifiers = '') {
    const combos = String(combo).trim().split(/\s+/).filter(Boolean);
    for (const c of combos.length ? combos : ['Enter']) {
      const event = describeKey(c, extraModifiers);
      await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...event, type: event.text ? 'keyDown' : 'rawKeyDown' });
      const { text: _text, commands: _commands, ...upEvent } = event;
      await this.sendCdp(tabId, 'Input.dispatchKeyEvent', { ...upEvent, type: 'keyUp' });
    }
    return { pressed: combo };
  }

  /**
   * Screenshots are returned in CSS pixels so coordinates read off the image can be passed
   * straight to click/scroll (CDP input is CSS px; captureVisibleTab is device px, 2x on Retina).
   * `getCssViewport` should resolve { width, height } of the page viewport in CSS px.
   */
  async captureScreenshot(tabId, { region, getCssViewport, format = 'png', quality = 78 } = {}) {
    const useJpeg = format === 'jpeg';
    const clampedQuality = Math.min(100, Math.max(10, Math.round(Number(quality) || 78)));
    const tab = await this.chrome.tabs.get(tabId);
    const justActivated = !tab.active;
    if (justActivated) {
      await this.chrome.tabs.update(tabId, { active: true });
    }
    const css = (await getCssViewport?.().catch(() => null)) || null;
    const viewportWidth = css?.width || tab.width || 1280;
    const viewportHeight = css?.height || tab.height || 800;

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
    if (justActivated && this.activatePaintDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.activatePaintDelayMs));
    }
    let mimeType = useJpeg ? 'image/jpeg' : 'image/png';
    let base64Data;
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
