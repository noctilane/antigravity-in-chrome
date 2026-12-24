import assert from 'node:assert/strict';
import test from 'node:test';

import { TabGroupManager } from '../extension/background/tab-manager.js';

function createTabsChromeMock() {
  let nextId = 100;
  const groupId = 5;
  let groupExists = false;
  const tabs = new Map();
  const windows = new Map([[1, { id: 1, type: 'normal' }]]);
  const createdListeners = [];
  const removedListeners = [];

  const api = {
    tabGroups: {
      async get(id) {
        if (groupExists && id === groupId) return { id: groupId, title: 'Antigravity' };
        throw new Error('group missing');
      },
      async query({ title }) {
        return groupExists && title === 'Antigravity' ? [{ id: groupId, title }] : [];
      },
      async update() {},
    },
    windows: {
      async get(id) {
        return windows.get(id) ?? null;
      },
      async update() {},
    },
    tabs: {
      async create({ url = 'about:blank', active = true, windowId = 1, openerTabId } = {}) {
        const id = nextId++;
        const tab = { id, url, title: '', active, groupId: -1, windowId, status: 'complete', openerTabId };
        tabs.set(id, tab);
        return { ...tab };
      },
      async get(id) {
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} not found`);
        return { ...t };
      },
      async query(q = {}) {
        const all = [...tabs.values()];
        if (q.groupId !== undefined) return all.filter((t) => t.groupId === q.groupId);
        return all;
      },
      async group({ tabIds }) {
        for (const tid of tabIds) {
          const t = tabs.get(tid);
          const win = windows.get(t?.windowId);
          if (win?.type === 'popup') throw new Error('Tabs in popup windows cannot be grouped');
          groupExists = true;
          if (t) t.groupId = groupId;
        }
        return groupId;
      },
      async ungroup(tid) {
        const t = tabs.get(tid);
        if (t) t.groupId = -1;
      },
      async remove(tid) {
        tabs.delete(tid);
      },
      onCreated: {
        addListener(fn) {
          createdListeners.push(fn);
        },
      },
      onRemoved: {
        addListener(fn) {
          removedListeners.push(fn);
        },
      },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  return { api, tabs, windows, createdListeners, removedListeners };
}

test('P0-1: TabGroupManager auto-adopts child tabs and popups from managed tabs while ignoring unmanaged openers', async () => {
  const mock = createTabsChromeMock();
  const adopted = [];
  const mgr = new TabGroupManager({
    chromeApi: mock.api,
    onChildTabAdopted: (info) => adopted.push(info),
  });

  // Create managed tab #100 and unmanaged personal tab #101
  const managed = await mgr.createTab({ url: 'https://shop.example.com' });
  const personal = await mock.api.tabs.create({ url: 'https://personal.example.com' });

  // Child tab from unmanaged tab must NOT be adopted
  const personalChild = await mock.api.tabs.create({ url: 'https://news.example.com', openerTabId: personal.id });
  assert.deepEqual(await mgr.handleTabCreated(personalChild), { adopted: false });
  assert.equal((await mock.api.tabs.get(personalChild.id)).groupId, -1);

  // target="_blank" child tab from managed tab auto-joins Antigravity group
  const childTab = await mock.api.tabs.create({ url: 'https://item.example.com', openerTabId: managed.tabId });
  const childRes = await mgr.handleTabCreated(childTab);
  assert.equal(childRes.adopted, true);
  assert.equal(childRes.isPopup, false);
  assert.equal((await mock.api.tabs.get(childTab.id)).groupId, managed.groupId);

  // window.open() popup window cannot be tab-grouped, so it is tracked as a managed popup
  mock.windows.set(2, { id: 2, type: 'popup' });
  const popup = await mock.api.tabs.create({
    url: 'https://auth.example.com/oauth',
    windowId: 2,
    openerTabId: managed.tabId,
  });
  const popupRes = await mgr.handleTabCreated(popup);
  assert.equal(popupRes.adopted, true);
  assert.equal(popupRes.isPopup, true);

  const ctx = await mgr.getContext({ includeAllTabs: true });
  assert.equal(ctx.tabs.length, 3);
  const popupEntry = ctx.tabs.find((t) => t.tabId === popup.id);
  assert.equal(popupEntry.managed, true);
  assert.equal(popupEntry.isPopup, true);
  assert.equal(ctx.otherTabs.some((t) => t.tabId === popup.id), false);

  // ensureManagedTab allows popup tab
  assert.equal((await mgr.ensureManagedTab(popup.id)).id, popup.id);

  // getRecentChildTabs filters by sinceTs and openerTabId
  assert.equal(mgr.getRecentChildTabs({ openerTabId: managed.tabId }).length, 2);
  assert.equal(adopted.length, 2);

  // detachOnly removes popup from managed set; handleTabRemoved cleans up too
  await mgr.detachTab(popup.id);
  await assert.rejects(() => mgr.ensureManagedTab(popup.id), /not in the "Antigravity"/);
  mgr.handleTabRemoved(popup.id);
});
