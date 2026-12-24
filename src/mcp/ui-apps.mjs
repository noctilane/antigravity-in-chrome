import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { distillDemoRecipe } from './audit-viewer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APPS_DIR = path.join(__dirname, 'apps');

export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const MAX_STRUCTURED_CONTENT_BYTES = 256 * 1024;

export const UI_RESOURCE_URIS = {
  chromePanel: 'ui://antigravity-in-chrome/chrome-panel.html',
  networkInspector: 'ui://antigravity-in-chrome/network-inspector.html',
  auditReplay: 'ui://antigravity-in-chrome/audit-replay.html',
};

const UI_RESOURCES = [
  {
    uri: UI_RESOURCE_URIS.chromePanel,
    file: 'chrome-panel.html',
    name: 'Antigravity in Chrome Dashboard',
    description: 'Interactive live Chrome tab group dashboard, browser switcher, and quick screenshot preview.',
    requiresAgyEntrypoints: true,
  },
  {
    uri: UI_RESOURCE_URIS.networkInspector,
    file: 'network-inspector.html',
    name: 'Chrome Network Inspector',
    description: 'Inline interactive network request table with 4xx/5xx/slow filters and redacted detail drawer.',
    requiresAgyEntrypoints: false,
  },
  {
    uri: UI_RESOURCE_URIS.auditReplay,
    file: 'audit-replay.html',
    name: 'Audit & Demo Replay Viewer',
    description: 'Inline timeline scrubber, distilled demo recipe viewer, and lazy keyframe loader.',
    requiresAgyEntrypoints: false,
  },
];

const TOOL_UI_BINDINGS = {
  read_network_requests: UI_RESOURCE_URIS.networkInspector,
  audit_replay: UI_RESOURCE_URIS.auditReplay,
  demo_recorder: UI_RESOURCE_URIS.auditReplay,
};

const htmlCache = new Map();

function loadAppHtml(fileName) {
  if (htmlCache.has(fileName)) return htmlCache.get(fileName);
  const html = fs.readFileSync(path.join(APPS_DIR, fileName), 'utf8');
  htmlCache.set(fileName, html);
  return html;
}

export function detectUiCapabilities(clientCapabilities = {}) {
  const extensions = clientCapabilities?.extensions;
  const uiExt = extensions && typeof extensions === 'object' ? extensions['io.modelcontextprotocol/ui'] : null;
  const supportsMcpApps = Boolean(
    uiExt &&
      typeof uiExt === 'object' &&
      (!Array.isArray(uiExt.mimeTypes) || uiExt.mimeTypes.includes(MCP_APP_MIME)),
  );

  const agyExt =
    extensions && typeof extensions === 'object' ? extensions['com.google.antigravity/ui'] : null;
  const rawEntrypoints = Array.isArray(agyExt?.entrypoints) ? agyExt.entrypoints : [];
  const agyEntrypoints = new Set(
    rawEntrypoints.filter((e) => e === 'aux_pane' || e === 'global' || e === 'file'),
  );

  return {
    supportsMcpApps,
    agyEntrypoints,
    supportsDashboardSurface:
      supportsMcpApps && (agyEntrypoints.has('aux_pane') || agyEntrypoints.has('global')),
  };
}

export function getUiOnlyToolDefinitions(uiCaps) {
  if (!uiCaps?.supportsMcpApps) return [];

  const tools = [
    {
      name: '_ui_load_replay_frame',
      description:
        'App-only helper for audit-replay.html to lazy-load a single recorded keyframe without adding large images to model trajectory.',
      inputSchema: {
        type: 'object',
        required: ['source', 'frameIndex'],
        properties: {
          source: { type: 'string', enum: ['audit', 'demo'] },
          frameIndex: { type: 'integer', minimum: 0 },
          recordingId: { type: 'string' },
        },
      },
      annotations: {
        title: 'Load Replay Keyframe',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ];

  if (uiCaps.supportsDashboardSurface) {
    const entrypoints = ['aux_pane', 'global'].filter((e) => uiCaps.agyEntrypoints.has(e));
    tools.unshift({
      name: 'chrome_dashboard',
      description:
        'Open or refresh the interactive Antigravity in Chrome dashboard showing connected browsers and managed Antigravity tabs.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      annotations: {
        title: 'Chrome Tab Dashboard',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: UI_RESOURCE_URIS.chromePanel,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints,
        },
      },
    });
  }

  return tools;
}

