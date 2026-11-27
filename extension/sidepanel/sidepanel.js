const MODE_DESCRIPTIONS = {
  ask: 'Read-only inspection runs automatically; clicks, navigation, form edits, and JS require approval here.',
  auto: 'Approves actions inside tabs attached to the Antigravity tab group while blocking internal Chrome URLs.',
  skip_all: 'Runs all tool calls on managed tabs without confirmation prompts.',
};

const els = {
  connBadge: document.getElementById('conn-badge'),
  stopBtn: document.getElementById('stop-btn'),
  attachTabBtn: document.getElementById('attach-tab-btn'),
  tabsList: document.getElementById('tabs-list'),
  approvalsSection: document.getElementById('approvals-section'),
  approvalsList: document.getElementById('approvals-list'),
  modeBtns: [...document.querySelectorAll('.seg-btn')],
  modeDesc: document.getElementById('mode-desc'),
  shortcutForm: document.getElementById('shortcut-form'),
  shortcutName: document.getElementById('shortcut-name'),
  shortcutPrompt: document.getElementById('shortcut-prompt'),
  shortcutsList: document.getElementById('shortcuts-list'),
  wsPort: document.getElementById('ws-port'),
  savePortBtn: document.getElementById('save-port-btn'),
  reconnectBtn: document.getElementById('reconnect-btn'),
  activityList: document.getElementById('activity-list'),
  pairingKey: document.getElementById('pairing-key'),
  savePairingBtn: document.getElementById('save-pairing-btn'),
  pairingStatus: document.getElementById('pairing-status'),
};

let currentShortcuts = [];
let stoppedByUser = false;

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: false }));
  });
}

