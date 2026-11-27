(function initAgyOverlay(globalScope) {
  if (globalScope.__agyOverlay) return;

  const HOST_ID = '__antigravity-chrome-overlay';
  const shadowRoots = new WeakMap();
  const msg = (key, fallback) => globalScope.chrome?.i18n?.getMessage?.(key) || fallback;
  let hideTimer = null;

  function ensureHost(doc) {
    let host = doc.getElementById(HOST_ID);
    if (host) return host;

    host = doc.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    // closed: page scripts cannot reach the Stop button (Stop is latched until Resume)
    const shadow = host.attachShadow({ mode: 'closed' });
    shadowRoots.set(host, shadow);
    shadow.innerHTML = `
      <style>
        .frame {
          position: fixed;
          inset: 0;
          border: 3px solid rgba(56, 189, 248, 0.85);
          box-shadow: inset 0 0 18px rgba(129, 140, 248, 0.45);
          pointer-events: none;
          transition: opacity 180ms ease;
        }
        .pill {
          position: fixed;
          right: 16px;
          bottom: 16px;
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 6px 12px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.92);
          color: #f8fafc;
          font: 500 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
          border: 1px solid rgba(56, 189, 248, 0.5);
          pointer-events: auto;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #38bdf8;
          box-shadow: 0 0 8px #38bdf8;
        }
        button {
          all: unset;
          cursor: pointer;
          padding: 2px 8px;
          border-radius: 999px;
          background: rgba(239, 68, 68, 0.22);
          color: #fca5a5;
          font-weight: 600;
        }
        button:hover {
          background: rgba(239, 68, 68, 0.4);
          color: #ffffff;
        }
      </style>
      <div class="frame"></div>
      <div class="pill">
        <span class="dot"></span>
        <span class="label"></span>
        <button type="button" class="stop-btn"></button>
      </div>
    `;

    shadow.querySelector('.label').textContent = msg('overlayActive', 'Antigravity active');
    shadow.querySelector('.stop-btn').textContent = msg('btnStop', 'Stop');
    shadow.querySelector('.stop-btn')?.addEventListener('click', () => {
      hide(doc);
      try {
        globalScope.chrome?.runtime?.sendMessage({ type: 'agy:user-stop' });
      } catch {
        // ignore if extension context invalidated
      }
    });

    (doc.documentElement || doc.body)?.appendChild(host);
    return host;
  }

  function show(label = msg('overlayActive', 'Antigravity active'), autoHideMs = 4000, doc = globalScope.document) {
    if (!doc) return;
    const host = ensureHost(doc);
    const labelEl = shadowRoots.get(host)?.querySelector('.label');
    if (labelEl) labelEl.textContent = label;
    if (hideTimer) clearTimeout(hideTimer);
    if (autoHideMs > 0) {
      hideTimer = setTimeout(() => hide(doc), autoHideMs);
    }
  }

  function hide(doc = globalScope.document) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    doc?.getElementById(HOST_ID)?.remove();
  }

  globalScope.__agyOverlay = { show, hide };

  globalScope.chrome?.runtime?.onMessage?.addListener((msg) => {
    if (msg?.type === 'agy:overlay-show') {
      show(msg.label, msg.autoHideMs);
    } else if (msg?.type === 'agy:overlay-hide') {
      hide();
    }
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