export function augmentToolsForUi(baseTools, uiCaps) {
  if (!uiCaps?.supportsMcpApps) {
    return baseTools;
  }

  const augmented = baseTools.map((tool) => {
    const resourceUri = TOOL_UI_BINDINGS[tool.name];
    if (!resourceUri) return tool;
    return {
      ...tool,
      _meta: {
        ...(tool._meta || {}),
        ui: {
          resourceUri,
          visibility: ['model', 'app'],
        },
      },
    };
  });

  return [...augmented, ...getUiOnlyToolDefinitions(uiCaps)];
}

export function listUiResources(uiCaps) {
  if (!uiCaps?.supportsMcpApps) return [];
  return UI_RESOURCES.filter((r) => !r.requiresAgyEntrypoints || uiCaps.supportsDashboardSurface).map((r) => ({
    uri: r.uri,
    name: r.name,
    description: r.description,
    mimeType: MCP_APP_MIME,
  }));
}

export function readUiResource(uri, uiCaps) {
  if (!uiCaps?.supportsMcpApps) return null;
  const entry = UI_RESOURCES.find((r) => r.uri === uri);
  if (!entry) return null;
  if (entry.requiresAgyEntrypoints && !uiCaps.supportsDashboardSurface) return null;

  const html = loadAppHtml(entry.file);
  return {
    contents: [
      {
        uri: entry.uri,
        mimeType: MCP_APP_MIME,
        text: html,
        _meta: {
          ui: {
            csp: {
              connectDomains: [],
              resourceDomains: [],
            },
          },
        },
      },
    ],
  };
}

export function capStructuredContent(obj, maxBytes = MAX_STRUCTURED_CONTENT_BYTES) {
  if (!obj) return undefined;
  const byteSize = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (byteSize(obj) <= maxBytes) {
    return obj;
  }

  // Iteratively shrink array fields so structuredContent is guaranteed strictly <= maxBytes
  const trimmed = { ...obj, truncatedForUi: true };
  const arrayKeys = ['requests', 'events', 'recipe', 'tabs', 'browsers'];
  for (let limit = 100; limit >= 0 && byteSize(trimmed) > maxBytes; limit = limit > 10 ? Math.floor(limit / 2) : limit - 2) {
    const cap = Math.max(0, limit);
    for (const key of arrayKeys) {
      if (Array.isArray(trimmed[key]) && trimmed[key].length > cap) {
        trimmed[key] = trimmed[key].slice(0, cap);
      }
    }
    if (cap === 0) break;
  }

  if (byteSize(trimmed) <= maxBytes) {
    return trimmed;
  }

  return {
    view: trimmed.view || 'unknown',
    truncatedForUi: true,
    ...(typeof trimmed.title === 'string' ? { title: trimmed.title.slice(0, 200) } : {}),
    ...(typeof trimmed.summary === 'string' ? { summary: trimmed.summary.slice(0, 200) } : {}),
  };
}

