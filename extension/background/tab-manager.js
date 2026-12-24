const GROUP_TITLE = 'Antigravity';
const GROUP_COLOR = 'blue';
const MAX_RECENT_CHILD_TABS = 50;
const DEFAULT_AGENT_ADOPT_WINDOW_MS = 5_000;
const MANAGED_POPUPS_STORAGE_KEY = 'managedPopups';

function isBrowserNewTabOrInternal(rawUrl) {
  const u = String(rawUrl || '').trim().toLowerCase();
  if (!u) return false;
  if (u === 'about:blank') return false;
  if (u.startsWith('about:')) return true;
  if (
    u.startsWith('chrome://') ||
    u.startsWith('chrome-search://') ||
    u.startsWith('chrome-extension://') ||
    u.startsWith('chrome-untrusted://') ||
    u.startsWith('edge://') ||
    u.startsWith('brave://') ||
    u.startsWith('vivaldi://') ||
    u.startsWith('opera://') ||
    u.startsWith('devtools://')
  ) {
    return true;
  }
  return false;
}

export class TabGroupManager {
  constructor({
    chromeApi,
    domPollTimeoutMs = 1500,
    agentAdoptWindowMs = DEFAULT_AGENT_ADOPT_WINDOW_MS,
    onChildTabAdopted,
  } = {}) {
    this.chrome = chromeApi;
    this._cachedGroupId = null;
    this.domPollTimeoutMs = domPollTimeoutMs;
    this.agentAdoptWindowMs = agentAdoptWindowMs;
    this._managedPopups = new Set(); // popup window tabIds (Chrome cannot tab-group type:"popup" windows)
    this._popupsLoaded = false;
    this._popupsLoadPromise = null;
    this._lastAgentActionByTab = new Map(); // tabId -> last agent command timestamp
    this._recentChildTabs = []; // { tabId, openerTabId, url, title, isPopup, ts }
    this._onChildTabAdopted = typeof onChildTabAdopted === 'function' ? onChildTabAdopted : null;
  }

  _popupStorage() {
    return this.chrome.storage?.session ?? this.chrome.storage?.local ?? null;
  }

  async _persistPopups() {
    const store = this._popupStorage();
    if (!store?.set) return;
    try {
      await store.set({ [MANAGED_POPUPS_STORAGE_KEY]: [...this._managedPopups] });
    } catch {
      // ignore storage errors in tests or restricted contexts
    }
  }

  async load() {
    if (this._popupsLoaded) return;
    if (this._popupsLoadPromise) return this._popupsLoadPromise;
    this._popupsLoadPromise = (async () => {
      const store = this._popupStorage();
      if (store?.get) {
        try {
          const data = await store.get([MANAGED_POPUPS_STORAGE_KEY]);
          const ids = Array.isArray(data?.[MANAGED_POPUPS_STORAGE_KEY]) ? data[MANAGED_POPUPS_STORAGE_KEY] : [];
          let pruned = false;
          for (const rawId of ids) {
            if (typeof rawId !== 'number') continue;
            const tab = await this.chrome.tabs?.get?.(rawId).catch(() => null);
            if (tab) this._managedPopups.add(rawId);
            else pruned = true;
          }
          if (pruned) await this._persistPopups();
        } catch {
          // ignore
        }
      }
      this._popupsLoaded = true;
    })().finally(() => {
      this._popupsLoadPromise = null;
    });
    return this._popupsLoadPromise;
  }

  markAgentAction(tabId, ts = Date.now()) {
    if (typeof tabId === 'number') {
      this._lastAgentActionByTab.set(tabId, ts);
    }
  }

  getLastAgentAction(tabId) {
    return this._lastAgentActionByTab.get(tabId) ?? 0;
  }

  async findExistingGroupId() {
    if (this._cachedGroupId !== null) {
      try {
        const group = await this.chrome.tabGroups.get(this._cachedGroupId);
        if (group) return group.id;
      } catch {
        this._cachedGroupId = null;
      }
    }

    if (this.chrome.tabGroups?.query) {
      const groups = await this.chrome.tabGroups.query({ title: GROUP_TITLE });
      if (groups.length > 0) {
        this._cachedGroupId = groups[0].id;
        return this._cachedGroupId;
      }
    }
    return null;
  }

