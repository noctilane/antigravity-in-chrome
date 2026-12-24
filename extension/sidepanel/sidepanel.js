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
  askAntigravityBtn: document.getElementById('ask-antigravity-btn'),
  handoffStatus: document.getElementById('handoff-status'),
  attachTabBtn: document.getElementById('attach-tab-btn'),
  tabsList: document.getElementById('tabs-list'),
  approvalsSection: document.getElementById('approvals-section'),
  approvalsList: document.getElementById('approvals-list'),
  modeBtns: [...document.querySelectorAll('.seg-btn')],
  modeDesc: document.getElementById('mode-desc'),
  allowedDomainsList: document.getElementById('allowed-domains-list'),
  blockedDomainsList: document.getElementById('blocked-domains-list'),
  blockDomainForm: document.getElementById('block-domain-form'),
  blockDomainInput: document.getElementById('block-domain-input'),
  domainError: document.getElementById('domain-error'),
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
  demoToggleBtn: document.getElementById('demo-toggle-btn'),
  demoMicBtn: document.getElementById('demo-mic-btn'),
  demoNoteForm: document.getElementById('demo-note-form'),
  demoNoteInput: document.getElementById('demo-note-input'),
  demoStatus: document.getElementById('demo-status'),
  sendDemoAgyBtn: document.getElementById('send-demo-agy-btn'),
};

let currentShortcuts = [];
let stoppedByUser = false;
let demoRecordingActive = false;
let speechRec = null;
let micEnabled = false;

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: false }));
  });
}

function renderDomainChips(listEl, domains, { emptyKey, chipClass = '', onRemove }) {
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!domains || domains.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.textContent = t(emptyKey);
    listEl.appendChild(empty);
    return;
  }
  for (const domain of domains) {
    const li = document.createElement('li');
    li.className = `chip ${chipClass}`.trim();
    const label = document.createElement('span');
    label.textContent = domain;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip-remove';
    btn.textContent = '×';
    btn.setAttribute('aria-label', domain);
    btn.onclick = () => onRemove(domain);
    li.append(label, btn);
    listEl.appendChild(li);
  }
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

  renderDomainChips(els.allowedDomainsList, state.allowedDomains || [], {
    emptyKey: 'noAllowedDomains',
    onRemove: async (domain) => {
      await sendBg({ type: 'agy:revoke-allowed-domain', domain });
      await refresh();
    },
  });
  renderDomainChips(els.blockedDomainsList, state.blockedDomains || [], {
    emptyKey: 'noBlockedDomains',
    chipClass: 'chip-blocked',
    onRemove: async (domain) => {
      await sendBg({ type: 'agy:unblock-domain', domain });
      await refresh();
    },
  });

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

  // Demo Recorder
  demoRecordingActive = Boolean(state.demoRecording);
  if (els.demoToggleBtn) {
    els.demoToggleBtn.textContent = demoRecordingActive ? t('btnStopDemo') : t('btnStartDemo');
    els.demoToggleBtn.className = `btn ${demoRecordingActive ? 'btn-danger' : 'btn-primary'}`;
  }
  if (els.demoMicBtn) {
    const SpeechCtor = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    els.demoMicBtn.style.display = SpeechCtor ? '' : 'none';
    els.demoMicBtn.textContent = micEnabled ? t('btnMicOn') : t('btnMicOff');
    els.demoMicBtn.className = `btn ${micEnabled ? 'btn-primary' : 'btn-ghost'}`;
  }
  if (els.demoStatus) {
    if (state.demoRecording) {
      els.demoStatus.textContent = t(
        'demoStatusRecording',
        [
          String(state.demoRecording.id),
          String(state.demoRecording.behaviorCount),
          String(state.demoRecording.narrationCount),
        ],
        `● REC (${state.demoRecording.id}) · ${state.demoRecording.behaviorCount} actions · ${state.demoRecording.narrationCount} notes`,
      );
    } else {
      const savedCount = String(state.savedDemosCount || 0);
      els.demoStatus.textContent = t('demoStatusSaved', [savedCount], `${savedCount} saved`);
    }
  }
  const canHandoff = Boolean(state.reverseHandoffAvailable);
  els.askAntigravityBtn?.classList.toggle('hidden', !canHandoff);
  els.sendDemoAgyBtn?.classList.toggle(
    'hidden',
    !(canHandoff && !demoRecordingActive && (state.savedDemosCount || 0) > 0),
  );
  if (!canHandoff && els.handoffStatus) {
    els.handoffStatus.textContent = '';
    els.handoffStatus.classList.add('hidden');
  }
  if (!demoRecordingActive && speechRec) {
    stopSpeechRecognition();
  }
}

