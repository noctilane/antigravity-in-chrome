const GROUP_TITLE = 'Antigravity';
const GROUP_COLOR = 'blue';

export class TabGroupManager {
  constructor({ chromeApi, domPollTimeoutMs = 1500 }) {
    this.chrome = chromeApi;
    this._cachedGroupId = null;
    this.domPollTimeoutMs = domPollTimeoutMs;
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

  async attachTab(tabId) {
    const existingGroupId = await this.findExistingGroupId();
    const groupOpts = existingGroupId !== null ? { groupId: existingGroupId, tabIds: [tabId] } : { tabIds: [tabId] };
    const groupId = await this.chrome.tabs.group(groupOpts);
    this._cachedGroupId = groupId;
    await this.chrome.tabGroups?.update?.(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: false });
    return groupId;
  }

  async detachTab(tabId) {
    await this.chrome.tabs.ungroup(tabId);
    return { detached: true, tabId };
  }

  async getContext({ createIfEmpty = false, includeAllTabs = false } = {}) {
    let groupId = await this.findExistingGroupId();
    let groupedTabs =
      groupId !== null ? await this.chrome.tabs.query({ groupId }) : [];

    if (groupedTabs.length === 0 && createIfEmpty) {
      const created = await this.createTab({ url: 'about:blank', active: true });
      groupId = created.groupId;
      groupedTabs = [await this.chrome.tabs.get(created.tabId)];
    }

    const formatTab = (t) => ({
      tabId: t.id,
      title: t.title || '',
      url: t.url || t.pendingUrl || '',
      active: Boolean(t.active),
      groupId: t.groupId ?? -1,
      windowId: t.windowId,
      managed: groupId !== null && t.groupId === groupId,
    });

    const result = {
      groupTitle: GROUP_TITLE,
      groupId,
      tabs: groupedTabs.map(formatTab),
    };

    if (includeAllTabs) {
      const all = await this.chrome.tabs.query({ lastFocusedWindow: true });
      result.otherTabs = all.filter((t) => t.groupId !== groupId).map(formatTab);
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
    await this.chrome.tabs.remove(tabId);
    return { closed: true, tabId };
  }

  async ensureManagedTab(tabId) {
    const tab = await this.chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} does not exist`);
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
