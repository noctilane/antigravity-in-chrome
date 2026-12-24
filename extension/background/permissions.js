const READ_ONLY_METHODS = new Set([
  'tabs_context',
  'read_page',
  'find',
  'get_page_text',
  'read_console_messages',
  'read_network_requests',
  'shortcuts_list',
  'debug',
  'debug_timings',
  'get_config',
  'wait_for',
]);

const CONFIG_METHODS = new Set(['set_config', 'audit_replay', 'demo_recorder', 'request_user_action']);

const READ_ONLY_COMPUTER = new Set(['screenshot', 'zoom', 'wait']);

const BLOCKED_PREFIXES = [
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'devtools:',
  'edge:',
  'brave:',
  'vivaldi:',
  'opera:',
  'view-source:',
  'javascript:',
];

export function isRestrictedTargetUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'about:blank') return false;
  const lower = trimmed.toLowerCase();
  if (BLOCKED_PREFIXES.some((p) => lower.startsWith(p)) || lower.startsWith('about:')) {
    return true;
  }
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    if (host === 'chromewebstore.google.com') return true;
    if (host === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return true;
  } catch {
    // non-URL command like "back"/"reload"
  }
  return false;
}

export function isReadOnlyAction(method, params = {}) {
  if (READ_ONLY_METHODS.has(method)) return true;
  if (method === 'read_network_detail') return params?.includeBody === false;
  if (method === 'computer') return READ_ONLY_COMPUTER.has(params?.action);
  if (method === 'gif_creator') return params?.action !== 'export';
  if (method === 'audit_replay') return params?.action !== 'export';
  if (method === 'demo_recorder') return ['status', 'list', 'get'].includes(params?.action);
  if (method === 'downloads') return ['list', 'get', 'wait'].includes(params?.action);
  return false;
}

export function isAutoApprovalRequired(method, params = {}) {
  if (method === 'javascript_tool') return true;
  if (method === 'upload_image') return true;
  if (method === 'handle_dialog' && params?.action === 'accept') return true;
  return false;
}

const IPV6_HOST_RE = /^\[[0-9a-f:.]+\]$/;
// Hosts that real URLs carry and browsers resolve: letters, digits, hyphen and underscore labels.
const HOSTNAME_RE = /^[a-z0-9_](?:[a-z0-9._-]*[a-z0-9_])?$/;

/**
 * Normalises a domain typed by the user (or stored earlier) for the allow/block lists.
 * Accepts bare hosts, `*.` prefixes, full URLs, ports, IPv6 literals and international names
 * (converted to punycode exactly as the browser does). Returns '' for anything else.
 */
export function normalizeDomain(input) {
  if (typeof input !== 'string') return '';
  let raw = input.trim().toLowerCase();
  if (!raw || /\s/.test(raw)) return '';
  if (!raw.includes('://')) {
    // A bare host is parsed the way the browser parses it, so "bücher.de" and "한국.kr" become
    // the same punycode host a visited URL reports. Credentials are never part of a domain.
    if (raw.includes('@')) return '';
    raw = `http://${raw.replace(/^\*\./, '')}`;
  }
  let host;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
  host = host.replace(/\.+$/, '');
  if (!host || host.length > 253) return '';
  if (IPV6_HOST_RE.test(host)) return host;
  if (!HOSTNAME_RE.test(host) || host.includes('..')) return '';
  return host;
}

/**
 * Host of a URL the browser actually loaded. Deliberately NOT validated against the stricter
 * rules for typed input: a host this function rejected would compare as "no domain" and slip
 * past the block list.
 */
function extractDomain(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, '');
    return host.length <= 253 ? host : '';
  } catch {
    return '';
  }
}

