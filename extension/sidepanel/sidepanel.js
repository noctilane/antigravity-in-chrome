// chrome.i18n picks the browser UI language from _locales/, falling back to en.
function t(key, substitutions, fallback = '') {
  return globalThis.chrome?.i18n?.getMessage?.(key, substitutions) || fallback || key;
}

function applyI18n(root = document) {
  document.documentElement.lang = globalThis.chrome?.i18n?.getUILanguage?.() || 'en';
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n, undefined, el.textContent);
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder, undefined, el.placeholder);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle, undefined, el.title);
}

const MODE_DESCRIPTION_KEYS = { ask: 'modeAskDesc', auto: 'modeAutoDesc', skip_all: 'modeAutonomousDesc' };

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
      ? t('statusConnectedNative')
      : state.connectionStatus === 'connected-ws'
        ? t('statusConnectedWs')
        : state.connectionStatus === 'authenticating-ws'
          ? t('statusPairing')
          : t('statusDisconnected');
  els.connBadge.className = `badge ${connected ? 'badge-ok' : 'badge-off'}`;

  if (document.activeElement !== els.wsPort) {
    els.wsPort.value = state.wsPort || 47321;
  }
  els.stopBtn.textContent = state.stoppedByUser ? t('btnResume') : t('btnStop');
  els.stopBtn.className = `btn ${state.stoppedByUser ? 'btn-primary' : 'btn-danger'}`;
  els.stopBtn.title = state.stoppedByUser
    ? t('resumeTitle')
    : t('stopTitle');
  stoppedByUser = Boolean(state.stoppedByUser);
  els.pairingStatus.textContent = state.pairingConfigured
    ? t('pairingPaired')
    : t('pairingUnpaired');

  for (const btn of els.modeBtns) {
    btn.classList.toggle('active', btn.dataset.mode === state.permissionMode);
  }
  els.modeDesc.textContent = MODE_DESCRIPTION_KEYS[state.permissionMode] ? t(MODE_DESCRIPTION_KEYS[state.permissionMode]) : '';

  // Approvals
  const pending = state.pendingApprovals || [];
  els.approvalsSection.classList.toggle('hidden', pending.length === 0);
  els.approvalsList.innerHTML = '';
  for (const item of pending) {
    const card = document.createElement('div');
    card.className = 'approval-card';
    const title = document.createElement('div');
    const summary = item.summaryKey ? t(item.summaryKey, item.summaryArgs, item.summary) : item.summary;
    const domain = item.domain === 'current-tab' ? t('currentTab', undefined, item.domain) : item.domain;
    title.innerHTML = `<strong>${escapeHtml(summary)}</strong> <span class="hint">(${escapeHtml(domain)})</span>`;
    const actions = document.createElement('div');
    actions.className = 'approval-actions';

    const buttons = [[t('btnApprove'), 'approve', 'btn-primary']];
    if (item.domain && item.domain !== 'current-tab') {
      buttons.push([t('btnAllowSite'), 'allow_domain', 'btn']);
    }
    buttons.push([t('btnDeny'), 'deny', 'btn-danger']);
    for (const [label, decision, cls] of buttons) {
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
      empty.textContent = t('noTabs');
      els.tabsList.appendChild(empty);
    } else {
      for (const tab of context.tabs) {
        const li = document.createElement('li');
        li.className = 'item-row';
        const label = document.createElement('span');
        label.className = 'item-title';
        label.textContent = `[#${tab.tabId}] ${tab.title || tab.url || t('newTab')}`;
        const detach = document.createElement('button');
        detach.type = 'button';
        detach.className = 'btn';
        detach.textContent = t('btnDetach');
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
  if (!res.ok) els.pairingStatus.textContent = res.error || t('pairingSaveFailed');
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

applyI18n();
void refresh();