  async isManagedTabId(tabId) {
    if (tabId === undefined || tabId === null) return false;
    await this.load();
    if (this._managedPopups.has(tabId)) return true;
    try {
      const tab = await this.chrome.tabs.get(tabId);
      if (!tab) return false;
      const groupId = await this.findExistingGroupId();
      return groupId !== null && tab.groupId === groupId;
    } catch {
      return false;
    }
  }

  async attachTab(tabId) {
    const existingGroupId = await this.findExistingGroupId();
    const groupOpts = existingGroupId !== null ? { groupId: existingGroupId, tabIds: [tabId] } : { tabIds: [tabId] };
    const groupId = await this.chrome.tabs.group(groupOpts);
    this._cachedGroupId = groupId;
    if (this._managedPopups.delete(tabId)) {
      await this._persistPopups();
    }
    await this.chrome.tabGroups?.update?.(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: false });
    return groupId;
  }

  async detachTab(tabId) {
    await this.load();
    if (this._managedPopups.delete(tabId)) {
      await this._persistPopups();
      return { detached: true, tabId, isPopup: true };
    }
    await this.chrome.tabs.ungroup(tabId);
    return { detached: true, tabId };
  }

  async handleTabCreated(tab) {
    if (!tab || typeof tab.id !== 'number' || typeof tab.openerTabId !== 'number') {
      return { adopted: false };
    }
    const candidateUrl = tab.pendingUrl || tab.url || '';
    if (isBrowserNewTabOrInternal(candidateUrl)) {
      return { adopted: false };
    }
    const lastAction = this._lastAgentActionByTab.get(tab.openerTabId) ?? 0;
    if (Date.now() - lastAction > this.agentAdoptWindowMs) {
      return { adopted: false };
    }
    const openerManaged = await this.isManagedTabId(tab.openerTabId);
    if (!openerManaged) {
      return { adopted: false };
    }

    let isPopup = false;
    try {
      if (tab.windowId !== undefined && this.chrome.windows?.get) {
        const win = await this.chrome.windows.get(tab.windowId).catch(() => null);
        if (win?.type === 'popup' || win?.type === 'app') {
          isPopup = true;
        }
      }
      if (!isPopup) {
        await this.attachTab(tab.id);
      } else {
        this._managedPopups.add(tab.id);
        await this._persistPopups();
      }
    } catch {
      // Chrome rejects tabs.group on popup windows without a tab strip; track as managed popup.
      isPopup = true;
      this._managedPopups.add(tab.id);
      await this._persistPopups();
    }

    const record = {
      tabId: tab.id,
      openerTabId: tab.openerTabId,
      url: tab.url || tab.pendingUrl || '',
      title: tab.title || '',
      isPopup,
      ts: Date.now(),
    };
    this._recentChildTabs.push(record);
    if (this._recentChildTabs.length > MAX_RECENT_CHILD_TABS) {
      this._recentChildTabs.shift();
    }
    this._onChildTabAdopted?.(record);
    return { adopted: true, ...record };
  }

  handleTabRemoved(tabId) {
    this._lastAgentActionByTab.delete(tabId);
    if (this._managedPopups.delete(tabId)) {
      void this._persistPopups();
    }
  }

  getRecentChildTabs({ sinceTs = 0, openerTabId } = {}) {
    return this._recentChildTabs.filter(
      (c) => c.ts >= sinceTs && (openerTabId === undefined || c.openerTabId === openerTabId),
    );
  }

  async getContext({ createIfEmpty = false, includeAllTabs = false } = {}) {
    await this.load();
    let groupId = await this.findExistingGroupId();
    let groupedTabs =
      groupId !== null ? await this.chrome.tabs.query({ groupId }) : [];

    const popupTabs = [];
    let popupsChanged = false;
    for (const popupId of [...this._managedPopups]) {
      try {
        const t = await this.chrome.tabs.get(popupId);
        if (t && (groupId === null || t.groupId !== groupId)) {
          popupTabs.push(t);
        } else if (!t) {
          this._managedPopups.delete(popupId);
          popupsChanged = true;
        }
      } catch {
        this._managedPopups.delete(popupId);
        popupsChanged = true;
      }
    }
    if (popupsChanged) await this._persistPopups();

    if (groupedTabs.length === 0 && popupTabs.length === 0 && createIfEmpty) {
      const created = await this.createTab({ url: 'about:blank', active: true });
      groupId = created.groupId;
      groupedTabs = [await this.chrome.tabs.get(created.tabId)];
    }

    const formatTab = (t, isPopup = false) => ({
      tabId: t.id,
      title: t.title || '',
      url: t.url || t.pendingUrl || '',
      active: Boolean(t.active),
      groupId: t.groupId ?? -1,
      windowId: t.windowId,
      managed: isPopup || (groupId !== null && t.groupId === groupId),
      ...(isPopup ? { isPopup: true, openerTabId: t.openerTabId } : {}),
    });

    const result = {
      groupTitle: GROUP_TITLE,
      groupId,
      tabs: [...groupedTabs.map((t) => formatTab(t, false)), ...popupTabs.map((t) => formatTab(t, true))],
    };

    if (includeAllTabs) {
      const all = await this.chrome.tabs.query({ lastFocusedWindow: true });
      result.otherTabs = all
        .filter((t) => t.groupId !== groupId && !this._managedPopups.has(t.id))
        .map((t) => formatTab(t, false));
    }
    return result;
  }

  async createTab({ url = 'about:blank', active = true } = {}) {
    const tab = await this.chrome.tabs.create({ url, active });
    const groupId = await this.attachTab(tab.id);
    if (url && url !== 'about:blank') {
      await this.waitForLoad(tab.id, 15_000);
    }
    const fresh = await this.chrome.tabs.get(tab.id);
    return {
      tabId: fresh.id,
      title: fresh.title || '',
      url: fresh.url || url,
      groupId,
    };
  }

  async closeTab({ tabId, detachOnly = false }) {
    if (detachOnly) {
      return this.detachTab(tabId);
    }
    if (this._managedPopups.delete(tabId)) {
      await this._persistPopups();
    }
    await this.chrome.tabs.remove(tabId);
    return { closed: true, tabId };
  }

  async ensureManagedTab(tabId) {
    await this.load();
    const tab = await this.chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} does not exist`);
    if (this._managedPopups.has(tabId)) {
      return tab;
    }
    const groupId = await this.findExistingGroupId();
    if (groupId === null || tab.groupId !== groupId) {
      throw new Error(
        `Tab ${tabId} is not in the "${GROUP_TITLE}" tab group. Attach it from the Antigravity Side Panel or create a tab with tabs_create.`,
      );
    }
    return tab;
  }

  async navigate({ tabId, url }) {
    await this.ensureManagedTab(tabId);
    // Listen before triggering: right after tabs.update() the old page still reports
    // status "complete", so checking afterwards would return before navigation starts.
    const loaded = this.watchNavigation(tabId, 20_000);
    try {
      if (url === 'back') {
        await this.chrome.tabs.goBack(tabId);
      } else if (url === 'forward') {
        await this.chrome.tabs.goForward(tabId);
      } else if (url === 'reload') {
        await this.chrome.tabs.reload(tabId);
      } else {
        await this.chrome.tabs.update(tabId, { url });
      }
    } catch (err) {
      loaded.cancel();
      throw err;
    }
    await loaded;
    const updated = await this.chrome.tabs.get(tabId).catch(() => null);
    if (!updated) throw new Error(`Tab ${tabId} was closed during navigation`);
    return {
      tabId: updated.id,
      title: updated.title || '',
      url: updated.url || url,
      status: updated.status || 'complete',
    };
  }

  async resizeWindow({ tabId, width, height }) {
    const tab = await this.ensureManagedTab(tabId);
    await this.chrome.windows.update(tab.windowId, {
      width: Math.max(320, Math.round(width)),
      height: Math.max(240, Math.round(height)),
    });
    return { tabId, windowId: tab.windowId, width, height };
  }

  async setTabFocus({ tabId, focus_window = false }) {
    const tab = await this.ensureManagedTab(tabId);
    await this.chrome.tabs.update(tabId, { active: true });
    let windowFocused = false;
    if (focus_window && this.chrome.windows?.update) {
      await this.chrome.windows.update(tab.windowId, { focused: true });
      windowFocused = true;
    }
    return { tabId, active: true, windowFocused };
  }

  /**
   * Checks document.readyState via chrome.scripting when available so slow third-party
   * trackers/ads do not block navigation for 15-20s after the DOM is already usable.
   */
  async _isDomInteractive(tabId) {
    if (!this.chrome.scripting?.executeScript) return false;
    let timer;
    try {
      // injectImmediately: by default executeScript waits for document_idle, which a
      // throttled background tab reaches many seconds late, so the poll itself would stall.
      // The timeout keeps one stuck probe from blocking every later poll.
      const probe = this.chrome.scripting.executeScript({
        target: { tabId },
        injectImmediately: true,
        func: () => document.readyState,
      });
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), this.domPollTimeoutMs);
      });
      const results = await Promise.race([probe, timedOut]);
      if (!results) {
        Promise.resolve(probe).catch(() => {});
        return false;
      }
      const state = results[0]?.result;
      return state === 'interactive' || state === 'complete';
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Resolves once the tab finishes a load that started after this call (a "loading" or URL
   * update followed by "complete", or DOM interactive + short settle grace). Navigations
   * that never start (same-document or no-op) resolve after `idleMs` if the tab is still
   * complete; `timeoutMs` bounds slow pages.
   */
  watchNavigation(tabId, timeoutMs = 20_000, { idleMs = 1500, interactiveGraceMs = 250 } = {}) {
    const onUpdated = this.chrome.tabs.onUpdated;
    const onRemoved = this.chrome.tabs.onRemoved;
    if (!onUpdated) return Object.assign(Promise.resolve(), { cancel() {} });
    let cancel;
    const promise = new Promise((resolve) => {
      let started = false;
      let settled = false;
      let domPollTimer = null;
      let graceTimer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(idleTimer);
        if (domPollTimer) clearTimeout(domPollTimer);
        if (graceTimer) clearTimeout(graceTimer);
        onUpdated.removeListener(listener);
        onRemoved?.removeListener?.(removedListener);
        resolve();
      };
      const scheduleDomPoll = (delayMs = 300) => {
        if (settled || domPollTimer || graceTimer || !this.chrome.scripting?.executeScript) return;
        domPollTimer = setTimeout(async () => {
          domPollTimer = null;
          if (settled) return;
          if (await this._isDomInteractive(tabId)) {
            if (!settled && !graceTimer) graceTimer = setTimeout(done, interactiveGraceMs);
          } else {
            scheduleDomPoll(300);
          }
        }, delayMs);
      };
      const listener = (updatedId, info) => {
        if (updatedId !== tabId) return;
        if (info.status === 'loading' || info.url !== undefined) {
          started = true;
          scheduleDomPoll(600);
        }
        if (started && info.status === 'complete') done();
      };
      const removedListener = (removedId) => {
        if (removedId === tabId) done();
      };
      const timer = setTimeout(done, timeoutMs);
      // Same-document/no-op navigations may never send "complete": settle once the tab is
      // complete with nothing pending (pendingUrl means a navigation has not committed yet).
      const idleCheck = async () => {
        const tab = await this.chrome.tabs.get(tabId).catch(() => null);
        if (settled) return;
        if (!tab || (tab.status === 'complete' && !tab.pendingUrl)) done();
        else if (!started) idleTimer = setTimeout(idleCheck, idleMs);
      };
      let idleTimer = setTimeout(idleCheck, idleMs);
      cancel = done;
      onUpdated.addListener(listener);
      onRemoved?.addListener?.(removedListener);
    });
    promise.cancel = () => cancel?.();
    return promise;
  }

  async waitForLoad(tabId, timeoutMs = 15_000, { interactiveGraceMs = 250 } = {}) {
    const tab = await this.chrome.tabs.get(tabId);
    if (!tab || tab.status === 'complete' || !this.chrome.tabs.onUpdated) return;

    return new Promise((resolve) => {
      let settled = false;
      let domPollTimer = null;
      let graceTimer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (domPollTimer) clearTimeout(domPollTimer);
        if (graceTimer) clearTimeout(graceTimer);
        this.chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      };
      const scheduleDomPoll = (delayMs = 300) => {
        if (settled || domPollTimer || graceTimer || !this.chrome.scripting?.executeScript) return;
        domPollTimer = setTimeout(async () => {
          domPollTimer = null;
          if (settled) return;
          if (await this._isDomInteractive(tabId)) {
            if (!settled && !graceTimer) graceTimer = setTimeout(done, interactiveGraceMs);
          } else {
            scheduleDomPoll(300);
          }
        }, delayMs);
      };
      const listener = (updatedId, info) => {
        if (updatedId === tabId && info.status === 'complete') {
          done();
        }
      };
      const timer = setTimeout(done, timeoutMs);
      this.chrome.tabs.onUpdated.addListener(listener);
      scheduleDomPoll(600);
    });
  }
}
