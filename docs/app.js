(function () {
  const { LANGUAGES, UI, PREVIEW_SNIPPETS, TOOLS } = window.AGY_I18N;
  const REPO_URL = 'https://github.com/noctilane/antigravity-in-chrome';
  const README_BY_LANG = {
    en: 'README.md',
    ko: 'README.ko.md',
    ja: 'README.ja.md',
    'zh-CN': 'README.zh-CN.md',
    'zh-TW': 'README.zh-TW.md',
    es: 'README.es.md',
    fr: 'README.fr.md',
    de: 'README.de.md',
    'pt-BR': 'README.pt-BR.md',
    ru: 'README.ru.md',
  };

  let currentLang = detectInitialLang();
  let currentCategory = 'all';
  let currentQuery = '';
  let currentPreview = 'flow';

  function normalizeLang(raw) {
    if (!raw) return null;
    const cleaned = String(raw).trim().replace('_', '-');
    if (UI[cleaned]) return cleaned;
    const lower = cleaned.toLowerCase();
    if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-hant')) return 'zh-TW';
    if (lower.startsWith('zh')) return 'zh-CN';
    if (lower.startsWith('pt')) return 'pt-BR';
    const short = lower.split('-')[0];
    return UI[short] ? short : null;
  }

  function detectInitialLang() {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = normalizeLang(params.get('lang'));
    if (fromUrl) return fromUrl;
    try {
      const saved = normalizeLang(window.localStorage.getItem('agy-docs-lang'));
      if (saved) return saved;
    } catch {
      // ignore storage restrictions
    }
    for (const navLang of navigator.languages || [navigator.language]) {
      const match = normalizeLang(navLang);
      if (match) return match;
    }
    return 'en';
  }

  function t(key) {
    return UI[currentLang]?.[key] ?? UI.en[key] ?? key;
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
      btn.innerHTML =
        theme === 'dark'
          ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>'
          : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
    }
  }

  function initTheme() {
    let theme = null;
    try {
      theme = window.localStorage.getItem('agy-docs-theme');
    } catch {
      // ignore
    }
    if (theme !== 'light' && theme !== 'dark') {
      theme = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
    }
    applyTheme(theme);
  }

  function renderLanguageSelect() {
    const select = document.getElementById('lang-select');
    if (!select) return;
    select.innerHTML = '';
    for (const lang of LANGUAGES) {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      if (lang.code === currentLang) opt.selected = true;
      select.appendChild(opt);
    }
  }

  function renderTranslations() {
    document.documentElement.lang = currentLang;
    document.title = t('pageTitle');
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) metaDesc.setAttribute('content', t('metaDescription'));

    for (const el of document.querySelectorAll('[data-i18n]')) {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    }
    for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    }

    const readmeLink = document.getElementById('footer-readme-link');
    if (readmeLink) {
      const file = README_BY_LANG[currentLang] || 'README.md';
      readmeLink.href = `${REPO_URL}/blob/main/${file}`;
    }

    renderTools();
  }

  function renderPreview() {
    const pre = document.getElementById('preview-code');
    if (pre) pre.textContent = PREVIEW_SNIPPETS[currentPreview] || PREVIEW_SNIPPETS.flow;
    for (const btn of document.querySelectorAll('.preview-tab-btn')) {
      const active = btn.getAttribute('data-preview') === currentPreview;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  }

  function renderTools() {
    const grid = document.getElementById('tools-grid');
    if (!grid) return;
    const q = currentQuery.trim().toLowerCase();
    const filtered = TOOLS.filter((tool) => {
      if (currentCategory !== 'all' && tool.cat !== currentCategory) return false;
      if (!q) return true;
      const desc = (tool[currentLang] || tool.en).toLowerCase();
      return (
        tool.name.toLowerCase().includes(q) ||
        tool.params.toLowerCase().includes(q) ||
        desc.includes(q) ||
        tool.en.toLowerCase().includes(q)
      );
    });

    grid.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = t('emptyTools');
      grid.appendChild(empty);
      return;
    }

    for (const tool of filtered) {
      const card = document.createElement('article');
      card.className = 'tool-card';

      const head = document.createElement('div');
      head.className = 'tool-head';

      const name = document.createElement('span');
      name.className = 'tool-name';
      name.textContent = tool.name;

      const badge = document.createElement('span');
      badge.className = `badge ${tool.mode === 'ro' ? 'badge-ro' : 'badge-rw'}`;
      badge.textContent =
        tool.mode === 'ro'
          ? t('badgeReadOnly')
          : tool.mode === 'cond'
            ? t('badgeConditional')
            : t('badgeApproval');

      head.appendChild(name);
      head.appendChild(badge);

      const desc = document.createElement('p');
      desc.className = 'tool-desc';
      desc.textContent = tool[currentLang] || tool.en;

      const params = document.createElement('div');
      params.className = 'tool-params';
      params.textContent = tool.params;

      card.appendChild(head);
      card.appendChild(desc);
      card.appendChild(params);
      grid.appendChild(card);
    }
  }

  function bindEvents() {
    const langSelect = document.getElementById('lang-select');
    langSelect?.addEventListener('change', (e) => {
      const next = normalizeLang(e.target.value) || 'en';
      currentLang = next;
      try {
        window.localStorage.setItem('agy-docs-lang', next);
      } catch {
        // ignore
      }
      const url = new URL(window.location.href);
      if (next === 'en') url.searchParams.delete('lang');
      else url.searchParams.set('lang', next);
      window.history.replaceState({}, '', url.toString());
      renderTranslations();
    });

    const themeBtn = document.getElementById('theme-toggle');
    themeBtn?.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = cur === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem('agy-docs-theme', next);
      } catch {
        // ignore
      }
      applyTheme(next);
    });

    for (const btn of document.querySelectorAll('.preview-tab-btn')) {
      btn.addEventListener('click', () => {
        currentPreview = btn.getAttribute('data-preview') || 'flow';
        renderPreview();
      });
    }

    for (const btn of document.querySelectorAll('.filter-btn')) {
      btn.addEventListener('click', () => {
        currentCategory = btn.getAttribute('data-cat') || 'all';
        for (const other of document.querySelectorAll('.filter-btn')) {
          other.classList.toggle('active', other === btn);
        }
        renderTools();
      });
    }

    const searchInput = document.getElementById('tool-search');
    searchInput?.addEventListener('input', (e) => {
      currentQuery = e.target.value || '';
      renderTools();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && document.activeElement !== searchInput && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
        e.preventDefault();
        searchInput?.focus();
      }
    });

    for (const btn of document.querySelectorAll('.copy-btn')) {
      btn.addEventListener('click', async () => {
        const text = btn.getAttribute('data-copy') || '';
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        btn.textContent = t('btnCopied');
        setTimeout(() => {
          btn.textContent = t('btnCopy');
        }, 1600);
      });
    }
  }

  initTheme();
  renderLanguageSelect();
  renderTranslations();
  renderPreview();
  bindEvents();
})();