function render(state, context) {
  if (!state) return;

  const connected = state.connectionStatus.startsWith('connected');
  els.connBadge.textContent =
    state.connectionStatus === 'connected-native'
      ? 'Connected · Native'
      : state.connectionStatus === 'connected-ws'
        ? 'Connected · WS'
        : state.connectionStatus === 'authenticating-ws'
          ? 'Pairing…'
          : 'Disconnected';
  els.connBadge.className = `badge ${connected ? 'badge-ok' : 'badge-off'}`;

  els.wsPort.value = state.wsPort || 47321;
  els.stopBtn.textContent = state.stoppedByUser ? 'Resume' : 'Stop';
  els.stopBtn.className = `btn ${state.stoppedByUser ? 'btn-primary' : 'btn-danger'}`;
  els.stopBtn.title = state.stoppedByUser
    ? 'Agent commands are blocked. Click to let the agent continue.'
    : 'Abort active agent actions and block further commands';
  stoppedByUser = Boolean(state.stoppedByUser);
  els.pairingStatus.textContent = state.pairingConfigured
    ? 'WebSocket fallback paired. Only a local bridge holding this key can send commands.'
    : 'WebSocket fallback disabled until paired (Native Messaging works without pairing).';

  for (const btn of els.modeBtns) {
    btn.classList.toggle('active', btn.dataset.mode === state.permissionMode);
  }
  els.modeDesc.textContent = MODE_DESCRIPTIONS[state.permissionMode] || '';

  // Approvals
  const pending = state.pendingApprovals || [];
  els.approvalsSection.classList.toggle('hidden', pending.length === 0);
  els.approvalsList.innerHTML = '';
  for (const item of pending) {
    const card = document.createElement('div');
    card.className = 'approval-card';
    const title = document.createElement('div');
    title.innerHTML = `<strong>${escapeHtml(item.summary)}</strong> <span class="hint">(${escapeHtml(item.domain)})</span>`;
    const actions = document.createElement('div');
    actions.className = 'approval-actions';

    for (const [label, decision, cls] of [
      ['Approve', 'approve', 'btn-primary'],
      ['Always Allow Site', 'allow_domain', 'btn'],
      ['Deny', 'deny', 'btn-danger'],
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn ${cls}`;
      b.textContent = label;
      b.onclick = async () => {
        await sendBg({ type: 'agy:resolve-approval', id: item.id, decision });
        await refresh();
      };
      actions.appendChild(b);
    }
    card.append(title, actions);
    els.approvalsList.appendChild(card);
  }

  // Managed Tabs
  if (context?.tabs) {
    els.tabsList.innerHTML = '';
    if (context.tabs.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'hint';
      empty.textContent = 'No tabs attached yet.';
      els.tabsList.appendChild(empty);
    } else {
      for (const tab of context.tabs) {
        const li = document.createElement('li');
        li.className = 'item-row';
        const label = document.createElement('span');
        label.className = 'item-title';
        label.textContent = `[#${tab.tabId}] ${tab.title || tab.url || 'New Tab'}`;
        const detach = document.createElement('button');
        detach.type = 'button';
        detach.className = 'btn';
        detach.textContent = 'Detach';
        detach.onclick = async () => {
          await sendBg({ type: 'agy:detach-tab', tabId: tab.tabId });
          await refresh();
        };
        li.append(label, detach);
        els.tabsList.appendChild(li);
      }
    }
  }

  // Shortcuts
  currentShortcuts = state.shortcuts || [];
  els.shortcutsList.innerHTML = '';
  for (const sc of currentShortcuts) {
    const li = document.createElement('li');
    li.className = 'item-row';
    const label = document.createElement('span');
    label.className = 'item-title';
    label.textContent = `${sc.name}: ${sc.prompt}`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-danger';
    del.textContent = '×';
    del.onclick = async () => {
      const next = currentShortcuts.filter((x) => x.name !== sc.name);
      await sendBg({ type: 'agy:save-shortcuts', shortcuts: next });
      await refresh();
    };
    li.append(label, del);
    els.shortcutsList.appendChild(li);
  }

  // Activity Log
  els.activityList.innerHTML = '';
  for (const log of state.activityLog || []) {
    const li = document.createElement('li');
    li.className = 'item-row';
    const statusMark = log.status === 'ok' ? '✓' : '✕';
    li.textContent = `${statusMark} ${log.method}${log.tabId ? ` #${log.tabId}` : ''} (${log.durationMs}ms)`;
    els.activityList.appendChild(li);
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function refresh() {
  const res = await sendBg({ type: 'agy:get-state' });
  if (res?.ok) render(res.state, res.context);
}

els.attachTabBtn.addEventListener('click', async () => {
  await sendBg({ type: 'agy:attach-active-tab' });
  await refresh();
});

els.stopBtn.addEventListener('click', async () => {
  await sendBg({ type: stoppedByUser ? 'agy:resume' : 'agy:user-stop' });
  await refresh();
});
  await refresh();
});

for (const btn of els.modeBtns) {
  btn.addEventListener('click', async () => {
    await sendBg({ type: 'agy:set-permission-mode', mode: btn.dataset.mode });
    await refresh();
  });
}

els.shortcutForm.addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const name = els.shortcutName.value.trim();
  const prompt = els.shortcutPrompt.value.trim();
  if (!name || !prompt) return;
  const next = [...currentShortcuts.filter((s) => s.name !== name), { name, prompt }];
  await sendBg({ type: 'agy:save-shortcuts', shortcuts: next });
  els.shortcutForm.reset();
  await refresh();
});

els.savePortBtn.addEventListener('click', async () => {
  await sendBg({ type: 'agy:set-port', wsPort: Number(els.wsPort.value) });
  await refresh();
});

els.savePairingBtn.addEventListener('click', async () => {
  const res = await sendBg({ type: 'agy:set-pairing-key', pairingKey: els.pairingKey.value });
  els.pairingKey.value = '';
  if (!res.ok) els.pairingStatus.textContent = res.error || 'Failed to save pairing key';
  else await refresh();
});

els.reconnectBtn.addEventListener('click', async () => {
  await sendBg({ type: 'agy:reconnect' });
  setTimeout(refresh, 250);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'agy:state-updated') {
    void refresh();
  }
});

void refresh();
