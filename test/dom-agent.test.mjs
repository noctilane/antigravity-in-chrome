import assert from 'node:assert/strict';
import test from 'node:test';

import '../extension/content/dom-agent.js';
import '../extension/content/page-monitors.js';

class MiniShadowRoot {
  constructor(host) {
    this.nodeType = 11;
    this.host = host;
    this.childNodes = [];
    this._elementFromPoint = null;
  }

  appendChild(child) {
    if (typeof child === 'string') {
      this.childNodes.push({ nodeType: 3, nodeValue: child });
    } else {
      child.parentElement = null;
      child.parentNode = this;
      this.childNodes.push(child);
    }
    return child;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  elementFromPoint(x, y) {
    return this._elementFromPoint ? this._elementFromPoint(x, y) : null;
  }

  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (matchMiniSelector(ch, sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  getElementById(id) {
    return this.querySelectorAll('*').find((e) => e.id === id) || null;
  }
}

function matchMiniSelector(el, s) {
  if (s === '*') return true;
  if (s === 'input[type="file"]') return el.tagName === 'INPUT' && (el.type || el.getAttribute('type') || '').toLowerCase() === 'file';
  if (s === 'label[for]') return el.tagName === 'LABEL' && el.getAttribute('for') !== null;
  const labelMatch = s.match(/^label\[for="(.+)"\]$/);
  if (labelMatch) return el.tagName === 'LABEL' && el.getAttribute('for') === labelMatch[1];
  const attrEqMatch = s.match(/^\[([a-zA-Z0-9_-]+)="(.+)"\]$/);
  if (attrEqMatch) return el.getAttribute(attrEqMatch[1]) === attrEqMatch[2];
  const attrPresenceMatch = s.match(/^\[([a-zA-Z0-9_-]+)\]$/);
  if (attrPresenceMatch) return el.getAttribute(attrPresenceMatch[1]) !== null;
  return s.split(',').some((part) => {
    const trimmed = part.trim();
    if (trimmed === '[role="main"]') return el.getAttribute('role') === 'main';
    return el.tagName.toLowerCase() === trimmed.toLowerCase();
  });
}

class MiniElement {
  constructor(tagName, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attrs = { ...attrs };
    this.id = attrs.id || '';
    this.className = attrs.class || '';
    this.hidden = Boolean(attrs.hidden);
    this.disabled = Boolean(attrs.disabled);
    this.checked = Boolean(attrs.checked);
    this.value = attrs.value ?? '';
    this.type = attrs.type || '';
    this.parentElement = null;
    this.parentNode = null;
    this.ownerDocument = null;
    this.shadowRoot = null;
    this.isConnected = true;
    this.events = [];
    this.childNodes = [];
    for (const c of children) this.appendChild(c);
  }

  attachShadow({ mode = 'open' } = {}) {
    const sr = new MiniShadowRoot(this);
    if (mode === 'open') this.shadowRoot = sr;
    return sr;
  }

  getRootNode() {
    let cur = this;
    while (cur) {
      if (cur.nodeType === 11 || cur.nodeType === 9) return cur;
      cur = cur.parentNode || cur.parentElement;
    }
    return this.ownerDocument || null;
  }

  appendChild(child) {
    if (typeof child === 'string') {
      this.childNodes.push({ nodeType: 3, nodeValue: child });
    } else {
      child.parentElement = this;
      child.parentNode = this;
      this.childNodes.push(child);
    }
    return child;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get options() {
    return this.tagName === 'SELECT' ? this.children.filter((c) => c.tagName === 'OPTION') : undefined;
  }

  get textContent() {
    return this.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
  }

  set textContent(val) {
    this.childNodes = [{ nodeType: 3, nodeValue: String(val) }];
  }

  getAttribute(name) {
    if (name === 'id') return this.id || null;
    return name in this.attrs ? String(this.attrs[name]) : null;
  }

  setAttribute(name, value) {
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'type') this.type = String(value);
    this.attrs[name] = String(value);
  }

  removeAttribute(name) {
    if (name === 'id') this.id = '';
    if (name === 'class') this.className = '';
    delete this.attrs[name];
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.tagName?.toLowerCase() === selector.toLowerCase()) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  getBoundingClientRect() {
    return this.attrs._rect || { left: 20, top: 40, width: 100, height: 32 };
  }

  dispatchEvent(evt) {
    this.events.push(evt.type);
    return true;
  }

  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (matchMiniSelector(ch, sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

function buildSampleDoc() {
  const emailInput = new MiniElement('input', { id: 'email', type: 'email', placeholder: 'you@company.com' });
  const emailLabel = new MiniElement('label', { for: 'email' }, ['Work Email']);
  const roleSelect = new MiniElement('select', { id: 'role', 'aria-label': 'Team Role', value: 'viewer' }, [
    new MiniElement('option', { value: 'viewer' }, ['Viewer']),
    new MiniElement('option', { value: 'admin' }, ['Administrator']),
  ]);
  const rememberCheck = new MiniElement('input', { type: 'checkbox', 'aria-label': 'Remember session' });
  const fileInput = new MiniElement('input', { type: 'file', 'aria-label': 'Avatar upload' });
  const submitBtn = new MiniElement('button', { _rect: { left: 100, top: 200, width: 120, height: 40 } }, ['Sign In']);
  const secretHidden = new MiniElement('div', { hidden: true }, ['Should never appear']);

  const main = new MiniElement('main', {}, [
    new MiniElement('h1', {}, ['Account Portal']),
    new MiniElement('p', {}, ['Sign in with your organization credentials.']),
    emailLabel,
    emailInput,
    roleSelect,
    rememberCheck,
    fileInput,
    submitBtn,
    secretHidden,
  ]);
  const body = new MiniElement('body', {}, [main]);

  class FakeDataTransfer {
    constructor() {
      const files = [];
      this.files = files;
      this.items = { add: (f) => files.push(f) };
    }
  }

  const doc = {
    title: 'Account Portal',
    location: { href: 'https://portal.example.com/login' },
    body,
    documentElement: body,
    defaultView: {
      innerWidth: 1440,
      innerHeight: 900,
      Event,
      File,
      DataTransfer: FakeDataTransfer,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
  return { doc, emailInput, roleSelect, rememberCheck, fileInput, submitBtn };
}

test('DOM agent readPage, findElements, getPageText, formInput, and uploadFile work end-to-end', () => {
  const { doc, emailInput, roleSelect, rememberCheck, fileInput } = buildSampleDoc();
  const agent = globalThis.__agyCreateDomAgent(doc);

  // 1. Semantic + interactive tree with stable refs, skipping hidden nodes
  const full = agent.readPage({ filter: 'all' });
  assert.match(full.tree, /heading "Account Portal" \[level=1\]/);
  assert.match(full.tree, /\[ref_1\] textbox "Work Email"/);
  assert.doesNotMatch(full.tree, /Should never appear/);

  const interactiveOnly = agent.readPage({ filter: 'interactive' });
  assert.doesNotMatch(interactiveOnly.tree, /heading "Account Portal"/);
  assert.match(interactiveOnly.tree, /\[ref_1\] textbox "Work Email"/);

  // 2. Natural-language find reuses exact ref IDs and computes click center
  const found = agent.findElements({ query: 'sign in button' });
  assert.ok(found.count >= 1);
  assert.equal(found.matches[0].name, 'Sign In');
  assert.deepEqual(found.matches[0].center, [160, 220]);

  // 3. Clean readable article/main text extraction
  const pageText = agent.getPageText();
  assert.match(pageText.text, /# Account Portal/);
  assert.match(pageText.text, /Sign in with your organization credentials\./);

  // 4. Form input across textbox, select (by visible option text), and checkbox
  agent.formInput({ ref: 'ref_1', value: 'alice@example.com' });
  assert.equal(emailInput.value, 'alice@example.com');
  assert.deepEqual(emailInput.events, ['input', 'change']);

  const selectRef = agent.findElements({ query: 'Team Role' }).matches[0].ref;
  agent.formInput({ ref: selectRef, value: 'Administrator' });
  assert.equal(roleSelect.value, 'admin');

  const checkRef = agent.findElements({ query: 'Remember session' }).matches[0].ref;
  agent.formInput({ ref: checkRef, value: true });
  assert.equal(rememberCheck.checked, true);

  // 5. File upload via DataTransfer into <input type="file">
  const fileRef = agent.findElements({ query: 'Avatar upload' }).matches[0].ref;
  const uploadRes = agent.uploadFile({
    ref: fileRef,
    fileName: 'avatar.png',
    mimeType: 'image/png',
    base64Data: Buffer.from('PNGDATA').toString('base64'),
  });
  assert.equal(uploadRes.mode, 'file-input');
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0].name, 'avatar.png');

  // 6. Synthetic DOM fallback actions (click, hover, scroll, type)
  let clicked = false;
  doc.getElementById('email').focus = () => {
    doc.activeElement = emailInput;
  };
  const btnRef = agent.findElements({ query: 'Sign In' }).matches[0].ref;
  const btnEl = agent.resolveRef(btnRef);
  btnEl.click = () => {
    clicked = true;
  };
  agent.syntheticDomAction({ action: 'left_click', ref: btnRef });
  assert.equal(clicked, true);
  agent.syntheticDomAction({ action: 'hover', ref: btnRef });
  doc.defaultView.scrollBy = () => {};
  assert.equal(agent.syntheticDomAction({ action: 'scroll', scroll_direction: 'down', scroll_amount: 2 }).dy, 240);
  doc.activeElement = emailInput;
  agent.syntheticDomAction({ action: 'type', ref: 'ref_1', text: '.kr' });
  assert.equal(emailInput.value, 'alice@example.com.kr');
});

test('DOM agent: deep SPA nesting, framework-safe checkbox/contenteditable input, serializable locate', () => {
  // 30 layout wrappers around a button: wrappers must not eat the depth budget
  let inner = new MiniElement('button', {}, ['Deep Action']);
  for (let i = 0; i < 30; i++) inner = new MiniElement('div', {}, [inner]);
  const check = new MiniElement('input', { type: 'checkbox', 'aria-label': 'Subscribe' });
  const clicks = [];
  check.click = () => {
    clicks.push('click');
    check.checked = !check.checked; // browsers toggle and fire click/input/change themselves
  };
  const editor = new MiniElement('div', { contenteditable: 'true', 'aria-label': 'Editor' }, ['old']);
  const nav = new MiniElement('nav', { 'aria-label': 'Primary' }, [new MiniElement('button', {}, ['Nested Item'])]);
  const body = new MiniElement('body', {}, [inner, check, editor, nav]);
  const execCalls = [];
  const doc = {
    title: 'SPA',
    location: { href: 'https://spa.example.com' },
    body,
    documentElement: body,
    defaultView: { Event, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    getElementById: () => null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    createRange: () => ({ selectNodeContents() {} }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    execCommand: (cmd, _ui, value) => {
      execCalls.push([cmd, value]);
      editor.textContent = value;
      return true;
    },
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  const page = agent.readPage({});
  assert.match(page.tree, /button "Deep Action"/);

  const checkRef = agent.findElements({ query: 'Subscribe' }).matches[0].ref;
  agent.formInput({ ref: checkRef, value: true });
  assert.deepEqual([check.checked, clicks.length, check.events.length], [true, 1, 0]); // no duplicate synthetic events
  agent.formInput({ ref: checkRef, value: true }); // already checked -> no toggle back
  assert.equal(clicks.length, 1);

  const editorRef = agent.findElements({ query: 'Editor' }).matches[0].ref;
  agent.formInput({ ref: editorRef, value: 'Hello **world**' });
  assert.deepEqual(execCalls, [['insertText', 'Hello **world**']]);

  const point = agent.locatePoint({ ref: checkRef });
  assert.deepEqual(Object.keys(point).sort(), ['found', 'rect', 'x', 'y']);
  assert.doesNotThrow(() => structuredClone(point));

  // Emitted-depth limit is reported instead of silently dropping content
  assert.match(page.tree, /navigation "Primary"\n  \[ref_\d+\] button "Nested Item"/);
  const nested = agent.readPage({ depth: 0 });
  assert.doesNotMatch(nested.tree, /Nested Item/);
  assert.match(nested.tree, /deeper elements omitted at depth 0/);
});

test('DOM agent computes each element style at most once per call (no O(n*depth) blowup)', () => {
  let card = (i) => {
    let inner = new MiniElement('div', {}, [
      new MiniElement('label', { for: `f${i}` }, [`Field ${i}`]),
      new MiniElement('input', { id: `f${i}` }),
      new MiniElement('button', {}, [`Action ${i}`]),
      ...Array.from({ length: 20 }, (_, j) => new MiniElement('li', {}, [new MiniElement('span', {}, [`Item ${i}-${j}`])])),
    ]);
    for (let d = 0; d < 10; d++) inner = new MiniElement('div', d === 5 ? { id: `w${i}` } : {}, [inner]);
    return inner;
  };
  const body = new MiniElement('body', {}, Array.from({ length: 30 }, (_, i) => card(i)));
  const elementCount = body.querySelectorAll('*').length;
  let styleCalls = 0;
  let labelQueries = 0;
  const doc = {
    title: 'Big',
    location: { href: 'https://big.example.com' },
    body,
    documentElement: body,
    defaultView: {
      Event,
      getComputedStyle: () => {
        styleCalls++;
        return { display: 'block', visibility: 'visible', opacity: '1' };
      },
    },
    getElementById: () => null,
    querySelector: (q) => {
      if (q.startsWith('label[for=')) labelQueries++;
      return body.querySelector(q);
    },
    querySelectorAll: (q) => body.querySelectorAll(q),
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  const found = agent.findElements({ query: 'Action 29' });
  assert.equal(found.matches[0].name, 'Action 29');
  assert.ok(styleCalls <= elementCount + 1, `find: ${styleCalls} style calls for ${elementCount} elements`);
  assert.equal(labelQueries, 0); // labels resolved from one batched lookup

  styleCalls = 0;
  const page = agent.readPage({});
  assert.match(page.tree, /textbox "Field 7"/);
  assert.ok(styleCalls <= elementCount + 1, `read_page: ${styleCalls} style calls`);

  // Caches are per call: a style change between calls is observed
  styleCalls = 0;
  agent.findElements({ query: 'Action 1' });
  assert.ok(styleCalls > 0);
});

test('find skips elements inside hidden ancestors (closed menus/modals)', () => {
  const closedMenu = new MiniElement('div', { hidden: true }, [
    new MiniElement('ul', {}, [new MiniElement('li', {}, [new MiniElement('button', {}, ['Delete account'])])]),
  ]);
  const ariaHiddenModal = new MiniElement('div', { 'aria-hidden': 'true' }, [new MiniElement('button', {}, ['Delete forever'])]);
  const visibleDelete = new MiniElement('button', { _rect: { left: 300, top: 400, width: 80, height: 30 } }, ['Delete draft']);
  const body = new MiniElement('body', {}, [closedMenu, ariaHiddenModal, new MiniElement('main', {}, [visibleDelete])]);
  const doc = {
    title: 'Menus',
    location: { href: 'https://app.example.com' },
    body,
    documentElement: body,
    defaultView: { Event, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    getElementById: () => null,
    querySelector: (q) => body.querySelector(q),
    querySelectorAll: (q) => body.querySelectorAll(q),
  };
  const agent = globalThis.__agyCreateDomAgent(doc);
  const found = agent.findElements({ query: 'Delete' });
  const names = found.matches.map((m) => m.name);
  assert.ok(!names.some((n) => /Delete account|Delete forever/.test(n)), names.join(', '));
  assert.deepEqual([found.matches[0].role, found.matches[0].name, found.matches[0].center], ['button', 'Delete draft', [340, 415]]);
  // read_page already skipped hidden subtrees; find is now consistent with it
  assert.doesNotMatch(agent.readPage({}).tree, /Delete account|Delete forever/);
});

test('Page monitors capture uncaught errors and fetch/XHR requests without touching console', async () => {
  const listeners = {};
  class FakeXHR {
    open(_m, _u) {}
    addEventListener(evt, cb) {
      if (evt === 'loadend') this._onloadend = cb;
    }
    send() {
      this.status = 201;
      this._onloadend?.();
    }
  }
  const fakeWindow = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    XMLHttpRequest: FakeXHR,
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
    async fetch(url, init) {
      return { status: url.includes('/fail') ? 500 : 200, ok: !url.includes('/fail') };
    },
  };

  const originalLog = fakeWindow.console.log;
  const monitors = globalThis.__agyInstallMonitors(fakeWindow);
  assert.equal(fakeWindow.console.log, originalLog); // console is left untouched on every site
  fakeWindow.console.error('Auth token expired');
  listeners.error?.({ message: 'ReferenceError: foo is not defined', filename: 'app.js', lineno: 12 });
  listeners.unhandledrejection?.({ reason: new Error('Auth token expired') });

  await fakeWindow.fetch('https://api.example.com/v1/users', { method: 'POST' });
  await fakeWindow.fetch('https://api.example.com/v1/fail');
  const xhr = new fakeWindow.XMLHttpRequest();
  xhr.open('PUT', 'https://api.example.com/v1/users/1');
  xhr.send();

  const errOnly = monitors.readConsole({ onlyErrors: true });
  assert.deepEqual(
    errOnly.messages.map((m) => [m.level, m.text]),
    [
      ['exception', 'ReferenceError: foo is not defined'],
      ['unhandledrejection', 'Error: Auth token expired'],
    ],
  );

  const netFiltered = monitors.readNetwork({ urlPattern: '/users', clear: true });
  assert.equal(netFiltered.count, 2);
  assert.equal(netFiltered.requests[0].method, 'POST');
  assert.equal(netFiltered.requests[1].type, 'xhr');
  assert.equal(monitors.readNetwork().count, 0);

  // Invalid regex falls back to literal match and limit=0 returns empty instead of all items
  assert.equal(monitors.readConsole({ pattern: 'Auth (' }).count, 0);
  assert.equal(monitors.readConsole({ limit: 0 }).count, 0);
});

test('DOM agent masks passwords in find/name and fails loudly on unsupported fallback actions', () => {
  const pwInput = new MiniElement('input', { type: 'password', id: 'pw', value: 's3cr3t!' });
  const hScroller = new MiniElement('div', { id: 'table' }, [pwInput]);
  hScroller.scrollWidth = 1000;
  hScroller.clientWidth = 300;
  hScroller.scrollHeight = 200;
  hScroller.clientHeight = 200;
  let scrolledArgs = null;
  hScroller.scrollBy = (dx, dy) => {
    scrolledArgs = [dx, dy];
  };
  const body = new MiniElement('body', {}, [hScroller]);
  const doc = {
    title: 'Login',
    location: { href: 'https://auth.example.com' },
    body,
    documentElement: body,
    defaultView: { Event, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    getElementById: (id) => (id === 'pw' ? pwInput : null),
    querySelector: (q) => body.querySelector(q),
    querySelectorAll: (q) => body.querySelectorAll(q),
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  const page = agent.readPage({});
  assert.doesNotMatch(page.tree, /s3cr3t!/);
  assert.match(page.tree, /value="••••••••"/);

  const found = agent.findElements({ query: 'pw' });
  assert.equal(found.matches[0].name, '');
  assert.equal(found.matches[0].value, '••••••••');

  // Horizontal scroll uses the container's scrollWidth, right_click dispatches contextmenu,
  // and debugger-only actions throw instead of falsely reporting ok
  agent.syntheticDomAction({ action: 'right_click', ref: found.matches[0].ref });
  assert.ok(pwInput.events.includes('contextmenu'));
  assert.throws(() => agent.syntheticDomAction({ action: 'left_click_drag', ref: found.matches[0].ref }), /chrome\.debugger/);

  doc.elementFromPoint = () => hScroller;
  agent.syntheticDomAction({ action: 'scroll', coordinate: [10, 10], scroll_direction: 'right', scroll_amount: 1 });
  assert.deepEqual(scrolledArgs, [120, 0]);
});

test('DOM agent strips redundant wrappers, li value="", no-op href="#", and empty bullets to save tokens', () => {
  const mailLink = new MiniElement('a', { href: 'https://www.naver.com/mail' }, ['메일']);
  const liItem = new MiniElement('li', { value: 0 }, [mailLink]);
  const presTab = new MiniElement('li', { role: 'presentation', value: 0 }, [
    new MiniElement('a', { role: 'tab', href: '#' }, ['뉴스스탠드']),
  ]);
  const logoLink = new MiniElement('a', { href: '#' }, [new MiniElement('img', { alt: '연합뉴스' })]);
  const emptyNoopLink = new MiniElement('a', { href: '#' }, []);
  const jsLink = new MiniElement('a', { href: 'javascript:void(0)' }, ['더보기']);
  const emptyLi = new MiniElement('li', {}, [new MiniElement('div', {}, [''])]);
  const body = new MiniElement('body', {}, [
    new MiniElement('ul', {}, [liItem, presTab, emptyLi]),
    logoLink,
    emptyNoopLink,
    jsLink,
  ]);
  const doc = {
    title: 'NAVER',
    location: { href: 'https://www.naver.com/', origin: 'https://www.naver.com' },
    body,
    documentElement: body,
    defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    querySelector: (q) => body.querySelector(q),
    querySelectorAll: (q) => body.querySelectorAll(q),
  };

  const agent = globalThis.__agyCreateDomAgent(doc);
  const compact = agent.readPage({ filter: 'all' });

  // No li value="" or duplicate wrapper lines or presentation noise; href omitted by default
  assert.doesNotMatch(compact.tree, /value=""/);
  assert.doesNotMatch(compact.tree, /\bli "메일"/);
  assert.doesNotMatch(compact.tree, /\bpresentation\b/);
  assert.doesNotMatch(compact.tree, /href=/);
  // Img alt inside link becomes the link's accessible name; empty noop link is dropped
  assert.match(compact.tree, /link "연합뉴스"/);
  assert.match(compact.tree, /link "더보기"/);
  assert.equal(compact.tree.split('\n').length, 4);

  // include_href: true emits compact same-origin href while still omitting # and javascript:
  const withHref = agent.readPage({ filter: 'all', include_href: true });
  assert.match(withHref.tree, /link "메일" href="\/mail"/);
  assert.doesNotMatch(withHref.tree, /href="#"/);
  assert.doesNotMatch(withHref.tree, /javascript:/);

  // find() skips html/body and redundant non-interactive ancestor containers
  const foundNews = agent.findElements({ query: '뉴스스탠드' });
  assert.equal(foundNews.count, 1);
  assert.equal(foundNews.matches[0].role, 'tab');
  assert.equal(foundNews.matches[0].value, undefined);

  // viewport_only filters out elements far below the viewport
  doc.defaultView.innerWidth = 1200;
  doc.defaultView.innerHeight = 600;
  jsLink.attrs._rect = { left: 10, top: 2000, bottom: 2030, right: 100, width: 90, height: 30 };
  mailLink.attrs._rect = { left: 10, top: 20, bottom: 50, right: 100, width: 90, height: 30 };
  const vpOnly = agent.readPage({ filter: 'interactive', viewport_only: true });
  assert.match(vpOnly.tree, /메일/);
  assert.doesNotMatch(vpOnly.tree, /더보기/);

  const pageText = agent.getPageText();
  assert.doesNotMatch(pageText.text, /^-\s*$/m);
});

test('readPage does not repeat cells/list items inside a link or button, but keeps nested controls', () => {
  const E = (tag, attrs, children) => new MiniElement(tag, attrs, children);
  const calendar = E('a', { href: '/calendar' }, [
    E('span', {}, ['2026년 12월 캘린더']),
    E('table', {}, [
      E('tr', {}, [E('th', {}, [E('span', {}, ['일'])]), E('th', {}, [E('span', {}, ['월'])])]),
      E('tr', {}, [E('td', {}, [E('span', {}, ['30'])]), E('td', {}, [E('span', {}, ['31'])])]),
    ]),
  ]);
  const weather = E('a', { href: '/weather' }, [
    E('ul', {}, [E('li', {}, [E('em', {}, ['서울'])]), E('li', {}, [E('em', {}, ['맑음'])])]),
  ]);
  // A card-style link that wraps real controls must still expose them
  const card = E('a', { href: '/item' }, [
    E('p', {}, [E('b', {}, ['Item title'])]),
    E('div', {}, [E('button', {}, ['Add to cart']), E('input', { type: 'text', 'aria-label': 'Quantity' })]),
  ]);
  // Not a leaf control: a focusable region keeps listing its content
  const region = E('div', { tabindex: '0', 'aria-label': 'Feed' }, [E('p', {}, [E('i', {}, ['Region paragraph'])])]);
  const outside = E('ul', {}, [E('li', {}, [E('em', {}, ['Outside item'])])]);
  const body = E('body', {}, [calendar, weather, card, region, outside]);
  const doc = {
    title: 'Portal',
    location: { href: 'https://portal.example.com' },
    body,
    documentElement: body,
    defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    getElementById: () => null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
  const tree = globalThis.__agyCreateDomAgent(doc).readPage({}).tree;
  const lines = tree.split('\n').map((l) => l.trim());

  assert.ok(lines.some((l) => /^\[ref_\d+\] link "2026년 12월 캘린더 일 월 30 31"$/.test(l)), tree);
  assert.ok(lines.some((l) => /^\[ref_\d+\] link "서울 맑음"$/.test(l)), tree);
  assert.ok(!lines.some((l) => /^(th|td|li) "(일|월|30|31|서울|맑음)"$/.test(l)), tree);

  assert.ok(lines.some((l) => /^\[ref_\d+\] button "Add to cart"$/.test(l)), tree);
  assert.ok(lines.some((l) => /^\[ref_\d+\] textbox "Quantity"$/.test(l)), tree);
  assert.ok(!lines.includes('p "Item title"'), tree);

  assert.ok(lines.includes('p "Region paragraph"'), tree);
  assert.ok(lines.includes('li "Outside item"'), tree);
});

test('hidden <input type="file"> discovery in readPage and findElements without leaking hidden buttons', () => {
  const hiddenWrapper = new MiniElement('div', { id: 'hidden-wrap', _style: { display: 'none' } }, [
    new MiniElement('button', {}, ['Should stay hidden']),
    new MiniElement('input', { type: 'file', 'aria-label': 'Hidden avatar', id: 'hidden-file' }),
  ]);
  const visibleFile = new MiniElement('input', { type: 'file', 'aria-label': 'Visible doc', id: 'vis-file' });
  const hiddenDirect = new MiniElement('input', { type: 'file', hidden: true, 'aria-label': 'Hidden direct' });
  const body = new MiniElement('body', {}, [hiddenWrapper, visibleFile, hiddenDirect]);
  const doc = {
    title: 'Uploads',
    location: { href: 'https://files.example.com' },
    body,
    documentElement: body,
    defaultView: {
      Event,
      getComputedStyle: (el) => el.attrs._style || { display: 'block', visibility: 'visible', opacity: '1' },
    },
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  const page = agent.readPage({ filter: 'all' });
  assert.doesNotMatch(page.tree, /Should stay hidden/);
  assert.match(page.tree, /\[ref_\d+\] file "Visible doc" type="file"(?! hidden)/);
  assert.match(page.tree, /\[ref_\d+\] file "Hidden avatar" type="file" hidden/);
  assert.match(page.tree, /\[ref_\d+\] file "Hidden direct" type="file" hidden/);
  // Visible file input must not be emitted twice by the post-pass
  assert.equal((page.tree.match(/Visible doc/g) || []).length, 1);

  // findElements discovers hidden file inputs via CSS selector and semantic query
  const byCss = agent.findElements({ query: 'input[type="file"]' });
  assert.equal(byCss.count, 3);
  const byName = agent.findElements({ query: 'Hidden avatar' });
  assert.equal(byName.count, 1);
  assert.equal(byName.matches[0].role, 'file');
  // Hidden button remains excluded
  assert.equal(agent.findElements({ query: 'Should stay hidden' }).count, 0);

  // readPage({ ref_id }) targeting a self-hidden <input type="file"> still returns it
  const hiddenDirectRef = agent.findElements({ query: 'Hidden direct' }).matches[0].ref;
  const targeted = agent.readPage({ ref_id: hiddenDirectRef });
  assert.match(targeted.tree, /\[ref_\d+\] file "Hidden direct" type="file" hidden/);
});

test('prepareFileTarget and clearFileTarget work in light DOM, containers, and open Shadow DOM', () => {
  const lightFile = new MiniElement('input', { type: 'file', id: 'light-file' });
  const host = new MiniElement('file-widget', { id: 'host' });
  const sr = host.attachShadow({ mode: 'open' });
  const shadowFile = new MiniElement('input', { type: 'file', id: 'shadow-file' });
  sr.appendChild(shadowFile);
  const dropzone = new MiniElement('div', { id: 'dropzone' }, ['Drop here']);
  const body = new MiniElement('body', {}, [lightFile, host, dropzone]);
  const doc = {
    title: 'Markers',
    location: { href: 'https://marker.example.com' },
    body,
    documentElement: body,
    defaultView: { Event, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  const lightRef = agent.findElements({ query: 'light-file' }).matches[0].ref;
  const prepLight = agent.prepareFileTarget({ ref: lightRef, marker: 'm-light' });
  assert.deepEqual(prepLight, {
    found: true,
    isFileInput: true,
    selector: '[data-agy-file-target="m-light"]',
  });
  assert.equal(lightFile.getAttribute('data-agy-file-target'), 'm-light');
  assert.deepEqual(agent.clearFileTarget({ marker: 'm-light' }), { cleared: true });
  assert.equal(lightFile.getAttribute('data-agy-file-target'), null);

  // Shadow host containing an <input type="file"> inside open shadowRoot
  const hostRef = agent.findElements({ query: 'host' }).matches[0].ref;
  const prepShadow = agent.prepareFileTarget({ ref: hostRef, marker: 'm-shadow' });
  assert.deepEqual(prepShadow, {
    found: true,
    isFileInput: true,
    selector: '[data-agy-file-target="m-shadow"]',
  });
  assert.equal(shadowFile.getAttribute('data-agy-file-target'), 'm-shadow');
  assert.deepEqual(agent.clearFileTarget({ marker: 'm-shadow' }), { cleared: true });
  assert.equal(shadowFile.getAttribute('data-agy-file-target'), null);
  // Clearing again returns cleared: false
  assert.deepEqual(agent.clearFileTarget({ marker: 'm-shadow' }), { cleared: false });

  // Dropzone without file input
  const dropRef = agent.findElements({ query: 'dropzone' }).matches[0].ref;
  assert.deepEqual(agent.prepareFileTarget({ ref: dropRef, marker: 'm-drop' }), {
    found: true,
    isFileInput: false,
  });
});

test('uploadFile supports multi-file arrays for both file-input and dropzone, preserving single-file compatibility', () => {
  const host = new MiniElement('shadow-uploader', { id: 'uploader' });
  const sr = host.attachShadow({ mode: 'open' });
  const shadowFile = new MiniElement('input', { type: 'file', id: 'multi-file' });
  sr.appendChild(shadowFile);
  const dropzone = new MiniElement('div', { id: 'drop' }, ['Drop files']);
  const body = new MiniElement('body', {}, [host, dropzone]);

  class FakeDataTransfer {
    constructor() {
      const files = [];
      this.files = files;
      this.items = { add: (f) => files.push(f) };
    }
  }

  const doc = {
    title: 'MultiUpload',
    location: { href: 'https://upload.example.com' },
    body,
    documentElement: body,
    defaultView: {
      Event,
      File,
      DataTransfer: FakeDataTransfer,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  // Multi-file into file-input inside Shadow DOM
  const uploaderRef = agent.findElements({ query: 'uploader' }).matches[0].ref;
  const multiRes = agent.uploadFile({
    ref: uploaderRef,
    files: [
      { fileName: 'a.txt', mimeType: 'text/plain', base64Data: Buffer.from('hello').toString('base64') },
      { fileName: 'b.png', mimeType: 'image/png', base64Data: Buffer.from('PNG!').toString('base64') },
    ],
  });
  assert.deepEqual(multiRes, {
    uploaded: true,
    mode: 'file-input',
    fileCount: 2,
    fileName: 'a.txt',
    fileNames: ['a.txt', 'b.png'],
    size: 9,
  });
  assert.equal(shadowFile.files.length, 2);
  assert.deepEqual(shadowFile.files.map((f) => f.name), ['a.txt', 'b.png']);
  assert.deepEqual(shadowFile.events, ['input', 'change']);

  // Multi-file into dropzone
  const dropRef = agent.findElements({ query: 'drop' }).matches[0].ref;
  const dropRes = agent.uploadFile({
    ref: dropRef,
    files: [
      { fileName: 'x.pdf', mimeType: 'application/pdf', base64Data: Buffer.from('PDF').toString('base64') },
      { fileName: 'y.jpg', mimeType: 'image/jpeg', base64Data: Buffer.from('JPG12').toString('base64') },
    ],
  });
  assert.deepEqual(dropRes, {
    uploaded: true,
    mode: 'dropzone',
    fileCount: 2,
    fileName: 'x.pdf',
    fileNames: ['x.pdf', 'y.jpg'],
    size: 8,
  });
  assert.deepEqual(dropzone.events, ['dragenter', 'dragover', 'drop']);

  // Single-file backwards-compatible call
  const singleRes = agent.uploadFile({
    ref: dropRef,
    fileName: 'only.txt',
    mimeType: 'text/plain',
    base64Data: Buffer.from('one').toString('base64'),
  });
  assert.deepEqual(singleRes, {
    uploaded: true,
    mode: 'dropzone',
    fileCount: 1,
    fileName: 'only.txt',
    fileNames: ['only.txt'],
    size: 3,
  });
});

test('open and nested Shadow DOM support across readPage, findElements, getPageText, labels, hidden host, locateTarget', () => {
  const outerHost = new MiniElement('outer-card', { id: 'outer' }, [
    new MiniElement('span', {}, ['Light slotted text']),
  ]);
  const outerSr = outerHost.attachShadow({ mode: 'open' });
  const heading = new MiniElement('h2', {}, ['Shadow Heading']);
  const slot = new MiniElement('slot', {});
  const lblTitle = new MiniElement('span', { id: 'sr-title' }, ['Shadow Nickname']);
  const labelledInput = new MiniElement('input', { id: 'nick', 'aria-labelledby': 'sr-title' });
  const innerHost = new MiniElement('inner-widget', { id: 'inner' });
  const innerSr = innerHost.attachShadow({ mode: 'open' });
  const innerLabel = new MiniElement('label', { for: 'inner-email' }, ['Inner Email']);
  const innerInput = new MiniElement('input', { id: 'inner-email', type: 'email' });
  const innerBtn = new MiniElement('button', { _rect: { left: 50, top: 60, width: 80, height: 30 } }, ['Shadow Submit']);
  innerSr.appendChild(innerLabel);
  innerSr.appendChild(innerInput);
  innerSr.appendChild(innerBtn);
  outerSr.appendChild(heading);
  outerSr.appendChild(slot);
  outerSr.appendChild(lblTitle);
  outerSr.appendChild(labelledInput);
  outerSr.appendChild(innerHost);

  // Hidden shadow host ancestor must make nested shadow button excluded by findElements
  const hiddenHost = new MiniElement('hidden-card', { hidden: true });
  const hiddenSr = hiddenHost.attachShadow({ mode: 'open' });
  hiddenSr.appendChild(new MiniElement('button', {}, ['Ghost Shadow Button']));

  const body = new MiniElement('body', {}, [outerHost, hiddenHost]);
  const doc = {
    title: 'Shadow',
    location: { href: 'https://shadow.example.com' },
    body,
    documentElement: body,
    defaultView: {
      Event,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    elementFromPoint: (x, y) => (x === 90 && y === 75 ? outerHost : null),
  };
  outerSr._elementFromPoint = (x, y) => (x === 90 && y === 75 ? innerHost : null);
  innerSr._elementFromPoint = (x, y) => (x === 90 && y === 75 ? innerBtn : null);

  const agent = globalThis.__agyCreateDomAgent(doc);

  // readPage sees shadow + nested shadow + labels, and does not double-visit slotted text
  const page = agent.readPage({ filter: 'all' });
  assert.match(page.tree, /heading "Shadow Heading" \[level=2\]/);
  assert.match(page.tree, /textbox "Shadow Nickname"/);
  assert.match(page.tree, /textbox "Inner Email"/);
  assert.match(page.tree, /button "Shadow Submit"/);
  assert.doesNotMatch(page.tree, /Ghost Shadow Button/);

  // findElements finds shadow nodes and respects hidden shadow host ancestor
  assert.equal(agent.findElements({ query: 'Shadow Submit' }).count, 1);
  const innerEmailMatches = agent.findElements({ query: 'Inner Email' }).matches;
  assert.ok(innerEmailMatches.some((m) => m.tag === 'input' && m.name === 'Inner Email'));
  assert.equal(agent.findElements({ query: 'Ghost Shadow Button' }).count, 0);

  // getPageText includes shadow content and slotted light text exactly once
  const pageText = agent.getPageText().text;
  assert.match(pageText, /## Shadow Heading/);
  assert.equal((pageText.match(/Light slotted text/g) || []).length, 1);

  // locateTarget pierces nested open shadow roots
  const target = agent.locateTarget({ coordinate: [90, 75] });
  assert.equal(target.el, innerBtn);
});

test('hitTestPoint and locatePoint emit warnings for occluded, empty_background, inactive_label, and skip overlay', () => {
  const stickyHeader = new MiniElement('header', {
    id: 'sticky-nav',
    class: 'top-bar sticky',
    _style: { display: 'block', visibility: 'visible', opacity: '1', position: 'sticky' },
  }, ['Site Header']);
  const targetBtn = new MiniElement('button', {
    id: 'buy-btn',
    _rect: { left: 100, top: 100, width: 100, height: 40 },
  }, ['Buy Now']);
  const inactiveLabel = new MiniElement('label', { id: 'plain-label' }, ['Just text']);
  const activeLabel = new MiniElement('label', { for: 'buy-btn' }, ['Buy label']);
  const overlay = new MiniElement('div', { id: '__antigravity-chrome-overlay' }, [
    new MiniElement('span', {}, ['Overlay Pill']),
  ]);
  const host = new MiniElement('shadow-btn-host', {});
  const sr = host.attachShadow({ mode: 'open' });
  const srBtn = new MiniElement('button', { _rect: { left: 300, top: 300, width: 100, height: 40 } }, ['Shadow Buy']);
  sr.appendChild(srBtn);
  sr._elementFromPoint = (x, y) => (x === 350 && y === 320 ? srBtn : null);

  const body = new MiniElement('body', {}, [stickyHeader, targetBtn, inactiveLabel, activeLabel, host, overlay]);
  const doc = {
    title: 'HitTest',
    location: { href: 'https://hit.example.com' },
    body,
    documentElement: body,
    defaultView: {
      Event,
      getComputedStyle: (el) => el.attrs._style || { display: 'block', visibility: 'visible', opacity: '1' },
    },
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    elementsFromPoint: (x, y) => {
      if (x === 150 && y === 120) return [overlay, stickyHeader, targetBtn, body];
      if (x === 5 && y === 5) return [body];
      if (x === 20 && y === 20) return [inactiveLabel, body];
      if (x === 30 && y === 30) return [activeLabel, body];
      if (x === 350 && y === 320) return [overlay, host, body];
      return [];
    },
  };
  const agent = globalThis.__agyCreateDomAgent(doc);

  const buyRef = agent.findElements({ query: 'Buy label' }).matches.find((m) => m.tag === 'button').ref;
  const occludedPoint = agent.locatePoint({ ref: buyRef });
  assert.ok(Array.isArray(occludedPoint.warnings));
  assert.equal(occludedPoint.warnings.length, 1);
  assert.equal(occludedPoint.warnings[0].code, 'occluded');
  assert.equal(occludedPoint.warnings[0].topElement.tag, 'header');
  assert.equal(occludedPoint.warnings[0].topElement.id, 'sticky-nav');
  assert.equal(occludedPoint.warnings[0].topElement.position, 'sticky');

  // Empty background
  const emptyRes = agent.hitTestPoint({ x: 5, y: 5 });
  assert.equal(emptyRes.warnings.length, 1);
  assert.equal(emptyRes.warnings[0].code, 'empty_background');

  // Inactive vs active label
  const inactiveRes = agent.hitTestPoint({ x: 20, y: 20 });
  assert.equal(inactiveRes.warnings.length, 1);
  assert.equal(inactiveRes.warnings[0].code, 'inactive_label');
  const activeRes = agent.hitTestPoint({ x: 30, y: 30 });
  assert.equal(activeRes.warnings.length, 0);

  // Unoccluded shadow button (overlay skipped): no warnings property attached to locatePoint
  const shadowRef = agent.findElements({ query: 'Shadow Buy' }).matches[0].ref;
  const shadowPoint = agent.locatePoint({ ref: shadowRef });
  assert.equal('warnings' in shadowPoint, false);
});

