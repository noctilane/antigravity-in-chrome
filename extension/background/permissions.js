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

function extractDomain(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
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
    if (data?.permissionMode) this.mode = data.permissionMode;
    if (Array.isArray(data?.allowedDomains)) this.allowedDomains = new Set(data.allowedDomains);
    if (Array.isArray(data?.blockedDomains)) this.blockedDomains = new Set(data.blockedDomains);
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
    if (!domain) return;
    const clean = domain.toLowerCase();
    this.allowedDomains.add(clean);
    this.blockedDomains.delete(clean);
    await this.storage?.set?.({
      allowedDomains: [...this.allowedDomains],
      blockedDomains: [...this.blockedDomains],
    });
    this.onStateChange?.();
  }

  isUrlBlocked(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (isRestrictedTargetUrl(rawUrl)) return true;
    const domain = extractDomain(rawUrl);
    return Boolean(domain && this.blockedDomains.has(domain));
  }

  async check({ method, params = {}, tabUrl = '' }) {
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
    if (domain && this.blockedDomains.has(domain)) {
      throw new Error(`Domain "${domain}" is blocked in Antigravity in Chrome settings`);
    }

    if (
      this.mode === 'skip_all' ||
      this.mode === 'auto' ||
      isReadOnlyAction(method, params) ||
      CONFIG_METHODS.has(method)
    ) {
      return true;
    }

    if (domain && this.allowedDomains.has(domain)) {
      return true;
    }

    // Mode === 'ask': queue interactive user approval for Side Panel
    const id = `apr_${this._nextApprovalId++}`;
    return new Promise((resolve, reject) => {
      this.pendingApprovals.set(id, {
        id,
        method,
        summary: this._summarize(method, params),
        ...this._summaryMessage(method, params),
        tabId: params.tabId ?? null,
        domain: domain || 'current-tab',
        createdAt: Date.now(),
        resolve,
        reject,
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
    return {};
  }

  _summarize(method, params) {
    if (method === 'navigate') return `Navigate to ${params.url}`;
    if (method === 'computer') return `${params.action}${params.ref ? ` on ${params.ref}` : ''}`;
    if (method === 'form_input') return `Fill ${params.ref}`;
    if (method === 'javascript_tool') return 'Execute JavaScript in page';
    if (method === 'handle_dialog') return `${params.action === 'accept' ? 'Accept' : 'Dismiss'} page dialog`;
    if (method === 'upload_image') return `Upload ${this._uploadSummaryTarget(params)}`;
    if (method === 'set_tab_focus') return `Focus tab ${params.tabId}`;
    if (method === 'shortcuts_execute') return `Execute shortcut ${params.name || ''}`.trim();
    return method;
  }
}
