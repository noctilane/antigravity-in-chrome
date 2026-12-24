export const NATIVE_HOST_NAME = 'com.antigravity.chrome';
export const DEFAULT_EXTENSION_ID = 'ckbboikabkmdigmlfbejkkcefbahifjc';
export const MANIFEST_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqgdxYtVn9QskOL+i1pZWcflnezEbFYGHH/7lEn0n88RxLrnmUdyVvWGcZ+fzIb7rX0SHqNLBGAy+e/oQsqOv8q8UWPUQ7nsEZNvdd0vIc6JKP+kfZfJEoojyW/xPZurD4XehgnWrQhJXc/7HhOG0eFjeiK+JAmviAtBmNAn9t/NxnOCuyNaW57FYMcSQKPnvs1X5xObbUZL8nz4ELPP5CXrq/Fvd1R3ubt+mnzDpHA7ERYVsf+shc95XHILsh+VRntF36s7tc9HLYeUQP69jJYjzPrIE3/oRztN4wmGFgLrhq18u6wNTjD8Adx+0/c4wg6dfeVL8C5Zu+eAyezq53QIDAQAB';

export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 47321;

export const TAB_GROUP_TITLE = 'Antigravity';
export const TAB_GROUP_COLOR = 'blue';

export const MCP_SERVER_INFO = {
  name: 'antigravity-in-chrome',
  version: '0.2.0',
};

export const SUPPORTED_MCP_VERSIONS = ['2025-03-26', '2024-11-05'];

export const READ_ONLY_TOOLS = new Set([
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
  'update_plan',
  'switch_browser',
]);

const READ_ONLY_COMPUTER_ACTIONS = new Set(['screenshot', 'zoom', 'wait']);

export function isReadOnlyToolCall(toolName, args = {}) {
  if (READ_ONLY_TOOLS.has(toolName)) return true;
  if (toolName === 'read_network_detail') {
    return args?.includeBody === false;
  }
  if (toolName === 'computer') {
    return READ_ONLY_COMPUTER_ACTIONS.has(args?.action);
  }
  if (toolName === 'gif_creator') {
    return args?.action !== 'export';
  }
  if (toolName === 'audit_replay') {
    return args?.action !== 'export';
  }
  if (toolName === 'demo_recorder') {
    return ['status', 'list', 'get'].includes(args?.action);
  }
  if (toolName === 'downloads') {
    return ['list', 'get', 'wait'].includes(args?.action);
  }
  return false;
}

const BLOCKED_SCHEMES = [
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

const BLOCKED_HOSTS = new Set(['chromewebstore.google.com']);

export function isRestrictedUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed === '' || trimmed === 'about:blank') return false;
  const lower = trimmed.toLowerCase();
  if (BLOCKED_SCHEMES.some((scheme) => lower.startsWith(scheme))) {
    return true;
  }
  if (lower.startsWith('about:')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (BLOCKED_HOSTS.has(host)) return true;
    if (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) {
      return true;
    }
  } catch {
    // Relative or non-URL navigation target (e.g. "back" / "forward") handled by caller
  }
  return false;
}
