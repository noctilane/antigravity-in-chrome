/**
 * Synthesizes a compact, step-by-step recipe from a 4-track imitation-learning trace
 * (`behavior`, `narration`, `frames`, `cursor`) so the agent can follow or adapt the workflow.
 */
export function distillDemoRecipe(trace = {}) {
  const behavior = Array.isArray(trace.behavior) ? trace.behavior : [];
  const narration = Array.isArray(trace.narration) ? trace.narration : [];

  const timeline = [
    ...behavior.map((b) => ({ kind: 'behavior', ts: b.ts || 0, item: b })),
    ...narration.map((n) => ({ kind: 'narration', ts: n.ts || 0, item: n })),
  ].sort((a, b) => a.ts - b.ts);

  const steps = [];
  let lastUrl = '';

  const formatTarget = (anchor) => {
    if (!anchor) return 'page';
    const role = anchor.role || anchor.tag || 'element';
    const label = anchor.name ? ` "${anchor.name}"` : '';
    const selector = anchor.shadowPath ? anchor.shadowPath.join(' >>> ') : anchor.cssSelector || '';
    return `${role}${label}${selector ? ` (${selector})` : ''}`;
  };

  for (const entry of timeline) {
    if (entry.kind === 'narration') {
      const txt = String(entry.item.text ?? '').trim();
      if (txt) steps.push(`[Note] ${txt}`);
      continue;
    }

    const b = entry.item;
    if (b.url && b.url !== lastUrl && b.type !== 'navigate') {
      lastUrl = b.url;
      steps.push(`On ${b.url}:`);
    }

    if (b.type === 'navigate') {
      lastUrl = b.url || lastUrl;
      steps.push(`Navigate tab #${b.tabId ?? '?'} to ${b.url}`);
    } else if (b.type === 'click') {
      const demoNote = b.altDemonstrateOnly ? ' [demonstrated with Alt+Click without firing]' : '';
      const btn = b.button && b.button !== 'left' ? `${b.button}-click` : 'Click';
      steps.push(`${btn} ${formatTarget(b.anchor)}${demoNote}`);
    } else if (b.type === 'input') {
      const val = typeof b.value === 'boolean' ? String(b.value) : JSON.stringify(String(b.value ?? ''));
      steps.push(`Set ${formatTarget(b.anchor)} to ${val}`);
    } else if (b.type === 'key') {
      const combo = b.modifiers ? `${b.modifiers}+${b.key}` : b.key;
      steps.push(`Press key "${combo}"${b.anchor ? ` on ${formatTarget(b.anchor)}` : ''}`);
    } else if (b.type === 'scroll') {
      steps.push(`Scroll to (${b.scrollX ?? 0}, ${b.scrollY ?? 0})`);
    }
  }

  return steps;
}

function escapeJsonForHtmlScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Generates a standalone, zero-dependency HTML5 audit replay viewer for an `audit_mode` session.
 */