export function buildUiStructuredContent(toolName, args = {}, rawResult) {
  if (!rawResult || typeof rawResult !== 'object') return undefined;

  if (toolName === 'read_network_requests') {
    const list = Array.isArray(rawResult.requests)
      ? rawResult.requests
      : Array.isArray(rawResult.cdp?.requests)
        ? rawResult.cdp.requests
        : [];
    const compact = list.slice(0, 200).map((r) => ({
      requestId: r.requestId ?? null,
      method: r.method || 'GET',
      url: String(r.url || '').slice(0, 512),
      status: r.status ?? null,
      error: r.error ? String(r.error).slice(0, 160) : null,
      durationMs: typeof r.durationMs === 'number' ? r.durationMs : null,
      type: r.type || null,
      timestamp: r.timestamp ?? null,
    }));
    return capStructuredContent({
      view: 'network-inspector',
      tabId: typeof args.tabId === 'number' ? args.tabId : null,
      count: rawResult.count ?? list.length,
      captureChannel: rawResult.captureChannel ?? 'cdp',
      requests: compact,
    });
  }

  if (toolName === 'audit_replay') {
    const actions = Array.isArray(rawResult.actions) ? rawResult.actions : [];
    const segments = Array.isArray(rawResult.segments) ? rawResult.segments : [];
    const frameCount =
      typeof rawResult.frameCount === 'number'
        ? rawResult.frameCount
        : Array.isArray(rawResult.frames)
          ? rawResult.frames.length
          : segments.filter((s) => s && (s.frameDataUrl || s.dataUrl || s.screenshot)).length;
    const events = actions.slice(0, 200).map((a, idx) => {
      const label = a.tool || a.method || a.action || 'step';
      const detail = a.url || a.summary || '';
      return `#${idx + 1} ${label}${detail ? ` — ${String(detail).slice(0, 140)}` : ''}`;
    });
    return capStructuredContent({
      view: 'audit-replay',
      source: 'audit',
      title: rawResult.sessionId ? `Audit Session ${rawResult.sessionId}` : 'Audit Replay',
      summary: `${rawResult.actionCount ?? actions.length} actions · ${frameCount} frames`,
      frameCount,
      recipe: [],
      events,
    });
  }

  if (toolName === 'demo_recorder') {
    const trace = rawResult.trace;
    if (!trace) return undefined;
    const recipe = distillDemoRecipe(trace);
    const frameCount = Array.isArray(trace.frames)
      ? trace.frames.length
      : Number(trace.frameCount) || 0;
    const behavior = Array.isArray(trace.behavior) ? trace.behavior : [];
    // The recorder stores what was acted on in `anchor`; DOM-mutation noise is left out.
    const events = behavior
      .filter((b) => b && !String(b.type || '').startsWith('mutation'))
      .slice(0, 200)
      .map((b, idx) => {
        const kind = b.type || b.event || 'event';
        const anchor = b.anchor || null;
        const target = anchor
          ? [anchor.role || anchor.tag, anchor.name ? `"${anchor.name}"` : '', anchor.cssSelector ? `(${anchor.cssSelector})` : '']
              .filter(Boolean)
              .join(' ')
          : b.url || '';
        return `#${idx + 1} ${kind}${target ? ` — ${String(target).slice(0, 140)}` : ''}`;
      });
    return capStructuredContent({
      view: 'audit-replay',
      source: 'demo',
      recordingId: trace.id || args.recordingId || null,
      title: trace.title || 'Recorded Demonstration',
      summary: `${recipe.length} steps · ${frameCount} frames`,
      frameCount,
      recipe: recipe.slice(0, 100),
      events,
    });
  }

  return undefined;
}

