const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
};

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

export class CdpInputController {
  constructor({ chromeApi, idleDetachMs = 25_000 }) {
    this.chrome = chromeApi;
    this.idleDetachMs = idleDetachMs;
    this._attachedTabs = new Map();
    this._pinnedTabs = new Set(); // kept attached (no idle detach) while CDP monitoring is on

    this.chrome.debugger?.onDetach?.addListener?.((source) => {
      if (source?.tabId) {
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
      await this.chrome.debugger.attach({ tabId }, '1.3');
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

  async sendCdp(tabId, method, params = {}) {
    await this._ensureAttached(tabId);
    return this.chrome.debugger.sendCommand({ tabId }, method, params);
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

  async pressKey(tabId, combo, extraModifiers = '') {
    const tokens = String(combo).trim().split('+').filter(Boolean);
    const keyToken = tokens.pop() || 'Enter';
    const modMask = parseModifierMask([...tokens, extraModifiers].filter(Boolean).join('+'));
    const special = SPECIAL_KEYS[keyToken] || {
      key: keyToken.length === 1 ? keyToken : keyToken,
      code: keyToken.length === 1 ? `Key${keyToken.toUpperCase()}` : keyToken,
      windowsVirtualKeyCode: keyToken.length === 1 ? keyToken.toUpperCase().charCodeAt(0) : 0,
    };

    await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      modifiers: modMask,
      ...special,
    });
    await this.sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: modMask,
      ...special,
    });
    return { pressed: combo };
  }

  async captureScreenshot(tabId, { region } = {}) {
    const tab = await this.chrome.tabs.get(tabId);
    if (!tab.active) {
      await this.chrome.tabs.update(tabId, { active: true });
    }

    if (Array.isArray(region) && region.length === 4 && this.chrome.debugger) {
      const [x0, y0, x1, y1] = region;
      const clipW = Math.max(1, x1 - x0);
      const clipH = Math.max(1, y1 - y0);
      const shot = await this.sendCdp(tabId, 'Page.captureScreenshot', {
        format: 'png',
        clip: { x: x0, y: y0, width: clipW, height: clipH, scale: 1 },
      });
      return {
        base64Data: shot.data,
        mimeType: 'image/png',
        viewportWidth: tab.width || clipW,
        viewportHeight: tab.height || clipH,
        region,
      };
    }

    const dataUrl = await this.chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    return {
      base64Data,
      mimeType: 'image/png',
      viewportWidth: tab.width || 1280,
      viewportHeight: tab.height || 800,
    };
  }
}