function matchesBlockedDomain(host, blockedSet) {
  if (!host || !blockedSet || blockedSet.size === 0) return false;
  if (blockedSet.has(host)) return true;
  for (const blocked of blockedSet) {
    if (blocked && host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

export class PermissionController {
  constructor({ storage, onStateChange } = {}) {
    this.storage = storage;
    this.onStateChange = onStateChange;
    this.mode = 'auto'; // 'ask' | 'auto' | 'skip_all'
    this.allowedDomains = new Set();
    this.blockedDomains = new Set();
    this.pendingApprovals = new Map();
    this._nextApprovalId = 1;
  }

  async load() {
    if (!this.storage?.get) return;
    const data = await this.storage.get(['permissionMode', 'allowedDomains', 'blockedDomains']);
    if (data?.permissionMode && ['ask', 'auto', 'skip_all'].includes(data.permissionMode)) {
      this.mode = data.permissionMode;
    }
    if (Array.isArray(data?.allowedDomains)) {
      this.allowedDomains = new Set(data.allowedDomains.map(normalizeDomain).filter(Boolean));
    }
    if (Array.isArray(data?.blockedDomains)) {
      this.blockedDomains = new Set(data.blockedDomains.map(normalizeDomain).filter(Boolean));
    }
  }

  async _persistDomains() {
    await this.storage?.set?.({
      allowedDomains: [...this.allowedDomains],
      blockedDomains: [...this.blockedDomains],
    });
    this.onStateChange?.();
  }

  async setMode(mode) {
    if (!['ask', 'auto', 'skip_all'].includes(mode)) {
      throw new Error(`Invalid permission mode: ${mode}`);
    }
    this.mode = mode;
    await this.storage?.set?.({ permissionMode: mode });
    this.onStateChange?.();
  }

  async allowDomain(domain) {
    const clean = normalizeDomain(domain);
    if (!clean) return false;
    this.allowedDomains.add(clean);
    this.blockedDomains.delete(clean);
    await this._persistDomains();
    return true;
  }

  async revokeAllowedDomain(domain) {
    const clean = normalizeDomain(domain);
    if (!clean || !this.allowedDomains.delete(clean)) return false;
    await this._persistDomains();
    return true;
  }

  async blockDomain(domain) {
    const clean = normalizeDomain(domain);
    if (!clean) {
      throw new Error(`Invalid domain: "${domain}"`);
    }
    this.blockedDomains.add(clean);
    for (const allowed of [...this.allowedDomains]) {
      if (allowed === clean || allowed.endsWith(`.${clean}`)) {
        this.allowedDomains.delete(allowed);
      }
    }
    await this._persistDomains();
    return clean;
  }

  async unblockDomain(domain) {
    const clean = normalizeDomain(domain);
    if (!clean || !this.blockedDomains.delete(clean)) return false;
    await this._persistDomains();
    return true;
  }

  isUrlBlocked(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (isRestrictedTargetUrl(rawUrl)) return true;
    const domain = extractDomain(rawUrl);
    return matchesBlockedDomain(domain, this.blockedDomains);
  }

  async check({ method, params = {}, tabUrl = '', signal, preApproved = false } = {}) {
    if (signal?.aborted) {
      throw new Error(`Cancelled "${method}"`);
    }
    const candidateUrl =
      method === 'navigate' && !['back', 'forward', 'reload'].includes(params.url)
        ? params.url
        : method === 'tabs_create' && params.url
          ? params.url
          : tabUrl;

    if (isRestrictedTargetUrl(candidateUrl) || isRestrictedTargetUrl(tabUrl)) {
      throw new Error(`Blocked action "${method}" on restricted browser page (${candidateUrl || tabUrl})`);
    }

    const domain = extractDomain(candidateUrl) || extractDomain(tabUrl);
    if (matchesBlockedDomain(domain, this.blockedDomains)) {
      throw new Error(`Domain "${domain}" is blocked in Antigravity in Chrome settings`);
    }

    if (
      this.mode === 'skip_all' ||
      isReadOnlyAction(method, params) ||
      CONFIG_METHODS.has(method)
    ) {
      return true;
    }

    if (this.mode === 'auto' && !isAutoApprovalRequired(method, params)) {
      return true;
    }

    // The caller already holds the user's approval for this exact action (restricted-page and
    // blocked-domain checks above still apply).
    if (preApproved) {
      return true;
    }

    if (domain && this.allowedDomains.has(domain)) {
      return true;
    }

    // Queue interactive user approval for Side Panel ('ask' mode, or high-impact actions in 'auto' mode)
    const id = `apr_${this._nextApprovalId++}`;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
      };
      const onAbort = () => {
        if (!this.pendingApprovals.has(id)) return;
        this.pendingApprovals.delete(id);
        this.onStateChange?.();
        reject(new Error(`Cancelled "${method}"`));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pendingApprovals.set(id, {
        id,
        method,
        summary: this._summarize(method, params),
        ...this._summaryMessage(method, params),
        tabId: params.tabId ?? null,
        domain: domain || 'current-tab',
        createdAt: Date.now(),
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      this.onStateChange?.();
    });
  }

  async resolveApproval(id, decision) {
    const item = this.pendingApprovals.get(id);
    if (!item) return false;
    this.pendingApprovals.delete(id);

    if (decision === 'allow_domain') {
      if (item.domain && item.domain !== 'current-tab') {
        await this.allowDomain(item.domain);
      }
      item.resolve(true);
    } else if (decision === 'approve') {
      item.resolve(true);
    } else {
      item.reject(new Error(`User denied "${item.method}" in Antigravity Side Panel`));
    }
    this.onStateChange?.();
    return true;
  }

  rejectAll(reason = 'Stopped by user') {
    for (const [id, item] of this.pendingApprovals.entries()) {
      item.reject(new Error(reason));
      this.pendingApprovals.delete(id);
    }
    this.onStateChange?.();
  }

  listPending() {
    return [...this.pendingApprovals.values()].map(({ id, method, summary, summaryKey, summaryArgs, tabId, domain, createdAt }) => ({
      id,
      method,
      summary,
      summaryKey,
      summaryArgs,
      tabId,
      domain,
      createdAt,
    }));
  }

  _uploadSummaryTarget(params) {
    if (Array.isArray(params.fileNames) && params.fileNames.length > 1) return `${params.fileNames.length} files`;
    if (Array.isArray(params.files) && params.files.length > 1) return `${params.files.length} files`;
    if (Array.isArray(params.uploadIds) && params.uploadIds.length > 1) return `${params.uploadIds.length} files`;
    if (Array.isArray(params.fileNames) && params.fileNames[0]) return String(params.fileNames[0]);
    if (Array.isArray(params.files) && typeof params.files[0] === 'string') {
      return params.files[0].split(/[\\/]/).pop() || 'file';
    }
    return String(params.fileName || 'file');
  }

  // i18n: the side panel renders summaryKey via chrome.i18n, falling back to `summary`.
  _summaryMessage(method, params) {
    if (method === 'navigate') return { summaryKey: 'summaryNavigate', summaryArgs: [String(params.url ?? '')] };
    if (method === 'form_input') return { summaryKey: 'summaryFill', summaryArgs: [String(params.ref ?? '')] };
    if (method === 'javascript_tool') return { summaryKey: 'summaryJavascript', summaryArgs: [] };
    if (method === 'handle_dialog') {
      return { summaryKey: params.action === 'accept' ? 'summaryAcceptDialog' : 'summaryDismissDialog', summaryArgs: [] };
    }
    if (method === 'upload_image') return { summaryKey: 'summaryUpload', summaryArgs: [this._uploadSummaryTarget(params)] };
    if (method === 'computer') {
      return params.ref
        ? { summaryKey: 'summaryComputer', summaryArgs: [String(params.action ?? ''), String(params.ref)] }
        : { summaryKey: 'summaryComputerAction', summaryArgs: [String(params.action ?? '')] };
    }
    if (method === 'tabs_create') return { summaryKey: 'summaryTabsCreate', summaryArgs: [] };
    if (method === 'tabs_close') return { summaryKey: 'summaryTabsClose', summaryArgs: [] };
    if (method === 'downloads') return { summaryKey: 'summaryDownloads', summaryArgs: [String(params.action ?? '')] };
    if (method === 'emulate') return { summaryKey: 'summaryEmulate', summaryArgs: [] };
    if (method === 'save_as_pdf') return { summaryKey: 'summarySavePdf', summaryArgs: [] };
    if (method === 'read_network_detail') return { summaryKey: 'summaryNetworkBody', summaryArgs: [] };
    if (method === 'set_tab_focus') return { summaryKey: 'summaryFocusTab', summaryArgs: [String(params.tabId ?? '')] };
    if (method === 'shortcuts_execute') return { summaryKey: 'summaryShortcut', summaryArgs: [String(params.name ?? '')] };
    if (method === 'resize_window') return { summaryKey: 'summaryResizeWindow', summaryArgs: [] };
    return {};
  }

  _summarize(method, params) {
    if (method === 'navigate') return `Navigate to ${params.url}`;
    if (method === 'computer') return `${params.action}${params.ref ? ` on ${params.ref}` : ''}`;
    if (method === 'form_input') return `Fill ${params.ref}`;
    if (method === 'javascript_tool') return 'Execute JavaScript in page';
    if (method === 'handle_dialog') return `${params.action === 'accept' ? 'Accept' : 'Dismiss'} page dialog`;
    if (method === 'upload_image') return `Upload ${this._uploadSummaryTarget(params)}`;
    if (method === 'tabs_create') return 'Open a new tab';
    if (method === 'tabs_close') return 'Close or detach tab';
    if (method === 'downloads') return `Download action: ${params.action || ''}`.trim();
    if (method === 'emulate') return 'Change browser emulation';
    if (method === 'save_as_pdf') return 'Save page as PDF';
    if (method === 'read_network_detail') return 'Read network response body';
    if (method === 'set_tab_focus') return `Focus tab ${params.tabId}`;
    if (method === 'shortcuts_execute') return `Execute shortcut ${params.name || ''}`.trim();
    if (method === 'resize_window') return 'Resize browser window';
    return method;
  }
}
