const GROUP_TITLE = 'Antigravity';
const GROUP_COLOR = 'blue';

export class TabGroupManager {
  constructor({ chromeApi }) {
    this.chrome = chromeApi;
    this._cachedGroupId = null;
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
    if (url === 'back') {
      await this.chrome.tabs.goBack(tabId);
    } else if (url === 'forward') {
      await this.chrome.tabs.goForward(tabId);
    } else if (url === 'reload') {
      await this.chrome.tabs.reload(tabId);
    } else {
      await this.chrome.tabs.update(tabId, { url });
    }
    await this.waitForLoad(tabId, 20_000);
    const updated = await this.chrome.tabs.get(tabId);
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

  async waitForLoad(tabId, timeoutMs = 15_000) {
    const tab = await this.chrome.tabs.get(tabId);
    if (!tab || tab.status === 'complete' || !this.chrome.tabs.onUpdated) return;

    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      };
      const listener = (updatedId, info) => {
        if (updatedId === tabId && info.status === 'complete') {
          done();
        }
      };
      const timer = setTimeout(done, timeoutMs);
      this.chrome.tabs.onUpdated.addListener(listener);
    });
  }
}
