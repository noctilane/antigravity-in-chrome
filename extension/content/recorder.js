(function initAgyRecorder(globalScope) {
  if (globalScope.__agyRecorder) return;

  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link']);
  const SAFE_ATTRS = ['id', 'class', 'role', 'type', 'name', 'placeholder', 'aria-label', 'data-testid', 'data-test', 'href', 'disabled'];
  const MAX_SNAPSHOT_NODES = 1500;
  const MAX_AUDIT_EVENTS = 1500;
  const MAX_DEMO_BEHAVIOR = 1000;
  const MAX_DEMO_CURSOR = 2000;
  const CURSOR_SAMPLE_MS = 66; // ~15 Hz

  function clip(str, max = 140) {
    const clean = String(str ?? '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  }

  function cssEscapeIdent(ident) {
    if (globalScope.CSS && typeof globalScope.CSS.escape === 'function') {
      return globalScope.CSS.escape(String(ident));
    }
    return String(ident).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  function getTag(el) {
    return String(el?.tagName || '').toLowerCase();
  }

  function isOverlayNode(node) {
    let cur = node;
    while (cur) {
      if (cur.nodeType === 1 && cur.id === '__antigravity-chrome-overlay') return true;
      cur = cur.parentNode || cur.host || null;
    }
    return false;
  }

  function isPasswordInput(el) {
    return getTag(el) === 'input' && String(el.getAttribute?.('type') || el.type || '').toLowerCase() === 'password';
  }

  function createRecorderInstance(doc) {
    const win = doc.defaultView || globalScope;

    function deepTargetFromEvent(evt) {
      if (typeof evt?.composedPath === 'function') {
        const path = evt.composedPath();
        for (const n of path) {
          if (n && n.nodeType === 1) return n;
        }
      }
      return evt?.target?.nodeType === 1 ? evt.target : null;
    }

    function findInteractiveSelfOrAncestor(el) {
      let cur = el;
      for (let d = 0; cur && cur.nodeType === 1 && d < 8; d++) {
        const tag = getTag(cur);
        if (['a', 'button', 'input', 'select', 'textarea', 'summary', 'label'].includes(tag)) return cur;
        const role = String(cur.getAttribute?.('role') || '').toLowerCase();
        if (['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'menuitem', 'option', 'tab', 'switch'].includes(role)) {
          return cur;
        }
        if (cur.isContentEditable || cur.getAttribute?.('contenteditable') === 'true') return cur;
        if (cur.getAttribute?.('onclick') || (cur.getAttribute?.('tabindex') !== null && Number(cur.getAttribute?.('tabindex')) >= 0)) {
          return cur;
        }
        cur = cur.parentElement || cur.getRootNode?.()?.host || null;
      }
      return el;
    }

    function inferAccessibleName(el) {
      if (!el || el.nodeType !== 1) return '';
      const aria = el.getAttribute?.('aria-label');
      if (aria) return clip(aria, 100);
      const placeholder = el.getAttribute?.('placeholder');
      if (placeholder) return clip(placeholder, 100);
      const title = el.getAttribute?.('title');
      if (title) return clip(title, 100);
      const alt = el.getAttribute?.('alt');
      if (alt) return clip(alt, 100);
      if (el.id && doc.querySelector) {
        try {
          const lbl = doc.querySelector(`label[for="${cssEscapeIdent(el.id)}"]`);
          if (lbl?.textContent) return clip(lbl.textContent, 100);
        } catch {
          // ignore selector errors
        }
      }
      const parentLbl = el.closest?.('label');
      if (parentLbl?.textContent) return clip(parentLbl.textContent, 100);
      const tag = getTag(el);
      if (['a', 'button', 'summary', 'option', 'label', 'h1', 'h2', 'h3', 'h4', 'li'].includes(tag) || el.getAttribute?.('role')) {
        return clip(el.textContent || '', 100);
      }
      return '';
    }

    function buildSingleTreeSelector(el) {
      const tag = getTag(el) || '*';
      if (el.id) return `#${cssEscapeIdent(el.id)}`;
      const testId = el.getAttribute?.('data-testid') || el.getAttribute?.('data-test');
      if (testId) {
        const attr = el.getAttribute?.('data-testid') ? 'data-testid' : 'data-test';
        return `${tag}[${attr}="${String(testId).replace(/"/g, '\\"')}"]`;
      }
      const nameAttr = el.getAttribute?.('name');
      if (nameAttr && ['input', 'select', 'textarea', 'button'].includes(tag)) {
        return `${tag}[name="${String(nameAttr).replace(/"/g, '\\"')}"]`;
      }
      const aria = el.getAttribute?.('aria-label');
      if (aria && aria.length <= 60) {
        return `${tag}[aria-label="${String(aria).replace(/"/g, '\\"')}"]`;
      }

      const segments = [];
      let cur = el;
      for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
        const t = getTag(cur);
        if (t === 'html' || t === 'body') {
          segments.unshift(t);
          break;
        }
        if (cur.id) {
          segments.unshift(`#${cssEscapeIdent(cur.id)}`);
          break;
        }
        let nth = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (getTag(sib) === t) nth++;
          sib = sib.previousElementSibling;
        }
        segments.unshift(`${t}:nth-of-type(${nth})`);
        cur = cur.parentElement;
      }
      return segments.join(' > ') || tag;
    }

    function describeAnchor(rawEl) {
      if (!rawEl || rawEl.nodeType !== 1) return null;
      const el = findInteractiveSelfOrAncestor(rawEl);
      const tag = getTag(el);
      const role = el.getAttribute?.('role') || tag;
      const name = inferAccessibleName(el);
      const testId = el.getAttribute?.('data-testid') || el.getAttribute?.('data-test') || undefined;
      const placeholder = el.getAttribute?.('placeholder') || undefined;
      const id = el.id || undefined;
      const rawHref = tag === 'a' ? el.getAttribute?.('href') : null;
      const href = rawHref && !/^javascript:/i.test(rawHref) ? clip(rawHref, 120) : undefined;

      const shadowHosts = [];
      let root = el.getRootNode?.();
      while (root && root.host) {
        shadowHosts.unshift(buildSingleTreeSelector(root.host));
        root = root.host.getRootNode?.();
      }
      const cssSelector = buildSingleTreeSelector(el);
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      const rect = r
        ? {
            x: Math.round(r.left),
            y: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          }
        : undefined;

      return {
        tag,
        role,
        ...(name ? { name } : {}),
        ...(id ? { id } : {}),
        ...(testId ? { testId } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(href ? { href } : {}),
        cssSelector,
        ...(shadowHosts.length > 0 ? { shadowPath: [...shadowHosts, cssSelector] } : {}),
        ...(rect ? { rect } : {}),
      };
    }

    function snapshotDom({ maskInputs = true } = {}) {
      let nodeBudget = MAX_SNAPSHOT_NODES;
      let truncated = false;
      let nextId = 1;

      function serializeNode(node) {
        if (!node || nodeBudget <= 0) {
          if (nodeBudget <= 0) truncated = true;
          return null;
        }
        if (node.nodeType === 3) {
          const txt = clip(node.nodeValue, 200);
          if (!txt) return null;
          nodeBudget--;
          return { t: txt };
        }
        if (node.nodeType !== 1) return null;
        const tag = getTag(node);
        if (SKIP_TAGS.has(tag) || node.id === '__antigravity-chrome-overlay') return null;

        nodeBudget--;
        const attrs = {};
        for (const a of SAFE_ATTRS) {
          const v = node.getAttribute?.(a);
          if (v !== null && v !== undefined && v !== '') {
            attrs[a] = a === 'href' && /^javascript:/i.test(v) ? '#' : clip(v, 100);
          }
        }
        if ('value' in node && ['input', 'textarea', 'select'].includes(tag)) {
          const rawVal = String(node.value ?? '');
          if (rawVal) {
            attrs.value = isPasswordInput(node) || maskInputs ? '••••••••' : clip(rawVal, 100);
          }
        }
        if ((tag === 'input') && (node.type === 'checkbox' || node.type === 'radio')) {
          attrs.checked = Boolean(node.checked);
        }

        const children = [];
        const childSource = node.shadowRoot ? [...node.shadowRoot.childNodes, ...node.childNodes] : node.childNodes || [];
        for (const ch of childSource) {
          if (nodeBudget <= 0) {
            truncated = true;
            break;
          }
          const serialized = serializeNode(ch);
          if (serialized) children.push(serialized);
        }

        return {
          id: nextId++,
          tag,
          ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
          ...(children.length > 0 ? { children } : {}),
        };
      }

      const rootEl = doc.body || doc.documentElement;
      return {
        ts: Date.now(),
        title: doc.title || '',
        url: doc.location?.href || '',
        viewport: [win.innerWidth || 0, win.innerHeight || 0],
        truncated,
        tree: rootEl ? serializeNode(rootEl) : null,
      };
    }

    // --- Audit state ---
    let auditActive = false;
    let auditMaskInputs = true;
    let auditSnapshot = null;
    let auditEvents = [];
    let auditTruncated = false;
    let auditObserver = null;
    let auditListeners = [];

    function pushAuditEvent(evt) {
      if (!auditActive) return;
      if (auditEvents.length >= MAX_AUDIT_EVENTS) {
        auditTruncated = true;
        return;
      }
      auditEvents.push({ ts: Date.now(), ...evt });
    }

    function startAudit({ maskInputs = true } = {}) {
      auditMaskInputs = maskInputs !== false;
      if (auditActive) {
        return { active: true, alreadyRunning: true };
      }
      auditActive = true;
      auditTruncated = false;
      auditEvents = [];
      auditSnapshot = snapshotDom({ maskInputs: auditMaskInputs });

      if (typeof win.MutationObserver === 'function' && (doc.body || doc.documentElement)) {
        auditObserver = new win.MutationObserver((records) => {
          for (const rec of records) {
            if (isOverlayNode(rec.target)) continue;
            if (rec.type === 'attributes') {
              const attrName = rec.attributeName;
              const val = rec.target.getAttribute?.(attrName);
              pushAuditEvent({
                type: 'mutation_attr',
                target: buildSingleTreeSelector(rec.target),
                attr: attrName,
                value: attrName === 'value' && (isPasswordInput(rec.target) || auditMaskInputs) ? '••••••••' : clip(val ?? '', 80),
              });
            } else if (rec.type === 'characterData') {
              pushAuditEvent({
                type: 'mutation_text',
                text: clip(rec.target.nodeValue ?? '', 120),
              });
            } else if (rec.type === 'childList' && (rec.addedNodes.length > 0 || rec.removedNodes.length > 0)) {
              const nonOverlayAdded = [...rec.addedNodes].filter((n) => !isOverlayNode(n)).length;
              const nonOverlayRemoved = [...rec.removedNodes].filter((n) => !isOverlayNode(n)).length;
              if (nonOverlayAdded > 0 || nonOverlayRemoved > 0) {
                pushAuditEvent({
                  type: 'mutation_children',
                  target: rec.target.nodeType === 1 ? buildSingleTreeSelector(rec.target) : 'document',
                  added: nonOverlayAdded,
                  removed: nonOverlayRemoved,
                });
              }
            }
          }
        });
        auditObserver.observe(doc.documentElement || doc.body, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'aria-expanded', 'aria-selected', 'disabled', 'checked', 'open', 'hidden'],
        });
      }

      const onAuditClick = (evt) => {
        const target = deepTargetFromEvent(evt);
        if (!target || isOverlayNode(target)) return;
        pushAuditEvent({
          type: 'click',
          x: Math.round(evt.clientX ?? 0),
          y: Math.round(evt.clientY ?? 0),
          anchor: describeAnchor(target),
        });
      };
      const onAuditInput = (evt) => {
        const target = deepTargetFromEvent(evt);
        if (!target || isOverlayNode(target)) return;
        const val = 'value' in target ? String(target.value ?? '') : String(target.textContent ?? '');
        pushAuditEvent({
          type: 'input',
          value: isPasswordInput(target) || auditMaskInputs ? '••••••••' : clip(val, 100),
          anchor: describeAnchor(target),
        });
      };
      let lastAuditScrollAt = 0;
      const onAuditScroll = () => {
        const now = Date.now();
        if (now - lastAuditScrollAt < 150) return;
        lastAuditScrollAt = now;
        pushAuditEvent({
          type: 'scroll',
          scrollX: Math.round(win.scrollX || 0),
          scrollY: Math.round(win.scrollY || 0),
        });
      };

      doc.addEventListener?.('click', onAuditClick, true);
      doc.addEventListener?.('change', onAuditInput, true);
      win.addEventListener?.('scroll', onAuditScroll, { capture: true, passive: true });
      auditListeners = [
        () => doc.removeEventListener?.('click', onAuditClick, true),
        () => doc.removeEventListener?.('change', onAuditInput, true),
        () => win.removeEventListener?.('scroll', onAuditScroll, { capture: true }),
      ];

      return { active: true, snapshotTaken: Boolean(auditSnapshot) };
    }

    function flushAudit({ refreshSnapshot = false } = {}) {
      const snap = auditSnapshot || (auditActive ? snapshotDom({ maskInputs: auditMaskInputs }) : null);
      const events = auditEvents;
      const truncated = auditTruncated;
      auditSnapshot = refreshSnapshot && auditActive ? snapshotDom({ maskInputs: auditMaskInputs }) : null;
      auditEvents = [];
      return {
        active: auditActive,
        url: doc.location?.href || '',
        title: doc.title || '',
        snapshot: snap,
        events,
        truncated,
      };
    }

    function stopAudit() {
      const finalChunk = flushAudit();
      auditActive = false;
      auditObserver?.disconnect?.();
      auditObserver = null;
      for (const off of auditListeners) off();
      auditListeners = [];
      return { ...finalChunk, active: false };
    }

    // --- Imitation Learning / Demo Recorder state ---
    let demoActive = false;
    let demoBehavior = [];
    let demoCursor = [];
    let demoTruncated = false;
    let demoListeners = [];
    const pendingInputs = new Map(); // Element -> latest draft record

    function sendDemoPush() {
      if (!demoActive || (demoBehavior.length === 0 && demoCursor.length === 0)) return;
      try {
        if (globalScope.chrome?.runtime?.sendMessage) {
          const batch = flushDemo();
          Promise.resolve(
            globalScope.chrome.runtime.sendMessage({
              type: 'agy:recorder-events',
              kind: 'demo',
              ...batch,
            }),
          ).catch(() => {});
        }
      } catch {
        // ignore if extension context invalidated
      }
    }

    function commitPendingInput(el) {
      const draft = pendingInputs.get(el);
      if (!draft) return;
      pendingInputs.delete(el);
      if (demoBehavior.length >= MAX_DEMO_BEHAVIOR) {
        demoTruncated = true;
        return;
      }
      demoBehavior.push(draft);
    }

    function commitAllPendingInputs() {
      for (const el of [...pendingInputs.keys()]) {
        commitPendingInput(el);
      }
    }

    function pushDemoBehavior(item) {
      if (!demoActive) return;
      if (demoBehavior.length >= MAX_DEMO_BEHAVIOR) {
        demoTruncated = true;
        return;
      }
      demoBehavior.push({ ts: Date.now(), url: doc.location?.href || '', ...item });
    }

    function startDemo() {
      if (demoActive) return { active: true, alreadyRunning: true };
      demoActive = true;
      demoBehavior = [];
      demoCursor = [];
      demoTruncated = false;
      pendingInputs.clear();

      let lastCursorAt = 0;
      const onMouseMove = (evt) => {
        if (!demoActive) return;
        const now = Date.now();
        if (now - lastCursorAt < CURSOR_SAMPLE_MS) return;
        lastCursorAt = now;
        if (demoCursor.length >= MAX_DEMO_CURSOR) return;
        demoCursor.push({
          ts: now,
          x: Math.round(evt.clientX ?? 0),
          y: Math.round(evt.clientY ?? 0),
        });
      };

      const onClick = (evt) => {
        const target = deepTargetFromEvent(evt);
        if (!target || isOverlayNode(target)) return;
        commitAllPendingInputs();
        const altDemonstrateOnly = Boolean(evt.altKey);
        if (altDemonstrateOnly) {
          evt.preventDefault?.();
          evt.stopPropagation?.();
        }
        pushDemoBehavior({
          type: 'click',
          x: Math.round(evt.clientX ?? 0),
          y: Math.round(evt.clientY ?? 0),
          button: evt.button === 2 ? 'right' : evt.button === 1 ? 'middle' : 'left',
          ...(altDemonstrateOnly ? { altDemonstrateOnly: true } : {}),
          anchor: describeAnchor(target),
        });
        // Flush promptly on links/buttons that might navigate the document
        const anchor = findInteractiveSelfOrAncestor(target);
        if (['a', 'button'].includes(getTag(anchor)) || anchor?.type === 'submit') {
          sendDemoPush();
        }
      };

      const onInput = (evt) => {
        const target = deepTargetFromEvent(evt);
        if (!target || isOverlayNode(target)) return;
        const tag = getTag(target);
        const inputType = String(target.getAttribute?.('type') || target.type || '').toLowerCase();
        if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
          pushDemoBehavior({
            type: 'input',
            inputType,
            checked: Boolean(target.checked),
            value: Boolean(target.checked),
            anchor: describeAnchor(target),
          });
          return;
        }
        const rawVal = 'value' in target ? String(target.value ?? '') : String(target.textContent ?? '');
        pendingInputs.set(target, {
          ts: Date.now(),
          url: doc.location?.href || '',
          type: 'input',
          ...(inputType ? { inputType } : {}),
          value: isPasswordInput(target) ? '••••••••' : clip(rawVal, 300),
          anchor: describeAnchor(target),
        });
      };

      const onChangeOrBlur = (evt) => {
        const target = deepTargetFromEvent(evt);
        if (!target || isOverlayNode(target)) return;
        if (pendingInputs.has(target)) {
          commitPendingInput(target);
        } else if (getTag(target) === 'select') {
          pushDemoBehavior({
            type: 'input',
            inputType: 'select',
            value: clip(target.value ?? '', 200),
            anchor: describeAnchor(target),
          });
        }
      };

      const onKeyDown = (evt) => {
        const target = deepTargetFromEvent(evt);
        if (target && isOverlayNode(target)) return;
        const key = String(evt.key || '');
        const hasCmdOrCtrl = Boolean(evt.ctrlKey || evt.metaKey);
        if (key === 'Enter' || key === 'Escape' || key === 'Tab' || (hasCmdOrCtrl && key.length === 1)) {
          commitAllPendingInputs();
          const mods = [
            evt.ctrlKey ? 'ctrl' : '',
            evt.altKey ? 'alt' : '',
            evt.shiftKey ? 'shift' : '',
            evt.metaKey ? 'meta' : '',
          ].filter(Boolean);
          pushDemoBehavior({
            type: 'key',
            key,
            ...(mods.length > 0 ? { modifiers: mods.join('+') } : {}),
            ...(target ? { anchor: describeAnchor(target) } : {}),
          });
          if (key === 'Enter') sendDemoPush();
        }
      };

      let scrollTimer = null;
      const onScroll = () => {
        if (scrollTimer) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          scrollTimer = null;
          pushDemoBehavior({
            type: 'scroll',
            scrollX: Math.round(win.scrollX || 0),
            scrollY: Math.round(win.scrollY || 0),
          });
        }, 200);
      };

      const onPageHide = () => {
        commitAllPendingInputs();
        sendDemoPush();
      };

      doc.addEventListener?.('mousemove', onMouseMove, { capture: true, passive: true });
      doc.addEventListener?.('click', onClick, true);
      doc.addEventListener?.('input', onInput, true);
      doc.addEventListener?.('change', onChangeOrBlur, true);
      doc.addEventListener?.('blur', onChangeOrBlur, true);
      doc.addEventListener?.('keydown', onKeyDown, true);
      win.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
      win.addEventListener?.('pagehide', onPageHide, true);

      demoListeners = [
        () => doc.removeEventListener?.('mousemove', onMouseMove, { capture: true }),
        () => doc.removeEventListener?.('click', onClick, true),
        () => doc.removeEventListener?.('input', onInput, true),
        () => doc.removeEventListener?.('change', onChangeOrBlur, true),
        () => doc.removeEventListener?.('blur', onChangeOrBlur, true),
        () => doc.removeEventListener?.('keydown', onKeyDown, true),
        () => win.removeEventListener?.('scroll', onScroll, { capture: true }),
        () => win.removeEventListener?.('pagehide', onPageHide, true),
        () => {
          if (scrollTimer) clearTimeout(scrollTimer);
        },
      ];

      return { active: true, url: doc.location?.href || '', title: doc.title || '' };
    }

    function flushDemo() {
      commitAllPendingInputs();
      const behavior = demoBehavior;
      const cursor = demoCursor;
      const truncated = demoTruncated;
      demoBehavior = [];
      demoCursor = [];
      return {
        active: demoActive,
        url: doc.location?.href || '',
        title: doc.title || '',
        behavior,
        cursor,
        truncated,
      };
    }

    function stopDemo() {
      const batch = flushDemo();
      demoActive = false;
      for (const off of demoListeners) off();
      demoListeners = [];
      return { ...batch, active: false };
    }

    return {
      describeAnchor,
      snapshotDom,
      startAudit,
      flushAudit,
      stopAudit,
      startDemo,
      flushDemo,
      stopDemo,
    };
  }

  globalScope.__agyCreateRecorder = createRecorderInstance;
  if (globalScope.document) {
    globalScope.__agyRecorder = createRecorderInstance(globalScope.document);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
