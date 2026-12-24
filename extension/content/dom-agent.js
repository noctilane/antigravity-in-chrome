(function initAgyDomAgent(globalScope) {
  if (globalScope.__agyDomAgent) return;

  const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'details']);
  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'switch',
    'combobox',
    'listbox',
    'option',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'slider',
    'spinbutton',
  ]);
  const MAX_DOM_DEPTH = 400;
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'path', 'head', 'meta', 'link']);
  const VALUE_TAGS = new Set(['input', 'textarea', 'select', 'option', 'progress', 'meter']);
  const WRAPPER_TAGS = new Set(['li', 'p', 'td', 'th', 'label']);
  const NOISE_ROLES = new Set(['presentation', 'none']);
  // Controls whose accessible name already summarizes their content: text, cells and list
  // items inside them are not listed again (nested controls still are).
  const LEAF_CONTROL_TAGS = new Set(['a', 'button', 'summary']);
  const LEAF_CONTROL_ROLES = new Set([
    'button',
    'link',
    'option',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'checkbox',
    'radio',
    'switch',
  ]);

  function createAgentInstance(doc) {
    let nextRefCounter = 1;
    const refToEl = new Map();
    const elToRef = new WeakMap();
    // Per-call caches (styles can change between calls, so never reuse them across calls).
    let visibilityMemo = null;
    let renderedMemo = null;
    let labelForMaps = null;

    function withCallCache(fn) {
      return (...args) => {
        const outer = visibilityMemo;
        if (outer) return fn(...args); // nested public call: reuse the active cache
        visibilityMemo = new WeakMap();
        renderedMemo = new WeakMap();
        labelForMaps = new WeakMap();
        try {
          return fn(...args);
        } finally {
          visibilityMemo = null;
          renderedMemo = null;
          labelForMaps = null;
        }
      };
    }

    function assignRef(el) {
      let existing = elToRef.get(el);
      if (existing) {
        refToEl.set(existing, el);
        return existing;
      }
      const ref = `ref_${nextRefCounter++}`;
      elToRef.set(el, ref);
      refToEl.set(ref, el);
      return ref;
    }

    function resolveRef(ref) {
      const el = refToEl.get(ref);
      if (!el || (el.isConnected === false)) {
        refToEl.delete(ref);
        return null;
      }
      return el;
    }

    function getTag(el) {
      return (el.tagName || '').toLowerCase();
    }

    function isFileInput(el) {
      return Boolean(
        el &&
          el.nodeType === 1 &&
          getTag(el) === 'input' &&
          (el.getAttribute?.('type') || el.type || '').toLowerCase() === 'file',
      );
    }

    function getParentElementOrHost(el) {
      if (!el) return null;
      if (el.parentElement) return el.parentElement;
      const parentNode = el.parentNode;
      if (parentNode && parentNode.nodeType === 11 && parentNode.host) {
        return parentNode.host;
      }
      return null;
    }

    function getRootOf(el) {
      if (typeof el?.getRootNode === 'function') return el.getRootNode();
      let cur = el;
      while (cur) {
        if (cur.nodeType === 11 || cur.nodeType === 9) return cur;
        cur = cur.parentNode || cur.parentElement;
      }
      return doc;
    }

    function isOverlayElement(el) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.id === '__antigravity-chrome-overlay') return true;
        cur = getParentElementOrHost(cur);
      }
      return false;
    }

    function deepElementFromPoint(x, y) {
      let el = null;
      if (typeof doc.elementsFromPoint === 'function') {
        const list = doc.elementsFromPoint(x, y) || [];
        el = list.find((candidate) => candidate && !isOverlayElement(candidate)) || null;
      } else if (typeof doc.elementFromPoint === 'function') {
        el = doc.elementFromPoint(x, y) || null;
        if (el && isOverlayElement(el)) return null;
      }
      const seen = new Set();
      while (el && !seen.has(el)) {
        seen.add(el);
        const sr = el.shadowRoot;
        if (!sr || typeof sr.elementFromPoint !== 'function') break;
        const inner = sr.elementFromPoint(x, y);
        if (!inner || inner === el || isOverlayElement(inner)) break;
        el = inner;
      }
      return el;
    }

    function collectElementsDeep(root) {
      const out = [];
      if (!root) return out;
      const stack = [];
      const pushChildren = (node) => {
        if (!node) return;
        const sr = node.shadowRoot;
        if (sr && sr.children) {
          for (let i = sr.children.length - 1; i >= 0; i--) stack.push(sr.children[i]);
        }
        const kids = node.children || [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      };
      if (root.nodeType === 9 || (!root.tagName && (root.documentElement || root.body))) {
        const start = root.documentElement || root.body;
        if (start) stack.push(start);
      } else {
        pushChildren(root);
      }
      while (stack.length > 0) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (el.id === '__antigravity-chrome-overlay') continue;
        out.push(el);
        pushChildren(el);
      }
      return out;
    }

    function queryAllDeep(root, selector) {
      const seen = new Set();
      const out = [];
      if (!root || !selector) return out;
      const addMatches = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== 'function') return;
        for (const el of scope.querySelectorAll(selector) || []) {
          if (!el || seen.has(el) || el.id === '__antigravity-chrome-overlay') continue;
          seen.add(el);
          out.push(el);
        }
      };
      addMatches(root);
      if (root.shadowRoot) addMatches(root.shadowRoot);
      for (const el of collectElementsDeep(root)) {
        if (el.shadowRoot) addMatches(el.shadowRoot);
      }
      return out;
    }

    function isContainsDeep(container, node) {
      if (!container || !node) return false;
      if (container === node) return true;
      let cur = node;
      while (cur) {
        if (cur === container) return true;
        cur = getParentElementOrHost(cur);
      }
      return false;
    }

    function isVisible(el) {
      if (!el || el.nodeType !== 1) return false;
      if (visibilityMemo) {
        const cached = visibilityMemo.get(el);
        if (cached !== undefined) return cached;
        const result = computeVisible(el);
        visibilityMemo.set(el, result);
        return result;
      }
      return computeVisible(el);
    }

    /**
     * Visible *including ancestors* (piercing open Shadow DOM host boundaries). An element's own
     * computed style does not reveal a display:none / hidden / aria-hidden ancestor (closed menus,
     * modals), whose descendants have a zero rect: clicking their reported center would hit the
     * page's top-left corner. Memoized per call, so each element is still styled once.
     */
    function isRendered(el) {
      if (!el || el.nodeType !== 1) return true; // reached the document
      const cached = renderedMemo?.get(el);
      if (cached !== undefined) return cached;
      const parent = getParentElementOrHost(el);
      const result = isVisible(el) && (parent ? isRendered(parent) : true);
      renderedMemo?.set(el, result);
      return result;
    }

    function computeVisible(el) {
      if (el.hidden || el.getAttribute?.('aria-hidden') === 'true') return false;
      const win = doc.defaultView || globalScope;
      if (typeof win.getComputedStyle === 'function') {
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return false;
        }
      }
      return true;
    }

    function inferRole(el) {
      const explicit = el.getAttribute?.('role');
      if (explicit) return explicit.trim().split(/\s+/)[0];
      const tag = getTag(el);
      if (tag === 'a' && el.getAttribute?.('href') !== null) return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return 'combobox';
      if (tag === 'option') return 'option';
      if (tag === 'img') return 'img';
      if (tag === 'nav') return 'navigation';
      if (tag === 'main') return 'main';
      if (tag === 'article') return 'article';
      if (tag === 'form') return 'form';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      if (tag === 'input') {
        const type = (el.getAttribute?.('type') || el.type || 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
        if (type === 'search') return 'searchbox';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'file') return 'file';
        if (type === 'hidden') return 'hidden';
        return 'textbox';
      }
      return tag;
    }

    function isInteractive(el, role) {
      const tag = getTag(el);
      if (tag === 'input' && (el.getAttribute?.('type') || '').toLowerCase() === 'hidden') return false;
      if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(role)) return true;
      if (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true') return true;
      const tabIndex = el.getAttribute?.('tabindex');
      if (tabIndex !== null && tabIndex !== undefined && Number(tabIndex) >= 0) return true;
      if (typeof el.onclick === 'function' || el.getAttribute?.('onclick')) return true;
      return false;
    }

    function normalizeText(str, maxLen = 140) {
      const collapsed = String(str || '').replace(/\s+/g, ' ').trim();
      return collapsed.length > maxLen ? collapsed.slice(0, maxLen - 1) + '…' : collapsed;
    }

    // Names are capped at 140 chars, so stop walking once enough collapsed text is
    // collected; otherwise every ancestor re-walks its whole subtree (O(n * depth)).
    const NAME_TEXT_BUDGET = 200;

    function collectVisibleText(el, state) {
      const walkNodes = (nodes) => {
        for (const node of nodes || []) {
          if (state.len > NAME_TEXT_BUDGET) return;
          if (node.nodeType === 3) {
            const piece = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
            if (piece) {
              state.parts.push(piece);
              state.len += piece.length + 1;
            }
          } else if (node.nodeType === 1 && !SKIP_TAGS.has(getTag(node)) && isVisible(node)) {
            if (getTag(node) === 'img') {
              const alt = String(node.getAttribute?.('alt') || node.getAttribute?.('title') || '')
                .replace(/\s+/g, ' ')
                .trim();
              if (alt) {
                state.parts.push(alt);
                state.len += alt.length + 1;
              }
            } else {
              collectVisibleText(node, state);
            }
          }
        }
      };
      walkNodes(el.childNodes);
      if (el.shadowRoot && state.len <= NAME_TEXT_BUDGET) {
        walkNodes(el.shadowRoot.childNodes);
      }
    }

    function visibleTextOf(el) {
      const state = { parts: [], len: 0 };
      collectVisibleText(el, state);
      return normalizeText(state.parts.join(' '));
    }

    function labelForInRoot(id, root) {
      if (!root || !root.querySelectorAll) return null;
      let map = labelForMaps?.get(root);
      if (!map) {
        map = new Map();
        try {
          for (const label of root.querySelectorAll('label[for]')) {
            const key = label.getAttribute?.('for');
            if (key && !map.has(key)) map.set(key, label);
          }
          labelForMaps?.set(root, map);
        } catch {
          map = null;
        }
      }
      if (map) return map.get(id) ?? null;
      const escaped = id.replace(/"/g, '\\"');
      return root.querySelector?.(`label[for="${escaped}"]`) ?? null;
    }

    function labelFor(id, root = doc) {
      const scoped = labelForInRoot(id, root);
      if (scoped) return scoped;
      if (root !== doc) return labelForInRoot(id, doc);
      return null;
    }

    function getExplicitLabel(el) {
      const ariaLabel = el.getAttribute?.('aria-label');
      if (ariaLabel) return normalizeText(ariaLabel);

      const labelledBy = el.getAttribute?.('aria-labelledby');
      if (labelledBy) {
        const root = getRootOf(el);
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => {
            const target =
              (root && root !== doc && typeof root.getElementById === 'function' ? root.getElementById(id) : null) ||
              (typeof doc.getElementById === 'function' ? doc.getElementById(id) : null);
            return target?.textContent || '';
          })
          .filter(Boolean);
        if (parts.length) return normalizeText(parts.join(' '));
      }
      return '';
    }

    function getAccessibleName(el) {
      const explicit = getExplicitLabel(el);
      if (explicit) return explicit;

      const id = el.id || el.getAttribute?.('id');
      if (id) {
        const assocLabel = labelFor(id, getRootOf(el));
        if (assocLabel) return visibleTextOf(assocLabel);
      }

      const parentLabel = el.closest?.('label');
      if (parentLabel) {
        return visibleTextOf(parentLabel);
      }

      const tag = getTag(el);
      if (tag === 'input' || tag === 'textarea') {
        const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();
        const fallbackVal = type === 'password' ? '' : el.value || '';
        return normalizeText(
          el.getAttribute?.('placeholder') || el.getAttribute?.('title') || el.getAttribute?.('name') || fallbackVal,
        );
      }
      if (tag === 'img') {
        return normalizeText(el.getAttribute?.('alt') || el.getAttribute?.('title') || '');
      }

      return visibleTextOf(el) || normalizeText(el.getAttribute?.('title') ?? '');
    }

    function getRect(el) {
      if (typeof el.getBoundingClientRect !== 'function') {
        return { x: 0, y: 0, width: 0, height: 0 };
      }
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    }

    function directTextOf(el) {
      let out = '';
      for (const node of el.childNodes || []) {
        if (node.nodeType === 3) out += ' ' + node.nodeValue;
      }
      return normalizeText(out, 200);
    }

    function formatCompactHref(rawHref) {
      const trimmed = String(rawHref || '').trim();
      if (!trimmed || trimmed === '#' || /^javascript:/i.test(trimmed)) return '';
      let compact = trimmed;
      const origin = doc.location?.origin;
      if (origin && origin !== 'null' && compact.startsWith(origin)) {
        compact = compact.slice(origin.length) || '/';
      }
      return normalizeText(compact, 60);
    }

    function hasInteractiveOrHeadingDescendant(el, maxDepth = 4) {
      if (maxDepth <= 0) return false;
      const checkChildren = (children) => {
        for (const ch of children || []) {
          const t = getTag(ch);
          if (SKIP_TAGS.has(t) || !isVisible(ch)) continue;
          const r = inferRole(ch);
          if (isInteractive(ch, r) || /^h[1-6]$/.test(t)) return true;
          if (hasInteractiveOrHeadingDescendant(ch, maxDepth - 1)) return true;
        }
        return false;
      };
      if (checkChildren(el.children)) return true;
      if (el.shadowRoot && checkChildren(el.shadowRoot.children)) return true;
      return false;
    }

    function hasInteractiveDescendant(el, maxDepth = 4) {
      if (maxDepth <= 0) return false;
      const checkChildren = (children) => {
        for (const ch of children || []) {
          const t = getTag(ch);
          if (SKIP_TAGS.has(t) || !isVisible(ch)) continue;
          const r = inferRole(ch);
          if (isInteractive(ch, r)) return true;
          if (hasInteractiveDescendant(ch, maxDepth - 1)) return true;
        }
        return false;
      };
      if (checkChildren(el.children)) return true;
      if (el.shadowRoot && checkChildren(el.shadowRoot.children)) return true;
      return false;
    }

    function isInViewport(el, marginPx = 100) {
      if (typeof el.getBoundingClientRect !== 'function') return true;
      const win = doc.defaultView || globalScope;
      const vw = win.innerWidth || 0;
      const vh = win.innerHeight || 0;
      if (vw <= 0 || vh <= 0) return true;
      const r = el.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return true;
      const top = r.top ?? 0;
      const left = r.left ?? 0;
      const bottom = r.bottom ?? top + (r.height ?? 0);
      const right = r.right ?? left + (r.width ?? 0);
      return bottom >= -marginPx && top <= vh + marginPx && right >= -marginPx && left <= vw + marginPx;
    }

    function readPage({ filter = 'all', depth = 14, ref_id, max_chars = 40000, include_href = false, viewport_only = false } = {}) {
      let root = doc.body || doc.documentElement;
      if (ref_id) {
        const target = resolveRef(ref_id);
        if (!target) throw new Error(`Element ${ref_id} not found or detached. Call read_page again.`);
        root = target;
      }
      if (!root) return { title: doc.title || '', url: doc.location?.href || '', tree: '' };

      const lines = [];
      let totalChars = 0;
      let truncated = false;
      let depthLimited = false;
      const visitedFileInputs = new Set();

      // `depth` limits nesting of *emitted* nodes. Layout wrappers (div soup in SPAs) do not
      // count, otherwise ordinary apps exceed the limit before reaching any content.
      function visit(el, domDepth, indent, insideLeafControl = false) {
        if (truncated || domDepth > MAX_DOM_DEPTH || !el || el.nodeType !== 1) return;
        const tag = getTag(el);
        if (SKIP_TAGS.has(tag) || el.id === '__antigravity-chrome-overlay') return;
        if (!isVisible(el)) return;

        const role = inferRole(el);
        if (role === 'hidden') return;

        const interactive = isInteractive(el, role);
        const isNoiseRole = !interactive && NOISE_ROLES.has(role);
        const semantic =
          !isNoiseRole &&
          (interactive ||
            /^h[1-6]$/.test(tag) ||
            ['main', 'navigation', 'article', 'form', 'img', 'option', 'p', 'li', 'td', 'th', 'label'].includes(role) ||
            ['p', 'li', 'td', 'th'].includes(tag));

        let nextIndent = indent;
        let shouldEmit = filter === 'interactive' ? interactive : semantic;
        if (insideLeafControl && !interactive) shouldEmit = false;

        const isLandmarkContainer = ['main', 'navigation', 'article', 'form'].includes(role);

        // Skip redundant wrapper lines (e.g. <li><a href>Mail</a></li>) that only duplicate child text.
        if (
          shouldEmit &&
          !interactive &&
          WRAPPER_TAGS.has(tag) &&
          !directTextOf(el) &&
          hasInteractiveOrHeadingDescendant(el)
        ) {
          shouldEmit = false;
        }

        if (shouldEmit && viewport_only && !isInViewport(el)) {
          shouldEmit = false;
        }

        if (shouldEmit && indent > depth) {
          depthLimited = true;
          return;
        }

        if (shouldEmit) {
          const name = interactive
            ? getAccessibleName(el)
            : isLandmarkContainer
              ? getExplicitLabel(el)
              : normalizeText(directTextOf(el) || visibleTextOf(el));
          const compactHref = tag === 'a' ? formatCompactHref(el.getAttribute?.('href')) : '';
          // Drop unnamed no-op links (e.g. decorative <a href="#"> with no text/alt)
          const isEmptyNoopLink = interactive && tag === 'a' && !name && !compactHref;
          if (!isEmptyNoopLink && (interactive || isLandmarkContainer || name)) {
            const parts = [];
            if (interactive) {
              parts.push(`[${assignRef(el)}]`);
            }
            parts.push(role);
            if (name) parts.push(`"${name}"`);
            if (/^h[1-6]$/.test(tag)) parts.push(`[level=${tag[1]}]`);
            if (role === 'file') {
              parts.push('type="file"');
              if (!isRendered(el)) parts.push('hidden');
              visitedFileInputs.add(el);
            }
            if (include_href && compactHref) {
              parts.push(`href="${compactHref}"`);
            }
            if (VALUE_TAGS.has(tag) && 'value' in el && el.value !== undefined && String(el.value) !== '') {
              const type = (el.getAttribute?.('type') || '').toLowerCase();
              parts.push(`value="${type === 'password' ? '••••••••' : normalizeText(el.value, 60)}"`);
            }
            if ((role === 'checkbox' || role === 'radio') && el.checked !== undefined) {
              parts.push(`checked=${Boolean(el.checked)}`);
            }
            if (el.disabled) parts.push('disabled');

            const line = `${'  '.repeat(indent)}${parts.join(' ')}`;
            if (totalChars + line.length + 1 > max_chars) {
              lines.push('... [truncated due to max_chars; pass ref_id or filter="interactive"]');
              truncated = true;
              return;
            }
            lines.push(line);
            totalChars += line.length + 1;
            nextIndent = indent + 1;
          }
        }

        // Only when this control's own line (with its name) was emitted; otherwise its
        // content would vanish entirely.
        const childrenInsideLeaf =
          insideLeafControl ||
          (interactive && nextIndent !== indent && (LEAF_CONTROL_TAGS.has(tag) || LEAF_CONTROL_ROLES.has(role)));

        // Leaf interactive elements like buttons/links don't need redundant child text lines unless containing controls
        const visitChildList = (children) => {
          for (const child of children || []) {
            if (interactive && !isInteractive(child, inferRole(child)) && (child.children?.length ?? 0) === 0 && !child.shadowRoot) {
              continue;
            }
            visit(child, domDepth + 1, nextIndent, childrenInsideLeaf);
          }
        };
        visitChildList(el.children);
        if (el.shadowRoot) {
          visitChildList(el.shadowRoot.children);
        }
      }

      visit(root, 0, 0);

      // Targeted pass for hidden/unvisited <input type="file"> elements (capped to avoid noise).
      if (!truncated) {
        const MAX_EXTRA_FILE_INPUTS = 20;
        let extraCount = 0;
        const allFileInputs = queryAllDeep(root, 'input[type="file"]');
        if (isFileInput(root) && !allFileInputs.includes(root)) {
          allFileInputs.unshift(root);
        }
        for (const input of allFileInputs) {
          if (extraCount >= MAX_EXTRA_FILE_INPUTS) break;
          if (visitedFileInputs.has(input)) continue;
          const name = getAccessibleName(input);
          const parts = [`[${assignRef(input)}]`, 'file'];
          if (name) parts.push(`"${name}"`);
          parts.push('type="file"');
          if (!isRendered(input)) parts.push('hidden');
          if (input.disabled) parts.push('disabled');
          const line = parts.join(' ');
          if (totalChars + line.length + 1 > max_chars) {
            lines.push('... [truncated due to max_chars; pass ref_id or filter="interactive"]');
            truncated = true;
            break;
          }
          lines.push(line);
          totalChars += line.length + 1;
          extraCount++;
        }
      }

      if (depthLimited && !truncated) {
        lines.push(`... [deeper elements omitted at depth ${depth}; pass ref_id of a container or a larger depth]`);
      }
      const win = doc.defaultView || globalScope;
      return {
        title: doc.title || '',
        url: doc.location?.href || '',
        viewportWidth: win.innerWidth || 0,
        viewportHeight: win.innerHeight || 0,
        tree: lines.join('\n'),
      };
    }

    function findElements({ query, limit = 20 } = {}) {
      const q = String(query || '').trim();
      if (!q) return { matches: [] };
      const qLower = q.toLowerCase();
      const tokens = qLower.split(/\s+/).filter(Boolean);

      const cssMatches = new Set();
      try {
        for (const el of queryAllDeep(doc, q)) {
          cssMatches.add(el);
        }
      } catch {
        // Not a valid CSS selector; use semantic/text search
      }

      const scored = [];
      const allEls = collectElementsDeep(doc);
      for (const el of allEls) {
        const tag = getTag(el);
        if (tag === 'html' || tag === 'body') continue;
        const fileInput = isFileInput(el);
        if (SKIP_TAGS.has(tag) || el.id === '__antigravity-chrome-overlay' || (!fileInput && !isRendered(el))) continue;

        const role = inferRole(el);
        if (role === 'hidden') continue;

        const name = getAccessibleName(el);
        const placeholder = el.getAttribute?.('placeholder') || '';
        const idAttr = el.id || '';
        const testId = el.getAttribute?.('data-testid') || '';
        const haystack = `${role} ${tag} ${name} ${placeholder} ${idAttr} ${testId}`.toLowerCase();

        let score = 0;
        if (cssMatches.has(el)) score += 100;
        if (name.toLowerCase() === qLower) score += 80;
        else if (name.toLowerCase().includes(qLower)) score += 50;
        if (tokens.every((t) => haystack.includes(t))) score += 35;

        if (score > 0) {
          const interactive = isInteractive(el, role);
          if (interactive) score += 15;
          scored.push({ el, role, tag, name, score, interactive, isCssMatch: cssMatches.has(el) });
        }
      }

      // Drop redundant non-interactive ancestor containers (div/main/ul/li) that merely wrap
      // a more specific matched descendant, preventing 5-8x response bloat.
      const ancestorOfMatch = new Set();
      for (const item of scored) {
        let cur = getParentElementOrHost(item.el);
        while (cur && cur.nodeType === 1) {
          ancestorOfMatch.add(cur);
          cur = getParentElementOrHost(cur);
        }
      }
      const deduped = scored.filter(
        (item) => item.isCssMatch || item.interactive || !ancestorOfMatch.has(item.el),
      );

      deduped.sort((a, b) => b.score - a.score);
      const matches = deduped.slice(0, limit).map(({ el, role, tag, name, score }) => {
        const rect = getRect(el);
        const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();
        const rawVal = VALUE_TAGS.has(tag) && 'value' in el && el.value !== undefined ? String(el.value) : undefined;
        const entry = {
          ref: assignRef(el),
          role,
          tag,
          name,
          score,
          rect,
          center: [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)],
        };
        if (rawVal !== undefined && rawVal !== '') {
          entry.value = type === 'password' ? '••••••••' : rawVal;
        }
        return entry;
      });

      return { query: q, count: matches.length, matches };
    }

    function getPageText({ max_chars = 30000 } = {}) {
      const root =
        doc.querySelector?.('main, article, [role="main"]') ||
        doc.body ||
        doc.documentElement;
      if (!root) return { title: doc.title || '', url: doc.location?.href || '', text: '' };

      const blocks = [];
      function walk(node) {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = node.nodeValue.replace(/\s+/g, ' ');
          if (t.trim()) blocks.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = getTag(node);
        if (SKIP_TAGS.has(tag) || node.id === '__antigravity-chrome-overlay' || !isVisible(node)) return;

        const isHeading = /^h[1-6]$/.test(tag);
        const isBlock = isHeading || ['p', 'div', 'section', 'article', 'li', 'tr', 'blockquote', 'pre'].includes(tag);
        if (isBlock) blocks.push('\n');
        const markerIndex = blocks.length;
        if (isHeading) blocks.push('#'.repeat(Number(tag[1])) + ' ');
        if (tag === 'li') blocks.push('- ');
        const contentStart = blocks.length;

        for (const child of node.childNodes || []) {
          walk(child);
        }
        if (node.shadowRoot) {
          for (const child of node.shadowRoot.childNodes || []) {
            walk(child);
          }
        }
        // Remove empty heading/list markers if no visible text was emitted inside
        if ((isHeading || tag === 'li') && !blocks.slice(contentStart).some((s) => s.trim())) {
          blocks.length = markerIndex;
        }
        if (isBlock) blocks.push('\n');
      }

      walk(root);
      const cleaned = blocks
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/^-[ \t]*\n+(?!- )(?=\S)/gm, '- ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, max_chars);

      return {
        title: doc.title || '',
        url: doc.location?.href || '',
        text: cleaned,
      };
    }

    function setNativeValue(el, newValue) {
      const win = doc.defaultView || globalScope;
      const tag = getTag(el);
      const proto =
        tag === 'textarea'
          ? win.HTMLTextAreaElement?.prototype
          : tag === 'select'
            ? win.HTMLSelectElement?.prototype
            : win.HTMLInputElement?.prototype;
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (descriptor?.set) {
        descriptor.set.call(el, newValue);
      } else {
        el.value = newValue;
      }
    }

    function setNativeChecked(el, checked) {
      const win = doc.defaultView || globalScope;
      const descriptor = win.HTMLInputElement?.prototype
        ? Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'checked')
        : null;
      if (descriptor?.set) descriptor.set.call(el, checked);
      else el.checked = checked;
    }

    function dispatchBubblingEvent(el, type) {
      const win = doc.defaultView || globalScope;
      const EventCtor = win.Event || Event;
      el.dispatchEvent(new EventCtor(type, { bubbles: true, cancelable: true }));
    }

    function formInput({ ref, value }) {
      const el = resolveRef(ref);
      if (!el) {
        throw new Error(`Element ${ref} not found or stale. Call read_page or find to refresh refs.`);
      }
      el.scrollIntoView?.({ block: 'center', inline: 'center' });
      el.focus?.();

      const tag = getTag(el);
      const inputType = (el.getAttribute?.('type') || el.type || '').toLowerCase();

      if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
        const desired = typeof value === 'string' ? value.toLowerCase() === 'true' : Boolean(value);
        // A real click keeps React/Vue state in sync (assigning .checked bypasses React's
        // value tracker, so onChange never fires). Fall back to the native setter + events.
        if (el.checked !== desired && typeof el.click === 'function') el.click();
        if (el.checked !== desired) {
          setNativeChecked(el, desired);
          dispatchBubblingEvent(el, 'click');
          dispatchBubblingEvent(el, 'input');
          dispatchBubblingEvent(el, 'change');
        }
        return { ref, tag, type: inputType, checked: el.checked };
      }

      if (tag === 'select') {
        const options = Array.from(el.options || el.querySelectorAll?.('option') || []);
        const isMultiple = Boolean(el.multiple || el.getAttribute?.('multiple') !== null || Array.isArray(value));
        if (isMultiple && Array.isArray(value)) {
          const wanted = value.map((v) => String(v));
          const matched = [];
          for (const strVal of wanted) {
            const opt =
              options.find((o) => o.value === strVal) ||
              options.find((o) => normalizeText(o.textContent).toLowerCase() === strVal.toLowerCase());
            if (!opt) throw new Error(`Option "${strVal}" not found in <select multiple> ${ref}`);
            matched.push(opt);
          }
          for (const opt of options) opt.selected = matched.includes(opt);
          const selectedValues = matched.map((o) => o.value);
          dispatchBubblingEvent(el, 'input');
          dispatchBubblingEvent(el, 'change');
          return { ref, tag, multiple: true, values: selectedValues };
        }
        const strVal = String(value);
        const match =
          options.find((o) => o.value === strVal) ||
          options.find((o) => normalizeText(o.textContent).toLowerCase() === strVal.toLowerCase());
        if (!match) {
          throw new Error(`Option "${strVal}" not found in <select> ${ref}`);
        }
        setNativeValue(el, match.value);
        match.selected = true;
        dispatchBubblingEvent(el, 'input');
        dispatchBubblingEvent(el, 'change');
        return { ref, tag, value: el.value };
      }

      if (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true') {
        // Rich editors (ProseMirror, Lexical, Draft) only observe real editing input;
        // replacing textContent desyncs or wipes their model.
        let inserted = false;
        const sel = doc.getSelection?.() ?? (doc.defaultView || globalScope).getSelection?.();
        if (sel && typeof doc.createRange === 'function' && typeof doc.execCommand === 'function') {
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
          inserted = doc.execCommand('insertText', false, String(value));
        }
        if (!inserted) {
          el.textContent = String(value);
          dispatchBubblingEvent(el, 'input');
          dispatchBubblingEvent(el, 'change');
        }
        return { ref, tag, contentEditable: true, value: el.textContent };
      }

      const typedInputs = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'range', 'color']);
      setNativeValue(el, String(value));
      dispatchBubblingEvent(el, 'input');
      dispatchBubblingEvent(el, 'change');
      return typedInputs.has(inputType)
        ? { ref, tag, type: inputType, value: el.value }
        : { ref, tag, value: el.value };
    }

    function locateTarget({ ref, coordinate }) {
      if (ref) {
        const el = resolveRef(ref);
        if (!el) throw new Error(`Element ${ref} not found or stale. Call read_page to refresh refs.`);
        // instant: with `scroll-behavior: smooth` the rect would be read mid-animation
        el.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = getRect(el);
        return {
          el,
          x: Math.round(rect.x + rect.width / 2),
          y: Math.round(rect.y + rect.height / 2),
          rect,
        };
      }
      if (Array.isArray(coordinate) && coordinate.length === 2) {
        const [x, y] = coordinate;
        const el = deepElementFromPoint(x, y);
        return { el, x, y, rect: el ? getRect(el) : null };
      }
      return { el: doc.activeElement || doc.body, x: 0, y: 0, rect: null };
    }

    function describeElement(el) {
      if (!el || el.nodeType !== 1) return null;
      const tag = getTag(el);
      const id = el.id || el.getAttribute?.('id') || '';
      const role = inferRole(el);
      const rawClass = typeof el.className === 'string' ? el.className : el.getAttribute?.('class') || '';
      const className = normalizeText(rawClass, 60);
      const win = doc.defaultView || globalScope;
      const style = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
      const position = style?.position || '';
      const text = normalizeText(el.textContent || '', 60);
      const desc = { tag };
      if (id) desc.id = id;
      if (role && role !== tag) desc.role = role;
      if (className) desc.className = className;
      if (position === 'fixed' || position === 'sticky') desc.position = position;
      if (text) desc.text = text;
      return desc;
    }

    function hitTestPoint({ x, y, ref } = {}) {
      if (typeof doc.elementsFromPoint !== 'function' && typeof doc.elementFromPoint !== 'function') {
        return { warnings: [] };
      }
      const warnings = [];
      const topEl = deepElementFromPoint(x, y);
      const topTag = topEl ? getTag(topEl) : '';
      const isEmptyBackground = !topEl || topTag === 'html' || topTag === 'body';

      if (isEmptyBackground) {
        warnings.push({
          code: 'empty_background',
          message: `Point (${x}, ${y}) hits empty page background (${topTag || 'none'}) rather than an interactive element.`,
          ...(topEl ? { topElement: describeElement(topEl) } : {}),
        });
      } else {
        if (ref) {
          const expectedEl = resolveRef(ref);
          if (expectedEl && topEl !== expectedEl && !isContainsDeep(expectedEl, topEl)) {
            const topDesc = describeElement(topEl);
            const label = [topDesc.tag, topDesc.id ? `#${topDesc.id}` : '', topDesc.position ? `[${topDesc.position}]` : '']
              .filter(Boolean)
              .join('');
            warnings.push({
              code: 'occluded',
              message: `Target ${ref} at (${x}, ${y}) is occluded by ${label}.`,
              topElement: topDesc,
            });
          }
        }

        if (topTag === 'label') {
          const forId = topEl.getAttribute?.('for');
          const root = getRootOf(topEl);
          const hasForTarget = Boolean(
            forId &&
              ((root && root !== doc && typeof root.getElementById === 'function' && root.getElementById(forId)) ||
                (typeof doc.getElementById === 'function' && doc.getElementById(forId))),
          );
          if (!hasForTarget && !hasInteractiveDescendant(topEl)) {
            warnings.push({
              code: 'inactive_label',
              message: `Point (${x}, ${y}) hits a <label> with no valid "for" target or interactive descendant.`,
              topElement: describeElement(topEl),
            });
          }
        }
      }

      return { warnings };
    }

    /** Serializable variant for the service worker (DOM nodes cannot cross executeScript). */
    function locatePoint(params) {
      const { el, x, y, rect } = locateTarget(params);
      const result = { found: Boolean(el), x, y, rect };
      const win = doc.defaultView || globalScope;
      if (win && win.top && win.self && win.top !== win.self && doc.location?.href) {
        result.frameUrl = doc.location.href;
      }
      if (params?.ref && el) {
        const { warnings } = hitTestPoint({ x, y, ref: params.ref });
        if (warnings.length > 0) result.warnings = warnings;
      }
      return result;
    }

    function syntheticDomAction(params) {
      const { action, text, scroll_direction = 'down', scroll_amount = 3 } = params;
      const target = locateTarget(params);
      const el = target.el;
      const win = doc.defaultView || globalScope;

      if (action === 'scroll') {
        const px = (scroll_amount || 3) * 120;
        const dx = scroll_direction === 'left' ? -px : scroll_direction === 'right' ? px : 0;
        const dy = scroll_direction === 'up' ? -px : scroll_direction === 'down' ? px : 0;
        const canScrollEl =
          el &&
          el !== doc.body &&
          ((dy !== 0 && el.scrollHeight > el.clientHeight) || (dx !== 0 && el.scrollWidth > el.clientWidth));
        if (canScrollEl) {
          el.scrollBy?.(dx, dy);
        } else {
          win.scrollBy?.(dx, dy);
        }
        return { scrolled: true, dx, dy };
      }

      if (!el) throw new Error('No target element found at specified ref/coordinate');

      if (action === 'left_click' || action === 'double_click' || action === 'triple_click') {
        el.focus?.();
        el.click?.();
        if (action === 'double_click') dispatchBubblingEvent(el, 'dblclick');
        if (action === 'triple_click') {
          el.click?.();
          el.click?.();
        }
        return { clicked: true, x: target.x, y: target.y };
      }

      if (action === 'right_click') {
        dispatchBubblingEvent(el, 'contextmenu');
        return { clicked: true, button: 'right', x: target.x, y: target.y };
      }

      if (action === 'hover') {
        dispatchBubblingEvent(el, 'mouseover');
        dispatchBubblingEvent(el, 'mouseenter');
        return { hovered: true, x: target.x, y: target.y };
      }

      if (action === 'type' && typeof text === 'string') {
        const active = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : el;
        if ('value' in active) {
          setNativeValue(active, (active.value || '') + text);
          dispatchBubblingEvent(active, 'input');
          dispatchBubblingEvent(active, 'change');
          return { typed: text.length };
        }
        throw new Error('Cannot type into non-editable element without debugger attached');
      }

      throw new Error(`Action "${action}" requires chrome.debugger (close DevTools on this tab and retry)`);
    }

    function findFileInput(el) {
      if (!el) return null;
      if (isFileInput(el)) return el;
      const matches = queryAllDeep(el, 'input[type="file"]');
      return matches[0] || null;
    }

    function prepareFileTarget({ ref, coordinate, marker } = {}) {
      const target = locateTarget({ ref, coordinate });
      const el = target.el;
      if (!el) return { found: false, isFileInput: false };
      const fileInput = findFileInput(el);
      if (!fileInput) return { found: true, isFileInput: false };
      const token = String(marker || '').trim();
      if (!token) throw new Error('marker is required for prepareFileTarget');
      if (typeof fileInput.setAttribute === 'function') {
        fileInput.setAttribute('data-agy-file-target', token);
      } else if (fileInput.attrs) {
        fileInput.attrs['data-agy-file-target'] = token;
      }
      return {
        found: true,
        isFileInput: true,
        selector: `[data-agy-file-target="${token}"]`,
      };
    }

    function clearFileTarget({ marker } = {}) {
      const token = String(marker || '').trim();
      const selector = token ? `[data-agy-file-target="${token}"]` : '[data-agy-file-target]';
      let cleared = false;
      const removeMarker = (el) => {
        if (typeof el.removeAttribute === 'function') {
          el.removeAttribute('data-agy-file-target');
          cleared = true;
        } else if (el.attrs && 'data-agy-file-target' in el.attrs) {
          delete el.attrs['data-agy-file-target'];
          cleared = true;
        }
      };
      try {
        for (const el of queryAllDeep(doc, selector)) {
          removeMarker(el);
        }
      } catch {
        for (const el of collectElementsDeep(doc)) {
          const val = el.getAttribute?.('data-agy-file-target');
          if (val !== null && val !== undefined && (!token || val === token)) {
            removeMarker(el);
          }
        }
      }
      return { cleared };
    }

    function decodeBase64(b64) {
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }

    function uploadFile({ ref, coordinate, fileName, mimeType, base64Data, files }) {
      const target = locateTarget({ ref, coordinate });
      const el = target.el;
      if (!el) throw new Error('Target element for upload_image not found');

      const entries = Array.isArray(files)
        ? files
        : [{ fileName, mimeType, base64Data }];
      if (entries.length === 0) throw new Error('No files provided for upload_image');

      const win = doc.defaultView || globalScope;
      const FileCtor = win.File || File;
      const DataTransferCtor = win.DataTransfer || globalScope.DataTransfer;
      if (!DataTransferCtor) {
        throw new Error('DataTransfer API unavailable in target context');
      }

      const dt = new DataTransferCtor();
      const fileNames = [];
      let totalSize = 0;
      for (const item of entries) {
        const bytes = decodeBase64(item.base64Data);
        const file = new FileCtor([bytes], item.fileName, { type: item.mimeType });
        dt.items.add(file);
        fileNames.push(item.fileName);
        totalSize += bytes.length;
      }

      const primaryName = fileNames[0];
      const fileInput = findFileInput(el);

      if (fileInput) {
        fileInput.files = dt.files;
        dispatchBubblingEvent(fileInput, 'input');
        dispatchBubblingEvent(fileInput, 'change');
        return {
          uploaded: true,
          mode: 'file-input',
          fileCount: entries.length,
          fileName: primaryName,
          fileNames,
          size: totalSize,
        };
      }

      for (const evtName of ['dragenter', 'dragover', 'drop']) {
        const evt = new (win.Event || Event)(evtName, { bubbles: true, cancelable: true });
        Object.defineProperty(evt, 'dataTransfer', { value: dt });
        el.dispatchEvent(evt);
      }
      return {
        uploaded: true,
        mode: 'dropzone',
        fileCount: entries.length,
        fileName: primaryName,
        fileNames,
        size: totalSize,
      };
    }

    const SOM_OVERLAY_ID = '__antigravity-som-overlay';

    function clearRefAnnotations() {
      const existing = doc.getElementById?.(SOM_OVERLAY_ID);
      if (existing) {
        existing.remove?.();
        return { cleared: true };
      }
      return { cleared: false };
    }

    function showRefAnnotations({ maxMarks = 80 } = {}) {
      clearRefAnnotations();
      const win = doc.defaultView || globalScope;
      const vw = win.innerWidth || doc.documentElement?.clientWidth || 1280;
      const vh = win.innerHeight || doc.documentElement?.clientHeight || 800;
      const cap = Math.min(200, Math.max(1, Number(maxMarks) || 80));
      const marks = [];

      const container = doc.createElement?.('div');
      if (container) {
        container.id = SOM_OVERLAY_ID;
        container.setAttribute?.('data-agy-som', 'true');
        if (container.style) {
          container.style.cssText =
            'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483645;overflow:hidden;font-family:ui-monospace,SFMono-Regular,monospace;';
        }
      }

      const elements = collectElementsDeep(doc);
      for (const el of elements) {
        if (marks.length >= cap) break;
        if (!el || el.id === SOM_OVERLAY_ID || el.id === '__antigravity-chrome-overlay') continue;
        if (typeof el.closest === 'function' && (el.closest(`#${SOM_OVERLAY_ID}`) || el.closest('#__antigravity-chrome-overlay'))) {
          continue;
        }
        const role = inferRole(el);
        if (!isInteractive(el, role)) continue;
        if (!isRendered(el)) continue;
        const r = el.getBoundingClientRect?.();
        if (!r || r.width < 4 || r.height < 4) continue;
        if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;

        const ref = assignRef(el);
        const mark = marks.length + 1;
        const name = normalizeText(getAccessibleName(el), 60);
        const rect = {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
        marks.push({ mark, ref, role, name, rect });

        if (container && doc.createElement) {
          const box = doc.createElement('div');
          if (box.style) {
            box.style.cssText =
              `position:fixed;left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top)}px;` +
              `width:${Math.max(4, Math.min(vw - Math.max(0, r.left), r.width))}px;` +
              `height:${Math.max(4, Math.min(vh - Math.max(0, r.top), r.height))}px;` +
              'border:1.5px solid #2563eb;border-radius:3px;box-sizing:border-box;background:rgba(37,99,235,0.06);';
          }
          const badge = doc.createElement('span');
          badge.textContent = String(mark);
          if (badge.style) {
            const top = Math.max(0, Math.min(vh - 18, r.top - 10));
            const left = Math.max(0, Math.min(vw - 26, r.left - 2));
            badge.style.cssText =
              `position:fixed;left:${left}px;top:${top}px;` +
              'background:#1d4ed8;color:#fff;font-size:11px;font-weight:700;line-height:1;' +
              'padding:2px 4px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,0.45);';
          }
          container.appendChild?.(box);
          container.appendChild?.(badge);
        }
      }

      if (container && doc.documentElement?.appendChild) {
        doc.documentElement.appendChild(container);
      }
      return { count: marks.length, marks };
    }

    /**
     * Scroll positions of the scrollable ancestors of the element under (x, y), innermost first.
     * A wheel event scrolls the innermost scrollable box, which on app-shell pages is rarely the
     * window, so window.scrollY alone cannot tell whether a scroll happened.
     */
    function getScrollersAt(x, y) {
      const out = { containers: [], overFrame: false };
      if (typeof x !== 'number' || typeof y !== 'number') return out;
      const win = doc.defaultView || globalScope;
      let el = deepElementFromPoint(x, y);
      const hitTag = String(el?.tagName || '').toLowerCase();
      if (hitTag === 'iframe' || hitTag === 'frame') out.overFrame = true;
      let depth = 0;
      while (el && el.nodeType === 1 && depth < 60 && out.containers.length < 6) {
        depth++;
        if (el !== doc.body && el !== doc.documentElement) {
          const scrollHeight = Number(el.scrollHeight || 0);
          const clientHeight = Number(el.clientHeight || 0);
          const scrollWidth = Number(el.scrollWidth || 0);
          const clientWidth = Number(el.clientWidth || 0);
          if (scrollHeight > clientHeight + 1 || scrollWidth > clientWidth + 1) {
            let style = null;
            try {
              style = win.getComputedStyle?.(el) || null;
            } catch {
              style = null;
            }
            const scrollableY = scrollHeight > clientHeight + 1 && /auto|scroll|overlay/.test(String(style?.overflowY || ''));
            const scrollableX = scrollWidth > clientWidth + 1 && /auto|scroll|overlay/.test(String(style?.overflowX || ''));
            if (scrollableY || scrollableX) {
              out.containers.push({
                element: describeElement(el),
                scrollTop: Math.round(Number(el.scrollTop || 0)),
                scrollLeft: Math.round(Number(el.scrollLeft || 0)),
                maxScrollTop: Math.max(0, Math.round(scrollHeight - clientHeight)),
                maxScrollLeft: Math.max(0, Math.round(scrollWidth - clientWidth)),
                scrollableX,
                scrollableY,
              });
            }
          }
        }
        el = getParentElementOrHost(el);
      }
      return out;
    }

    function getActionSnapshot(params) {
      const win = doc.defaultView || globalScope;
      const de = doc.documentElement || {};
      const body = doc.body || {};
      const vw = Number(win.innerWidth || de.clientWidth || 0);
      const vh = Number(win.innerHeight || de.clientHeight || 0);
      const scrollX = Math.round(Number(win.scrollX ?? win.pageXOffset ?? de.scrollLeft ?? 0));
      const scrollY = Math.round(Number(win.scrollY ?? win.pageYOffset ?? de.scrollTop ?? 0));
      const scrollWidth = Math.round(Math.max(Number(de.scrollWidth || 0), Number(body.scrollWidth || 0), vw));
      const scrollHeight = Math.round(Math.max(Number(de.scrollHeight || 0), Number(body.scrollHeight || 0), vh));
      const maxScrollX = Math.max(0, scrollWidth - vw);
      const maxScrollY = Math.max(0, scrollHeight - vh);

      let dialogs = 0;
      let alerts = 0;
      if (typeof doc.querySelectorAll === 'function') {
        for (const el of queryAllDeep(doc, '[role="dialog"],[role="alertdialog"],[role="menu"],dialog[open]')) {
          if (isRendered(el)) dialogs++;
        }
        for (const el of queryAllDeep(doc, '[role="alert"]')) {
          if (isRendered(el)) alerts++;
        }
      }

      return {
        url: win.location?.href || '',
        scrollX,
        scrollY,
        scrollWidth,
        scrollHeight,
        viewportWidth: vw,
        viewportHeight: vh,
        atTop: scrollY <= 1,
        atBottom: scrollY >= maxScrollY - 1,
        atLeft: scrollX <= 1,
        atRight: scrollX >= maxScrollX - 1,
        dialogs,
        alerts,
        ...(Array.isArray(params?.at) && params.at.length === 2 ? { at: getScrollersAt(Number(params.at[0]), Number(params.at[1])) } : {}),
      };
    }

    return {
      readPage: withCallCache(readPage),
      findElements: withCallCache(findElements),
      getPageText: withCallCache(getPageText),
      formInput,
      locateTarget,
      locatePoint,
      hitTestPoint,
      prepareFileTarget,
      clearFileTarget,
      syntheticDomAction,
      uploadFile,
      resolveRef,
      showRefAnnotations,
      clearRefAnnotations,
      getActionSnapshot,
    };
  }

  globalScope.__agyCreateDomAgent = createAgentInstance;
  if (globalScope.document) {
    globalScope.__agyDomAgent = createAgentInstance(globalScope.document);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
