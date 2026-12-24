(function initAgyOverlay(globalScope) {
  if (globalScope.__agyOverlay) return;

  const HOST_ID = '__antigravity-chrome-overlay';
  const shadowRoots = new WeakMap();
  const msg = (key, fallback) => globalScope.chrome?.i18n?.getMessage?.(key) || fallback;
  let hideTimer = null;
  let removeTimer = null;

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
        @keyframes agy-border-flow {
          0% { background-position: 0% 50%; }
          50% { background-position: 100% 50%; }
          100% { background-position: 0% 50%; }
        }
        @keyframes agy-glow-pulse {
          0%, 100% {
            box-shadow:
              inset 0 0 22px rgba(56, 189, 248, 0.42),
              inset 0 0 56px rgba(59, 130, 246, 0.22);
          }
          50% {
            box-shadow:
              inset 0 0 34px rgba(56, 189, 248, 0.62),
              inset 0 0 84px rgba(99, 102, 241, 0.30);
          }
        }
        @keyframes agy-beacon {
          0% { transform: scale(1); opacity: 0.8; }
          100% { transform: scale(2.4); opacity: 0; }
        }
        .root {
          position: fixed;
          inset: 0;
          pointer-events: none;
          opacity: 1;
          transition: opacity 220ms ease;
        }
        .root.hiding {
          opacity: 0;
        }
        /* Animated multi-stop blue gradient frame around the viewport */
        .border-ring {
          position: fixed;
          inset: 0;
          padding: 4px;
          background: linear-gradient(
            125deg,
            #38bdf8,
            #3b82f6,
            #6366f1,
            #0ea5e9,
            #2563eb,
            #38bdf8
          );
          background-size: 300% 300%;
          animation: agy-border-flow 4.5s ease infinite;
          -webkit-mask:
            linear-gradient(#fff 0 0) content-box,
            linear-gradient(#fff 0 0);
          -webkit-mask-composite: xor;
          mask:
            linear-gradient(#fff 0 0) content-box,
            linear-gradient(#fff 0 0);
          mask-composite: exclude;
          pointer-events: none;
        }
        /* Soft inner radial/edge blue glow */
        .glow {
          position: fixed;
          inset: 0;
          pointer-events: none;
          animation: agy-glow-pulse 2.8s ease-in-out infinite;
          background:
            linear-gradient(180deg, rgba(56, 189, 248, 0.14) 0%, transparent 48px),
            linear-gradient(0deg, rgba(59, 130, 246, 0.16) 0%, transparent 56px),
            linear-gradient(90deg, rgba(56, 189, 248, 0.12) 0%, transparent 44px),
            linear-gradient(270deg, rgba(99, 102, 241, 0.12) 0%, transparent 44px);
        }
        .pill {
          position: fixed;
          left: 50%;
          bottom: 18px;
          transform: translateX(-50%);
          display: inline-flex;
          align-items: center;
          gap: 10px;
          padding: 7px 10px 7px 14px;
          border-radius: 999px;
          background: linear-gradient(135deg, rgba(15, 23, 42, 0.92), rgba(23, 37, 84, 0.92));
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          color: #f8fafc;
          font: 500 12.5px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          letter-spacing: -0.01em;
          box-shadow:
            0 10px 28px rgba(2, 6, 23, 0.48),
            0 0 0 1px rgba(56, 189, 248, 0.6),
            0 0 18px rgba(59, 130, 246, 0.35);
          pointer-events: auto;
          white-space: nowrap;
        }
        .beacon {
          position: relative;
          width: 9px;
          height: 9px;
          flex: 0 0 9px;
        }
        .beacon::before {
          content: "";
          position: absolute;
          inset: 0;
          border-radius: 50%;
          background: rgba(56, 189, 248, 0.75);
          animation: agy-beacon 1.6s cubic-bezier(0.2, 0.6, 0.35, 1) infinite;
        }
        .beacon::after {
          content: "";
          position: absolute;
          inset: 0;
          border-radius: 50%;
          background: linear-gradient(135deg, #7dd3fc, #3b82f6);
          box-shadow: 0 0 8px #38bdf8;
        }
        .label {
          max-width: 320px;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        button {
          all: unset;
          cursor: pointer;
          padding: 3px 10px;
          border-radius: 999px;
          background: rgba(239, 68, 68, 0.24);
          border: 1px solid rgba(248, 113, 113, 0.45);
          color: #fecaca;
          font-size: 11.5px;
          font-weight: 600;
          transition: background 140ms ease, color 140ms ease;
        }
        button:hover {
          background: rgba(239, 68, 68, 0.55);
          color: #ffffff;
        }
        .prompt-card {
          position: fixed;
          left: 50%;
          bottom: 64px;
          transform: translateX(-50%);
          max-width: min(460px, calc(100vw - 32px));
          padding: 14px 16px;
          border-radius: 14px;
          background: linear-gradient(135deg, rgba(15, 23, 42, 0.96), rgba(30, 41, 59, 0.96));
          backdrop-filter: blur(14px);
          -webkit-backdrop-filter: blur(14px);
          color: #f8fafc;
          font: 500 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          box-shadow:
            0 16px 36px rgba(2, 6, 23, 0.6),
            0 0 0 1px rgba(56, 189, 248, 0.65);
          pointer-events: auto;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .prompt-text {
          white-space: pre-wrap;
          word-break: break-word;
        }
        .prompt-actions {
          display: flex;
          justify-content: flex-end;
          gap: 8px;
        }
        .prompt-btn-continue {
          background: rgba(56, 189, 248, 0.25);
          border: 1px solid rgba(56, 189, 248, 0.7);
          color: #e0f2fe;
          padding: 5px 14px;
        }
        .prompt-btn-continue:hover {
          background: rgba(56, 189, 248, 0.5);
          color: #ffffff;
        }
        .prompt-btn-cancel {
          background: rgba(148, 163, 184, 0.2);
          border: 1px solid rgba(148, 163, 184, 0.45);
          color: #e2e8f0;
          padding: 5px 14px;
        }
        .prompt-btn-cancel:hover {
          background: rgba(148, 163, 184, 0.4);
          color: #ffffff;
        }
        @media (prefers-reduced-motion: reduce) {
          .border-ring, .glow, .beacon::before {
            animation: none;
          }
          .glow {
            box-shadow:
              inset 0 0 24px rgba(56, 189, 248, 0.45),
              inset 0 0 56px rgba(59, 130, 246, 0.22);
          }
        }
      </style>
      <div class="root">
        <div class="glow"></div>
        <div class="border-ring"></div>
        <div class="pill">
          <span class="beacon" aria-hidden="true"></span>
          <span class="label"></span>
          <button type="button" class="stop-btn"></button>
        </div>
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

  function show(label = msg('overlayActive', 'Antigravity active'), autoHideMs = 12000, doc = globalScope.document) {
    if (!doc) return;
    if (removeTimer) {
      clearTimeout(removeTimer);
      removeTimer = null;
    }
    const host = ensureHost(doc);
    const shadow = shadowRoots.get(host);
    shadow?.querySelector('.root')?.classList?.remove('hiding');
    const labelEl = shadow?.querySelector('.label');
    if (labelEl) labelEl.textContent = label;
    if (hideTimer) clearTimeout(hideTimer);
    if (autoHideMs > 0) {
      hideTimer = setTimeout(() => hide(doc), autoHideMs);
    }
  }

  function clearPrompt(doc = globalScope.document) {
    const host = doc?.getElementById(HOST_ID);
    const shadow = host ? shadowRoots.get(host) : null;
    shadow?.querySelector('.prompt-card')?.remove();
  }

  function showPrompt({ requestId, message: promptText } = {}, doc = globalScope.document) {
    if (!doc) return;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (removeTimer) {
      clearTimeout(removeTimer);
      removeTimer = null;
    }
    const host = ensureHost(doc);
    const shadow = shadowRoots.get(host);
    const root = shadow?.querySelector('.root');
    if (!root) return;
    root.classList?.remove('hiding');
    shadow.querySelector('.prompt-card')?.remove();

    const card = doc.createElement('div');
    card.className = 'prompt-card';
    const textEl = doc.createElement('div');
    textEl.className = 'prompt-text';
    textEl.textContent = String(promptText || 'Action required in this tab.');
    const actions = doc.createElement('div');
    actions.className = 'prompt-actions';

    const respond = (action) => {
      clearPrompt(doc);
      try {
        globalScope.chrome?.runtime?.sendMessage({
          type: 'agy:user-action-response',
          requestId,
          action,
        });
      } catch {
        // ignore if extension context invalidated
      }
    };

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'prompt-btn-cancel';
    cancelBtn.textContent = msg('btnCancel', 'Cancel');
    cancelBtn.addEventListener('click', () => respond('cancel'));

    const continueBtn = doc.createElement('button');
    continueBtn.type = 'button';
    continueBtn.className = 'prompt-btn-continue';
    continueBtn.textContent = msg('btnContinue', 'Continue');
    continueBtn.addEventListener('click', () => respond('continue'));

    actions.appendChild(cancelBtn);
    actions.appendChild(continueBtn);
    card.appendChild(textEl);
    card.appendChild(actions);
    root.appendChild(card);
  }

  function hide(doc = globalScope.document) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    const host = doc?.getElementById(HOST_ID);
    if (!host) return;
    const root = shadowRoots.get(host)?.querySelector('.root');
    if (root && typeof globalScope.setTimeout === 'function') {
      root.classList.add('hiding');
      if (removeTimer) clearTimeout(removeTimer);
      removeTimer = setTimeout(() => {
        removeTimer = null;
        doc?.getElementById(HOST_ID)?.remove();
      }, 220);
      return;
    }
    host.remove();
  }

  // While the agent captures or clicks, the overlay must not appear in the screenshot and
  // the pill must not swallow a click aimed at the page underneath it.
  let suspendTimer = null;

  function resume(doc = globalScope.document) {
    if (suspendTimer) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
    const host = doc?.getElementById(HOST_ID);
    if (!host) return;
    host.style.visibility = '';
    const pill = shadowRoots.get(host)?.querySelector('.pill');
    if (pill) pill.style.pointerEvents = '';
  }

  /** Returns true when the overlay was hidden and a repaint is needed before capturing. */
  function suspend({ hide: hideIt = false, maxMs = 5000 } = {}, doc = globalScope.document) {
    const host = doc?.getElementById(HOST_ID);
    if (!host) return false;
    const pill = shadowRoots.get(host)?.querySelector('.pill');
    if (pill) pill.style.pointerEvents = 'none';
    if (hideIt) host.style.visibility = 'hidden';
    if (suspendTimer) clearTimeout(suspendTimer);
    // Safety net: never stay suspended if the service worker dies before sending resume.
    suspendTimer = setTimeout(() => resume(doc), maxMs);
    return hideIt;
  }

  globalScope.__agyOverlay = { show, hide, suspend, resume, showPrompt, clearPrompt };

  globalScope.chrome?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'agy:overlay-show') {
      show(msg.label, msg.autoHideMs);
    } else if (msg?.type === 'agy:overlay-hide') {
      hide();
    } else if (msg?.type === 'agy:overlay-prompt') {
      showPrompt({ requestId: msg.requestId, message: msg.message });
    } else if (msg?.type === 'agy:overlay-prompt-clear') {
      clearPrompt();
    } else if (msg?.type === 'agy:overlay-resume') {
      resume();
    } else if (msg?.type === 'agy:overlay-suspend') {
      if (!suspend({ hide: msg.hide })) {
        sendResponse?.({ ok: true });
        return undefined;
      }
      // Answer only after the hidden state has been painted (rAF does not fire in
      // background tabs, hence the timeout).
      let answered = false;
      const answer = () => {
        if (answered) return;
        answered = true;
        sendResponse?.({ ok: true });
      };
      const raf = globalScope.requestAnimationFrame;
      if (typeof raf === 'function') raf(() => raf(answer));
      setTimeout(answer, 120);
      return true;
    }
    return undefined;
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