function stopSpeechRecognition() {
  micEnabled = false;
  if (speechRec) {
    try {
      speechRec.onend = null;
      speechRec.stop();
    } catch {
      // ignore
    }
    speechRec = null;
  }
  if (els.demoMicBtn) {
    els.demoMicBtn.textContent = t('btnMicOff');
    els.demoMicBtn.className = 'btn btn-ghost';
  }
}

function toggleSpeechRecognition() {
  const SpeechCtor = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
  if (!SpeechCtor) return;
  if (micEnabled) {
    stopSpeechRecognition();
    return;
  }
  try {
    const rec = new SpeechCtor();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = globalThis.chrome?.i18n?.getUILanguage?.() || navigator.language || 'en-US';
    rec.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          const transcript = String(event.results[i][0]?.transcript || '').trim();
          if (transcript) {
            void sendBg({ type: 'agy:demo-annotate', text: transcript, source: 'speech' }).then(refresh);
          }
        }
      }
    };
    rec.onerror = () => {
      stopSpeechRecognition();
    };
    rec.onend = () => {
      if (micEnabled && demoRecordingActive) {
        try {
          rec.start();
        } catch {
          stopSpeechRecognition();
        }
      }
    };
    rec.start();
    speechRec = rec;
    micEnabled = true;
    if (els.demoMicBtn) {
      els.demoMicBtn.textContent = t('btnMicOn');
      els.demoMicBtn.className = 'btn btn-primary';
    }
  } catch {
    stopSpeechRecognition();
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

async function triggerReverseHandoff(kind) {
  if (els.handoffStatus) {
    els.handoffStatus.textContent = t('handoffSending', undefined, 'Sending to Antigravity...');
    els.handoffStatus.classList.remove('hidden');
  }
  const res = await sendBg({ type: 'agy:send-to-antigravity', kind });
  if (els.handoffStatus) {
    els.handoffStatus.textContent = res?.ok
      ? t('handoffSent', undefined, 'Started a new Antigravity conversation.')
      : res?.error || t('handoffFailed', undefined, 'Could not start Antigravity conversation.');
    els.handoffStatus.classList.remove('hidden');
  }
  await refresh();
}

els.askAntigravityBtn?.addEventListener('click', () => {
  void triggerReverseHandoff('tab');
});

els.sendDemoAgyBtn?.addEventListener('click', () => {
  void triggerReverseHandoff('demo');
});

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

els.blockDomainForm?.addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const domain = els.blockDomainInput?.value.trim();
  if (!domain) return;
  const res = await sendBg({ type: 'agy:block-domain', domain });
  if (!res?.ok) {
    if (els.domainError) {
      els.domainError.textContent = res?.error || t('invalidDomainError');
      els.domainError.classList.remove('hidden');
    }
    return;
  }
  if (els.domainError) {
    els.domainError.textContent = '';
    els.domainError.classList.add('hidden');
  }
  if (els.blockDomainInput) els.blockDomainInput.value = '';
  await refresh();
});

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

els.demoToggleBtn?.addEventListener('click', async () => {
  if (demoRecordingActive) {
    stopSpeechRecognition();
    await sendBg({ type: 'agy:demo-stop' });
  } else {
    await sendBg({ type: 'agy:demo-start' });
  }
  await refresh();
});

els.demoMicBtn?.addEventListener('click', () => {
  toggleSpeechRecognition();
});

els.demoNoteForm?.addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const text = els.demoNoteInput.value.trim();
  if (!text) return;
  await sendBg({ type: 'agy:demo-annotate', text, source: 'note' });
  els.demoNoteInput.value = '';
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