export async function executeUiOnlyTool(name, args = {}, { bridgeClient, signal } = {}) {
  if (name === 'chrome_dashboard') {
    let browsers = [];
    try {
      if (typeof bridgeClient?.listBrowsers === 'function') {
        const list = await bridgeClient.listBrowsers({ timeoutMs: 2500 });
        if (Array.isArray(list)) browsers = list;
      }
    } catch {
      browsers = [];
    }

    let tabs = [];
    let groupId = null;
    let connected = browsers.length > 0;
    try {
      const ctx = await bridgeClient.callExtension(
        'tabs_context',
        { createIfEmpty: false },
        { timeoutMs: 3000, waitForExtensionMs: 300, autoLaunch: false, signal },
      );
      connected = true;
      tabs = Array.isArray(ctx?.tabs) ? ctx.tabs : [];
      groupId = ctx?.groupId ?? null;
    } catch (err) {
      if (signal?.aborted) throw err;
    }

    const structuredContent = capStructuredContent({
      view: 'chrome-panel',
      connected,
      groupId,
      browsers,
      tabs: tabs.slice(0, 100).map((t) => ({
        tabId: t.tabId,
        title: String(t.title || '').slice(0, 200),
        url: String(t.url || '').slice(0, 500),
        active: Boolean(t.active),
      })),
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            connected,
            browserCount: browsers.length,
            tabCount: tabs.length,
            tabs: structuredContent.tabs,
          }),
        },
      ],
      structuredContent,
      isError: false,
    };
  }

  if (name === '_ui_load_replay_frame') {
    const source = args.source;
    const frameIndex = Number(args.frameIndex);
    if (!Number.isInteger(frameIndex) || frameIndex < 0) {
      throw new Error('_ui_load_replay_frame requires a non-negative integer frameIndex');
    }

    if (source === 'demo') {
      const res = await bridgeClient.callExtension(
        'demo_recorder',
        {
          action: 'get',
          ...(args.recordingId ? { recordingId: args.recordingId } : {}),
          includeFrames: true,
        },
        { timeoutMs: 10_000, waitForExtensionMs: 500, autoLaunch: false, signal },
      );
      const frames = Array.isArray(res?.trace?.frames) ? res.trace.frames : [];
      const frame = frames[frameIndex];
      // Demo frames are stored as { ts, tabId, mimeType, base64Data }.
      const frameDataUrl =
        frame?.dataUrl ||
        (typeof frame?.base64Data === 'string' && frame.base64Data
          ? `data:${/^image\/[a-z0-9.+-]+$/i.test(frame.mimeType || '') ? frame.mimeType : 'image/jpeg'};base64,${frame.base64Data}`
          : null);
      const structuredContent = frame
        ? {
            source: 'demo',
            frameIndex,
            totalFrames: frames.length,
            dataUrl: frameDataUrl,
            timestamp: frame.ts ?? frame.timestamp ?? null,
            caption: frame.reason || frame.label || `Demo frame ${frameIndex + 1} / ${frames.length}`,
          }
        : {
            source: 'demo',
            frameIndex,
            totalFrames: frames.length,
            error: `Frame index ${frameIndex} out of bounds (${frames.length} frames available).`,
          };
      return {
        content: [{ type: 'text', text: JSON.stringify({ frameIndex, totalFrames: frames.length }) }],
        structuredContent,
        isError: false,
      };
    }

    if (source === 'audit') {
      const res = await bridgeClient.callExtension(
        'audit_replay',
        { action: 'export' },
        { timeoutMs: 10_000, waitForExtensionMs: 500, autoLaunch: false, signal },
      );
      const frames = Array.isArray(res?.frames)
        ? res.frames
        : Array.isArray(res?.segments)
          ? res.segments.filter((s) => s && (s.frameDataUrl || s.dataUrl || s.screenshot))
          : [];
      const frame = frames[frameIndex];
      const dataUrl = frame?.frameDataUrl || frame?.dataUrl || frame?.screenshot || null;
      const structuredContent = frame && dataUrl
        ? {
            source: 'audit',
            frameIndex,
            totalFrames: frames.length,
            dataUrl,
            timestamp: frame.ts ?? frame.timestamp ?? null,
            caption: frame.title || frame.url || frame.label || frame.action || `Audit frame ${frameIndex + 1} / ${frames.length}`,
          }
        : {
            source: 'audit',
            frameIndex,
            totalFrames: frames.length,
            error: `Frame index ${frameIndex} out of bounds (${frames.length} frames available).`,
          };
      return {
        content: [{ type: 'text', text: JSON.stringify({ frameIndex, totalFrames: frames.length }) }],
        structuredContent,
        isError: false,
      };
    }

    throw new Error(`Unsupported replay source: ${source}`);
  }

  return null;
}