export function buildAuditReplayHtml(auditSession = {}) {
  const safeJson = escapeJsonForHtmlScript(auditSession);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Antigravity Session Audit Replay</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #0b0f19; color: #e2e8f0; display: grid; grid-template-rows: auto 1fr auto; height: 100vh; }
    header, footer { background: #111827; border-bottom: 1px solid #1f2937; padding: 10px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    footer { border-bottom: none; border-top: 1px solid #1f2937; }
    .badge { background: #1d4ed8; color: #fff; padding: 3px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .warn { background: #b45309; }
    main { display: grid; grid-template-columns: 320px 1fr; overflow: hidden; }
    aside { border-right: 1px solid #1f2937; overflow-y: auto; padding: 10px; background: #0f172a; }
    .event-item { padding: 8px 10px; border-radius: 6px; margin-bottom: 6px; cursor: pointer; font-size: 13px; border: 1px solid transparent; }
    .event-item:hover { background: #1e293b; }
    .event-item.active { background: #1e3a8a; border-color: #3b82f6; }
    .meta { font-size: 11px; color: #94a3b8; margin-top: 2px; }
    section.stage { overflow: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 8px; padding: 12px; }
    pre { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: pre-wrap; word-break: break-word; color: #cbd5e1; }
    img.frame { max-width: 100%; border-radius: 6px; border: 1px solid #334155; }
    button, select { background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
    button:hover { background: #334155; }
    input[type="range"] { flex: 1; }
  </style>
</head>
<body>
  <header>
    <div>
      <strong>Antigravity Audit Replay</strong>
      <span id="session-id" class="badge"></span>
      <span id="trunc-badge" class="badge warn" style="display:none">Truncated</span>
    </div>
    <div id="summary-stats" class="meta"></div>
  </header>
  <main>
    <aside id="timeline-list"></aside>
    <section class="stage">
      <div class="card">
        <div id="step-heading"><strong>Select or play an event</strong></div>
        <div id="step-sub" class="meta"></div>
      </div>
      <div id="frame-card" class="card" style="display:none">
        <img id="frame-img" class="frame" alt="Captured keyframe" />
      </div>
      <div class="card">
        <div class="meta" style="margin-bottom:6px">Event & Sanitized DOM Snapshot</div>
        <pre id="dom-view"></pre>
      </div>
    </section>
  </main>
  <footer>
    <button id="play-btn" type="button">Play</button>
    <select id="speed-sel" aria-label="Playback speed">
      <option value="900">1x</option>
      <option value="450">2x</option>
      <option value="200">4x</option>
    </select>
    <input id="scrubber" type="range" min="0" max="0" value="0" />
    <span id="counter" class="meta">0 / 0</span>
  </footer>
  <script id="audit-data" type="application/json">${safeJson}</script>
  <script>
    const data = JSON.parse(document.getElementById('audit-data').textContent);
    document.getElementById('session-id').textContent = data.sessionId || 'session';
    if (data.truncated) document.getElementById('trunc-badge').style.display = 'inline-block';

    const items = [];
    for (const act of data.actions || []) {
      items.push({ ts: act.ts || 0, kind: 'action', tabId: act.tabId, title: act.method + (act.action ? ':' + act.action : ''), detail: act });
    }
    for (const seg of data.segments || []) {
      if (seg.snapshot) {
        items.push({ ts: seg.snapshot.ts || seg.ts || 0, kind: 'snapshot', tabId: seg.tabId, title: 'DOM Snapshot (' + (seg.url || '') + ')', detail: seg.snapshot, frameDataUrl: seg.frameDataUrl });
      }
      for (const ev of seg.events || []) {
        items.push({ ts: ev.ts || seg.ts || 0, kind: 'dom', tabId: seg.tabId, title: 'DOM ' + ev.type, detail: ev, frameDataUrl: seg.frameDataUrl });
      }
    }
    items.sort((a, b) => a.ts - b.ts);

    document.getElementById('summary-stats').textContent =
      (data.actions?.length || 0) + ' agent actions · ' + (data.segments?.length || 0) + ' tab segments · ' + items.length + ' timeline events';

    const listEl = document.getElementById('timeline-list');
    const scrubber = document.getElementById('scrubber');
    const counter = document.getElementById('counter');
    const domView = document.getElementById('dom-view');
    const heading = document.getElementById('step-heading');
    const sub = document.getElementById('step-sub');
    const frameCard = document.getElementById('frame-card');
    const frameImg = document.getElementById('frame-img');
    const playBtn = document.getElementById('play-btn');
    const speedSel = document.getElementById('speed-sel');

    scrubber.max = String(Math.max(0, items.length - 1));
    let idx = 0;
    let timer = null;

    function formatTree(node, depth) {
      if (!node || depth > 10) return '';
      if (node.t) return '  '.repeat(depth) + JSON.stringify(node.t) + '\\n';
      const attrs = node.attrs ? Object.entries(node.attrs).map(([k, v]) => k + '=' + JSON.stringify(v)).join(' ') : '';
      let out = '  '.repeat(depth) + '<' + node.tag + (attrs ? ' ' + attrs : '') + '>\\n';
      for (const ch of node.children || []) out += formatTree(ch, depth + 1);
      return out;
    }

    function selectIndex(i) {
      if (items.length === 0) {
        domView.textContent = 'No audit events recorded.';
        return;
      }
      idx = Math.max(0, Math.min(items.length - 1, i));
      scrubber.value = String(idx);
      counter.textContent = (idx + 1) + ' / ' + items.length;
      for (const [k, row] of [...listEl.children].entries()) {
        row.classList.toggle('active', k === idx);
      }
      listEl.children[idx]?.scrollIntoView({ block: 'nearest' });
      const cur = items[idx];
      heading.textContent = '[' + cur.kind.toUpperCase() + '] ' + cur.title;
      sub.textContent = (cur.tabId ? 'Tab #' + cur.tabId + ' · ' : '') + new Date(cur.ts).toISOString();
      if (cur.frameDataUrl) {
        frameImg.src = cur.frameDataUrl;
        frameCard.style.display = 'block';
      } else {
        frameCard.style.display = 'none';
      }
      if (cur.kind === 'snapshot' && cur.detail?.tree) {
        domView.textContent = formatTree(cur.detail.tree, 0);
      } else {
        domView.textContent = JSON.stringify(cur.detail, null, 2);
      }
    }

    items.forEach((it, i) => {
      const div = document.createElement('div');
      div.className = 'event-item';
      const label = document.createElement('div');
      label.textContent = it.title;
      const m = document.createElement('div');
      m.className = 'meta';
      m.textContent = (it.tabId ? '#' + it.tabId + ' · ' : '') + it.kind;
      div.append(label, m);
      div.onclick = () => selectIndex(i);
      listEl.appendChild(div);
    });

    scrubber.oninput = () => selectIndex(Number(scrubber.value));

    function stopPlay() {
      if (timer) clearInterval(timer);
      timer = null;
      playBtn.textContent = 'Play';
    }
    function startPlay() {
      stopPlay();
      if (items.length === 0) return;
      if (idx >= items.length - 1) selectIndex(0);
      playBtn.textContent = 'Pause';
      timer = setInterval(() => {
        if (idx + 1 >= items.length) {
          stopPlay();
          return;
        }
        selectIndex(idx + 1);
      }, Number(speedSel.value) || 900);
    }
    playBtn.onclick = () => (timer ? stopPlay() : startPlay());
    speedSel.onchange = () => { if (timer) startPlay(); };
    selectIndex(0);
  </script>
</body>
</html>
`;
}
