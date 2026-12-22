/* eslint-disable vitest/no-conditional-in-test -- a fake group/update store branches on the id it is given */
/* eslint-disable max-lines -- One suite walks the session/group state machine end to end; splitting it would scatter the transitions. */
/* eslint-disable require-await, unicorn/no-useless-undefined, vitest/max-expects, vitest/prefer-mock-return-shorthand -- fakes must return promises like the browser API, and one test body checks one state-machine transition end to end */
import { describe, expect, it, vi } from 'vitest';
import {
  BROWSER_TAB_GROUP_COLOR,
  RESTORE_BUFFER_LIMIT,
  browserTabGroupEndedTitle,
  browserTabGroupTitle,
  createBrowserTabGroupController,
} from './browser-tab-groups';
import type {
  BrowserTabGroupPersistence,
  BrowserTabGroupUpdate,
  PersistedTabGroupSession,
} from './browser-tab-groups';

/** Lets queued persistence work settle before the test clears its mocks. */
const flushPendingWork = (): Promise<void> =>
  // eslint-disable-next-line promise/avoid-new -- a macrotask flushes the in-flight write drain
  new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });

const createGroupMock = (id: number) =>
  vi.fn(async (_options: { readonly tabIds: number[] }) => id);

const createUpdateMock = () =>
  vi.fn(async (_groupId: number, _props: BrowserTabGroupUpdate) => undefined);

/** Chrome rejects grouping zero tabs; this fake models that while accepting a real tab. */
const emptyGroupRejectingMock = () =>
  vi.fn(async (options: { readonly tabIds: number[] }) => {
    if (options.tabIds.length === 0) {
      throw new Error('No tabs to group');
    }

    return 12;
  });

describe('tab group titles', () => {
  it('builds the exact live title and the ended title', () => {
    expect(browserTabGroupTitle('Report')).toBe('Kilo · Report');
    expect(browserTabGroupEndedTitle()).toBe('Kilo · ended');
    expect(BROWSER_TAB_GROUP_COLOR).toBe('grey');
  });
});

describe('browser tab groups', () => {
  it('creates the group with its first tab and titles it Kilo · <title>', async () => {
    const group = createGroupMock(9);
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({ api: { group, update } });

    await expect(
      controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' })
    ).resolves.toStrictEqual({});

    // Chrome rejects a group with no tabs, so the title waits for the first tab.
    expect(group).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 })
    ).resolves.toStrictEqual({ groupId: 9, kind: 'shared', tabId: 7 });

    expect(group).toHaveBeenCalledExactlyOnceWith({ tabIds: [7] });
    expect(update).toHaveBeenCalledExactlyOnceWith(9, {
      color: 'grey',
      title: 'Kilo · Report',
    });
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7], title: 'Report' },
    ]);
  });

  it('keeps the session understandable when tabs.group rejects an empty group', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const group = emptyGroupRejectingMock();
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({ api: { group, update } });

    await expect(
      controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' })
    ).resolves.toStrictEqual({});

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 8 })
    ).resolves.toStrictEqual({ groupId: 12, kind: 'shared', tabId: 8 });
    expect(update).toHaveBeenCalledWith(12, { color: 'grey', title: 'Kilo · Report' });
    // Nothing ever groups zero tabs: an empty call would make this reject.
    const groupedTabCounts = group.mock.calls.map(([options]) => options.tabIds.length);

    expect(groupedTabCounts).toStrictEqual([1]);
    expect(controller.tabsForSession('s1')).toStrictEqual([8]);
    warn.mockRestore();
  });

  it('records a session without a group when tabs.group is missing', async () => {
    const controller = createBrowserTabGroupController({ api: {} });

    await expect(
      controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' })
    ).resolves.toStrictEqual({});

    expect(controller.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 's1', tabs: [], title: 'Report' },
    ]);
    expect(controller.tabsForSession('s1')).toStrictEqual([]);
  });

  it('keeps the session without a group when tabs.group rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => {
      throw new Error('no tabs');
    });
    const controller = createBrowserTabGroupController({ api: { group } });

    await expect(
      controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' })
    ).resolves.toStrictEqual({});

    expect(controller.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 's1', tabs: [], title: 'Report' },
    ]);
    warn.mockRestore();
  });

  it('validates the group id instead of trusting it', async () => {
    const group = createGroupMock(Number.NaN);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 15 })
    ).resolves.toStrictEqual({ kind: 'shared', tabId: 15 });
  });

  it('records the group id even when tabGroups.update is missing', async () => {
    const group = createGroupMock(4);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 16 })
    ).resolves.toStrictEqual({ groupId: 4, kind: 'shared', tabId: 16 });
  });

  it('groups and records an explicitly shared tab', async () => {
    const group = createGroupMock(6);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 11 })
    ).resolves.toStrictEqual({ groupId: 6, kind: 'shared', tabId: 11 });

    expect(group).toHaveBeenLastCalledWith({ tabIds: [11] });
    expect(controller.tabsForSession('s1')).toStrictEqual([11]);
    expect(controller.sessionForTab(11)).toBe('s1');
    expect(controller.isTabAllowed('s1', 11)).toBe(true);
  });

  it('records a shared tab without a group when tabs.group is missing', async () => {
    const controller = createBrowserTabGroupController({ api: {} });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 12 })
    ).resolves.toStrictEqual({ kind: 'shared', tabId: 12 });
    expect(controller.tabsForSession('s1')).toStrictEqual([12]);
  });

  it('moves a tab another session shares out of the first session, as Chrome moves it between groups', async () => {
    const controller = createBrowserTabGroupController({ api: {} });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'First' });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's2', title: 'Second' });

    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 13 });
    await controller.shareActiveTab({ sessionHandle: 's2', tabId: 13 });

    expect(controller.sessionForTab(13)).toBe('s2');
    expect(controller.isTabAllowed('s1', 13)).toBe(false);
  });

  it('resolves the active tab in the last focused window when no tab is named', async () => {
    const tabQuery = vi.fn(
      async (_query: {
        readonly active?: boolean | undefined;
        readonly lastFocusedWindow?: boolean | undefined;
      }) => [{ active: true, id: 21, windowId: 3 }]
    );
    const controller = createBrowserTabGroupController({ api: { tabQuery } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(controller.shareActiveTab({ sessionHandle: 's1' })).resolves.toStrictEqual({
      kind: 'shared',
      tabId: 21,
    });
    expect(tabQuery).toHaveBeenCalledWith({ active: true, lastFocusedWindow: true });
    expect(controller.tabsForSession('s1')).toStrictEqual([21]);
  });

  it('still records the shared tab when tabs.group rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => {
      throw new Error('group failed');
    });
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 13 })
    ).resolves.toStrictEqual({ kind: 'shared', tabId: 13 });
    expect(controller.tabsForSession('s1')).toStrictEqual([13]);
    warn.mockRestore();
  });

  it('ends a session, collapses its group, and stops targeting its tabs', async () => {
    const group = createGroupMock(3);
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({ api: { group, update } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 17 });
    update.mockClear();

    await controller.closeSession({ sessionHandle: 's1' });

    expect(update).toHaveBeenCalledWith(3, {
      collapsed: true,
      color: 'grey',
      title: 'Kilo · ended',
    });
    expect(controller.tabsForSession('s1')).toStrictEqual([]);
    expect(controller.isTabAllowed('s1', 17)).toBe(false);
    expect(controller.sessionForTab(17)).toBeUndefined();
    // The group still exists, so the recorded ids survive on the ended session.
    expect(controller.listSessions()).toStrictEqual([
      { ended: true, groupId: 3, sessionHandle: 's1', tabs: [17], title: 'Report' },
    ]);
  });

  it('updates a recorded group synchronously and writes the ended session once', async () => {
    const update = createUpdateMock();
    const tabGroupOf = vi.fn(async () => 3);
    const write = vi.fn(async () => undefined);
    const controller = createBrowserTabGroupController({
      api: { group: async () => 3, tabGroupOf, update },
      persistence: { read: async () => undefined, write },
    });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 17 });
    await flushPendingWork();
    update.mockClear();
    tabGroupOf.mockClear();
    write.mockClear();

    const firstWrite = Promise.withResolvers<void>();
    let closeWrites = 0;

    write.mockImplementation(async () => {
      closeWrites++;
      if (closeWrites === 1) {
        await firstWrite.promise;
      }
    });

    const closing = controller.closeSession({ sessionHandle: 's1' });

    // The recorded id needs no tab lookup or async hop before the update starts.
    expect(tabGroupOf).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(3, {
      collapsed: true,
      color: 'grey',
      title: 'Kilo · ended',
    });
    let settled = false;
    const tracked = (async () => {
      await closing;
      settled = true;
    })();
    await flushPendingWork();
    // The close waits for the persisted ended state before resolving.
    expect(settled).toBe(false);
    firstWrite.resolve();
    await tracked;
    await flushPendingWork();
    // eslint-disable-next-line vitest/prefer-called-once -- close persists ended state once.
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('does not adopt a session whose close is still updating its group', async () => {
    const updateGate = Promise.withResolvers<void>();
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({
      api: { group: createGroupMock(3), update },
    });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 7 });
    update.mockImplementationOnce(async () => {
      await updateGate.promise;
    });

    const closing = controller.closeSession({ sessionHandle: 'a' });
    await vi.waitFor(() => {
      expect(update).toHaveBeenCalledWith(3, {
        collapsed: true,
        color: 'grey',
        title: 'Kilo · ended',
      });
    });

    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      kind: 'none',
    });

    updateGate.resolve();
    await closing;
    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      groupId: 3,
      kind: 'adopted',
    });
    expect(controller.tabsForSession('b')).toStrictEqual([7]);
  });

  it('resolves closeSession for an unknown session without throwing', async () => {
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({ api: { update } });

    await expect(controller.closeSession({ sessionHandle: 'ghost' })).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
  });

  it('ends a session when tabGroups.update is missing', async () => {
    const group = createGroupMock(5);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 19 });

    await controller.closeSession({ sessionHandle: 's1' });

    expect(controller.tabsForSession('s1')).toStrictEqual([]);
    expect(controller.listSessions()[0]?.ended).toBe(true);
  });

  it('adopts the most recently ended session and re-enables its tabs', async () => {
    let nextGroupId = 1;
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => nextGroupId++);
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({ api: { group, update } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'b', title: 'Beta' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    await controller.shareActiveTab({ sessionHandle: 'b', tabId: 32 });
    await controller.closeSession({ sessionHandle: 'a' });
    await controller.closeSession({ sessionHandle: 'b' });
    update.mockClear();

    await expect(controller.adoptEnded({ sessionHandle: 'c' })).resolves.toStrictEqual({
      groupId: 2,
      kind: 'adopted',
    });

    expect(update).toHaveBeenCalledWith(2, { collapsed: false, title: 'Kilo · Beta' });
    // The adopted group is the caller's now: `c` reaches its tabs and the ended handle is retired.
    expect(controller.tabsForSession('c')).toStrictEqual([32]);
    expect(controller.isTabAllowed('c', 32)).toBe(true);
    expect(controller.sessionForTab(32)).toBe('c');
    expect(controller.tabsForSession('b')).toStrictEqual([]);
    // Alpha stays ended and untargetable.
    expect(controller.tabsForSession('a')).toStrictEqual([]);
    expect(controller.listSessions().map(session => session.ended)).toStrictEqual([true, false]);
  });

  it('keeps a session that already owns tabs instead of adopting an ended group', async () => {
    let nextGroupId = 1;
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => nextGroupId++);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'b', title: 'Beta' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    await controller.shareActiveTab({ sessionHandle: 'b', tabId: 32 });
    await controller.closeSession({ sessionHandle: 'a' });

    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      kind: 'kept',
    });

    // Its own group is its reach; the ended one is left for a session that has none.
    expect(controller.tabsForSession('b')).toStrictEqual([32]);
    expect(controller.tabsForSession('a')).toStrictEqual([]);
  });

  it('ends the group a tab is actually in when no group id was recorded', async () => {
    const update = createUpdateMock();
    const tabGroupOf = vi.fn(async () => 77);
    const controller = createBrowserTabGroupController({ api: { tabGroupOf, update } });

    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });

    // No group: the tab id is recorded, the group id is not.
    expect(controller.listSessions()[0]?.groupId).toBeUndefined();

    await controller.closeSession({ sessionHandle: 'a' });

    // The tab knows its group, so the ended state still lands.
    expect(tabGroupOf).toHaveBeenCalledWith(31);
    expect(update).toHaveBeenCalledWith(77, {
      collapsed: true,
      color: 'grey',
      title: 'Kilo · ended',
    });
  });

  it('retries with the live group when the recorded id is stale', async () => {
    const update = createUpdateMock();
    let failRecordedId = false;

    update.mockImplementation(async (groupId: number) => {
      if (failRecordedId && groupId === 1) {
        throw new Error('No group with id: 1');
      }
    });
    const controller = createBrowserTabGroupController({
      api: { group: async () => 1, tabGroupOf: async () => 9, update },
    });

    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    expect(controller.listSessions()[0]?.groupId).toBe(1);

    // Chrome recreated the group: the recorded id no longer updates, the tab's live one does.
    failRecordedId = true;
    await controller.closeSession({ sessionHandle: 'a' });

    expect(update).toHaveBeenCalledWith(9, {
      collapsed: true,
      color: 'grey',
      title: 'Kilo · ended',
    });
    expect(controller.listSessions()[0]?.groupId).toBe(9);
  });

  it('creates an empty active session when nothing has ended', async () => {
    const controller = createBrowserTabGroupController({ api: {} });

    await expect(controller.adoptEnded({ sessionHandle: 'fresh' })).resolves.toStrictEqual({
      kind: 'none',
    });
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 'fresh', tabs: [], title: 'fresh' },
    ]);
  });

  it('tolerates unknown handles across the read and adopt surface', async () => {
    const tabQuery = vi.fn(async () => [{ active: true, id: 44 }]);
    const controller = createBrowserTabGroupController({ api: { tabQuery } });

    expect(controller.tabsForSession('ghost')).toStrictEqual([]);
    expect(controller.sessionForTab(44)).toBeUndefined();
    expect(controller.isTabAllowed('ghost', 44)).toBe(false);
    await expect(controller.adoptEnded({ sessionHandle: 'ghost' })).resolves.toStrictEqual({
      kind: 'none',
    });
    await expect(
      controller.shareActiveTab({ sessionHandle: 'nobody', tabId: 44 })
    ).resolves.toStrictEqual({ kind: 'no_session' });
    expect(controller.tabsForSession('nobody')).toStrictEqual([]);
  });

  it('reports an adopted group the browser never grouped', async () => {
    const controller = createBrowserTabGroupController({ api: {} });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    await controller.closeSession({ sessionHandle: 'a' });

    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      kind: 'adopted',
    });
    expect(controller.tabsForSession('b')).toStrictEqual([31]);
  });

  it('keeps an adopted group and its tabs when the update fails but the group is still live', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const group = createGroupMock(9);
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({
      api: { get: async () => ({ id: 9 }), group, update },
    });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    await controller.closeSession({ sessionHandle: 'a' });
    update.mockImplementationOnce(async () => {
      throw new Error('update failed');
    });

    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      groupId: 9,
      kind: 'adopted',
    });
    expect(controller.tabsForSession('b')).toStrictEqual([31]);
    expect(controller.isTabAllowed('b', 31)).toBe(true);
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, groupId: 9, sessionHandle: 'b', tabs: [31], title: 'Alpha' },
    ]);
    warn.mockRestore();
  });

  it('keeps an adopted group confirmed by a live tab when the group read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const group = createGroupMock(9);
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({
      api: {
        get: async () => {
          throw new Error('read failed');
        },
        group,
        tabGroupOf: async () => 9,
        update,
      },
    });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    await controller.closeSession({ sessionHandle: 'a' });
    update.mockImplementationOnce(async () => {
      throw new Error('update failed');
    });

    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      groupId: 9,
      kind: 'adopted',
    });
    expect(controller.tabsForSession('b')).toStrictEqual([31]);
    warn.mockRestore();
  });

  it('clears adopted tabs when the recorded group no longer exists', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let nextGroupId = 9;
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => nextGroupId++);
    const update = createUpdateMock();
    const get = vi.fn(async (groupId: number) => (groupId === 9 ? undefined : { id: groupId }));
    const controller = createBrowserTabGroupController({ api: { get, group, update } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 31 });
    await controller.closeSession({ sessionHandle: 'a' });
    update.mockImplementationOnce(async () => {
      throw new Error('No group with id: 9');
    });

    await expect(controller.adoptEnded({ sessionHandle: 'b' })).resolves.toStrictEqual({
      droppedTabs: [31],
      kind: 'adopted',
      retiredSessionHandle: 'a',
    });
    expect(controller.tabsForSession('b')).toStrictEqual([]);
    expect(controller.isTabAllowed('b', 31)).toBe(false);
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 'b', tabs: [], title: 'Alpha' },
    ]);

    await expect(
      controller.shareActiveTab({ sessionHandle: 'b', tabId: 32 })
    ).resolves.toStrictEqual({ groupId: 10, kind: 'shared', tabId: 32 });
    expect(group).toHaveBeenLastCalledWith({ tabIds: [32] });
    expect(controller.tabsForSession('b')).toStrictEqual([32]);
    warn.mockRestore();
  });

  it('reports no tab when the browser has no active tab', async () => {
    const controller = createBrowserTabGroupController({ api: { tabQuery: async () => [] } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(controller.shareActiveTab({ sessionHandle: 's1' })).resolves.toStrictEqual({
      kind: 'no_tab',
    });
    expect(controller.tabsForSession('s1')).toStrictEqual([]);
  });

  it('refuses to share a tab another live session holds', async () => {
    const tabQuery = vi.fn(async () => [{ active: true, id: 61 }]);
    const controller = createBrowserTabGroupController({ api: { tabQuery } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'b', title: 'Beta' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 61 });

    await expect(controller.shareActiveTab({ sessionHandle: 'b' })).resolves.toStrictEqual({
      kind: 'held',
      tabId: 61,
    });
    expect(controller.tabsForSession('b')).toStrictEqual([]);
    expect(controller.sessionForTab(61)).toBe('a');
    // Sharing the tab again into the session that holds it is a no-op success.
    await expect(controller.shareActiveTab({ sessionHandle: 'a' })).resolves.toStrictEqual({
      kind: 'shared',
      tabId: 61,
    });
  });

  it('adds a reported tab to the session that owns its group', async () => {
    let nextGroupId = 1;
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => nextGroupId++);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'a', title: 'Alpha' });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'b', title: 'Beta' });
    await controller.shareActiveTab({ sessionHandle: 'a', tabId: 51 });
    await controller.shareActiveTab({ sessionHandle: 'b', tabId: 52 });

    // Group 1 belongs to session a: a tab the browser reports there joins it.
    controller.noteTabAdded(53, 1);

    expect(controller.tabsForSession('a')).toStrictEqual([51, 53]);
    expect(controller.tabsForSession('b')).toStrictEqual([52]);
  });

  it('does not re-add a tab to a session whose group has ended', async () => {
    const group = createGroupMock(8);
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.closeSession({ sessionHandle: 's1' });

    controller.noteTabAdded(61, 8);

    expect(controller.tabsForSession('s1')).toStrictEqual([]);
    expect(controller.listSessions()[0]?.tabs).toStrictEqual([]);
    expect(controller.sessionForTab(61)).toBeUndefined();
  });

  it('drops a closed tab from the session and the reverse lookup', async () => {
    const controller = createBrowserTabGroupController({ api: {} });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 71 });

    controller.noteTabRemoved(71);

    expect(controller.tabsForSession('s1')).toStrictEqual([]);
    expect(controller.sessionForTab(71)).toBeUndefined();
    expect(controller.listSessions()[0]?.tabs).toStrictEqual([]);
  });

  it('returns tab id snapshots a caller cannot mutate', async () => {
    const controller = createBrowserTabGroupController({ api: {} });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 81 });

    controller.tabsForSession('s1').push(82);

    expect(controller.tabsForSession('s1')).toStrictEqual([81]);
    expect(controller.isTabAllowed('s1', 82)).toBe(false);
  });

  it('revokes a tab that was ungrouped or moved to another group', async () => {
    const controller = createBrowserTabGroupController({ api: { group: createGroupMock(9) } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 });

    void controller.noteTabGroupChanged(7, 9);
    expect(controller.isTabAllowed('s1', 7)).toBe(true);

    void controller.noteTabGroupChanged(7, -1);
    expect(controller.isTabAllowed('s1', 7)).toBe(false);
    expect(controller.sessionForTab(7)).toBeUndefined();

    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 8 });
    void controller.noteTabGroupChanged(8, 10);
    expect(controller.isTabAllowed('s1', 8)).toBe(false);
  });

  it('ignores the browser group event fired while tabs.group is in flight', async () => {
    const gate = Promise.withResolvers<void>();
    const group = vi.fn(async () => {
      await gate.promise;

      return 9;
    });
    const controller = createBrowserTabGroupController({ api: { group } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    const sharing = controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 });
    await vi.waitFor(() => {
      expect(group).toHaveBeenCalledWith({ tabIds: [7] });
    });
    void controller.noteTabGroupChanged(7, -1);
    expect(controller.isTabAllowed('s1', 7)).toBe(true);

    gate.resolve();
    await sharing;
    expect(controller.isTabAllowed('s1', 7)).toBe(true);
  });

  it('clears a dissolved group and its tabs, including ended sessions', async () => {
    const controller = createBrowserTabGroupController({
      api: { group: createGroupMock(9), update: createUpdateMock() },
    });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 });
    await controller.closeSession({ sessionHandle: 's1' });

    controller.noteGroupRemoved(9);

    expect(controller.listSessions()).toStrictEqual([
      { ended: true, sessionHandle: 's1', tabs: [], title: 'Report' },
    ]);
    await controller.adoptEnded({ sessionHandle: 's2' });
    expect(controller.isTabAllowed('s2', 7)).toBe(false);
  });

  it('drops a tab whose live group changed while tabs.group was in flight', async () => {
    const gate = Promise.withResolvers<void>();
    const group = vi.fn(async (_options: { readonly tabIds: number[] }) => {
      await gate.promise;

      return 9;
    });
    const tabGroupOf = vi.fn(async () => -1);
    const controller = createBrowserTabGroupController({ api: { group, tabGroupOf } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    const sharing = controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 });
    await vi.waitFor(() => {
      expect(group).toHaveBeenCalledWith({ tabIds: [7] });
    });

    const settled = controller.noteTabGroupChanged(7, -1);
    expect(settled).toBeDefined();
    gate.resolve();
    await sharing;
    await settled;

    expect(tabGroupOf).toHaveBeenCalledWith(7);
    expect(controller.isTabAllowed('s1', 7)).toBe(false);
    expect(controller.tabsForSession('s1')).toStrictEqual([]);
  });

  it('drops a tab when grouping rejects and the tab is left ungrouped', async () => {
    const group = vi.fn(async () => {
      throw new Error('group failed');
    });
    const tabGroupOf = vi.fn(async () => -1);
    const controller = createBrowserTabGroupController({ api: { group, tabGroupOf } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 })
    ).resolves.toStrictEqual({ kind: 'shared', tabId: 7 });

    expect(tabGroupOf).toHaveBeenCalledWith(7);
    expect(controller.isTabAllowed('s1', 7)).toBe(false);
    expect(controller.tabsForSession('s1')).toStrictEqual([]);
  });

  it('keeps a recorded group another session tab still uses when grouping rejects', async () => {
    const group = vi.fn(
      async (options: { readonly groupId?: number; readonly tabIds: number[] }) => {
        if (options.groupId !== undefined) {
          throw new Error('cannot move tab');
        }

        return 9;
      }
    );
    const tabGroupOf = vi.fn(async (tabId: number) => (tabId === 7 ? 9 : -1));
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({ api: { group, tabGroupOf, update } });
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 });

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 8 })
    ).resolves.toStrictEqual({ groupId: 9, kind: 'shared', tabId: 8 });
    expect(group.mock.calls.map(([options]) => options)).toStrictEqual([
      { tabIds: [7] },
      { groupId: 9, tabIds: [8] },
    ]);
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7], title: 'Report' },
    ]);
  });

  it('keeps a live recorded group when grouping rejects without other session tabs in it', async () => {
    const group = vi.fn(async () => {
      throw new Error('cannot move tab');
    });
    const get = vi.fn(async (groupId: number) => (groupId === 9 ? { id: 9 } : undefined));
    const tabGroupOf = vi.fn(async () => -1);
    const controller = createBrowserTabGroupController({
      api: { get, group, tabGroupOf },
      persistence: {
        read: async () => [
          { ended: false, groupId: 9, sessionHandle: 's1', tabs: [], title: 'Report' },
        ],
        write: async () => {},
      },
    });
    await controller.restore();

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 })
    ).resolves.toStrictEqual({ groupId: 9, kind: 'shared', tabId: 7 });
    expect(group).toHaveBeenCalledExactlyOnceWith({ groupId: 9, tabIds: [7] });
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [], title: 'Report' },
    ]);
  });

  it('drops a rejected recorded group id and the ungrouped tab when a fresh group also fails', async () => {
    const group = vi.fn(
      async (_options: { readonly groupId?: number; readonly tabIds: number[] }) => {
        throw new Error('group failed');
      }
    );
    const tabGroupOf = vi.fn(async () => -1);
    const controller = createBrowserTabGroupController({
      api: { group, tabGroupOf },
      persistence: {
        read: async () => [
          { ended: false, groupId: 9, sessionHandle: 's1', tabs: [], title: 'Report' },
        ],
        write: async () => {},
      },
    });
    await controller.restore();

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 })
    ).resolves.toStrictEqual({ kind: 'shared', tabId: 7 });
    expect(group.mock.calls.map(([options]) => options)).toStrictEqual([
      { groupId: 9, tabIds: [7] },
      { tabIds: [7] },
    ]);
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 's1', tabs: [], title: 'Report' },
    ]);
  });

  it('creates a fresh group when the recorded group id is rejected', async () => {
    const group = vi.fn(
      async (options: { readonly groupId?: number; readonly tabIds: number[] }) => {
        if (options.groupId !== undefined) {
          throw new Error('No tab group with id');
        }

        return 10;
      }
    );
    const update = createUpdateMock();
    const controller = createBrowserTabGroupController({
      api: { group, update },
      persistence: {
        read: async () => [
          { ended: false, groupId: 9, sessionHandle: 's1', tabs: [], title: 'Report' },
        ],
        write: async () => {},
      },
    });
    await controller.restore();

    await expect(
      controller.shareActiveTab({ sessionHandle: 's1', tabId: 7 })
    ).resolves.toStrictEqual({ groupId: 10, kind: 'shared', tabId: 7 });
    expect(group.mock.calls.map(([options]) => options)).toStrictEqual([
      { groupId: 9, tabIds: [7] },
      { tabIds: [7] },
    ]);
    expect(update).toHaveBeenCalledWith(10, { color: 'grey', title: 'Kilo · Report' });
    expect(controller.listSessions()).toStrictEqual([
      { ended: false, groupId: 10, sessionHandle: 's1', tabs: [7], title: 'Report' },
    ]);
  });
});

/** `storage.session` as two service workers share it: the second one starts with nothing in memory. */
const createSessionStore = () => {
  let stored: PersistedTabGroupSession[] | undefined = undefined;
  const persistence: BrowserTabGroupPersistence = {
    read: async () => stored,
    write: async sessions => {
      stored = [...sessions];
    },
  };

  return { persistence, stored: () => stored };
};

describe('browser tab groups across a service-worker restart', () => {
  it('gives a new worker the sessions, groups and tabs the old one stored', async () => {
    const store = createSessionStore();
    const before = createBrowserTabGroupController({
      api: { group: createGroupMock(9), update: createUpdateMock() },
      persistence: store.persistence,
    });
    await before.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await before.shareActiveTab({ sessionHandle: 's1', tabId: 7 });

    await vi.waitFor(() => {
      expect(store.stored()).toStrictEqual([
        { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7], title: 'Report' },
      ]);
    });

    const after = createBrowserTabGroupController({ api: {}, persistence: store.persistence });
    await after.restore();

    expect(after.listSessions()).toStrictEqual([
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7], title: 'Report' },
    ]);
    expect(after.isTabAllowed('s1', 7)).toBe(true);
  });

  it('keeps an ended group adoptable after the restart', async () => {
    const store = createSessionStore();
    const before = createBrowserTabGroupController({
      api: { group: createGroupMock(9), update: createUpdateMock() },
      persistence: store.persistence,
    });
    await before.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'Report' });
    await before.shareActiveTab({ sessionHandle: 's1', tabId: 7 });
    await before.closeSession({ sessionHandle: 's1' });

    await vi.waitFor(() => {
      expect(store.stored()?.[0]?.ended).toBe(true);
    });

    const after = createBrowserTabGroupController({
      api: { update: createUpdateMock() },
      persistence: store.persistence,
    });
    await after.restore();

    await expect(after.adoptEnded({ sessionHandle: 's2' })).resolves.toStrictEqual({
      groupId: 9,
      kind: 'adopted',
    });
    expect(after.tabsForSession('s2')).toStrictEqual([7]);
  });

  it('writes nothing before the stored sessions are read, and keeps a tab closed meanwhile closed', async () => {
    const read = Promise.withResolvers<PersistedTabGroupSession[] | undefined>();
    const writes: PersistedTabGroupSession[][] = [];
    const after = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: () => read.promise,
        write: async sessions => {
          writes.push([...sessions]);
        },
      },
    });

    after.noteTabRemoved(7);
    await after.openSession({ controllerId: 'c2', sessionHandle: 's2', title: 'New' });
    await Promise.resolve();

    // Writing now would replace the stored session with this worker's empty view.
    expect(writes).toStrictEqual([]);

    read.resolve([
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7, 8], title: 'Report' },
    ]);
    await after.restore();

    const expected = [
      { ended: false, sessionHandle: 's2', tabs: [], title: 'New' },
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [8], title: 'Report' },
    ];

    expect(after.listSessions()).toStrictEqual(expected);
    await vi.waitFor(() => {
      expect(writes.at(-1)).toStrictEqual(expected);
    });
  });

  it('restores nothing from unreadable storage, and still answers', async () => {
    const failing = createBrowserTabGroupController({
      api: {},
      persistence: { read: () => Promise.reject(new Error('storage gone')), write: async () => {} },
    });
    const empty = createBrowserTabGroupController({
      api: {},
      persistence: { read: async () => undefined, write: async () => {} },
    });

    await expect(failing.restore()).resolves.toBe(false);
    await expect(empty.restore()).resolves.toBe(true);
    expect(failing.listSessions()).toStrictEqual([]);
    expect(empty.listSessions()).toStrictEqual([]);
  });

  it('keeps the stored sessions through a failed read: writes wait, and the next call reads again', async () => {
    let reads = 0;
    const later = Promise.withResolvers<PersistedTabGroupSession[] | undefined>();
    const writes: PersistedTabGroupSession[][] = [];
    const after = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: () => {
          reads += 1;

          return reads === 1 ? Promise.reject(new Error('storage busy')) : later.promise;
        },
        write: async sessions => {
          writes.push([...sessions]);
        },
      },
    });

    await expect(after.restore()).resolves.toBe(false);
    // The change asks for a write, and the write asks for the read again.
    await after.openSession({ controllerId: 'c2', sessionHandle: 's2', title: 'New' });
    await Promise.resolve();

    // This worker's view alone would erase s1.
    expect(reads).toBe(2);
    expect(writes).toStrictEqual([]);

    later.resolve([{ ended: false, groupId: 9, sessionHandle: 's1', tabs: [7], title: 'Report' }]);
    await expect(after.restore()).resolves.toBe(true);

    const expected = [
      { ended: false, sessionHandle: 's2', tabs: [], title: 'New' },
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7], title: 'Report' },
    ];

    expect(after.listSessions()).toStrictEqual(expected);
    await vi.waitFor(() => {
      expect(writes.at(-1)).toStrictEqual(expected);
    });
  });

  it('bounds adopted handles kept while failed reads delay the write', async () => {
    let failReads = true;
    const writes: (readonly string[] | undefined)[] = [];
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: () => (failReads ? Promise.reject(new Error('storage busy')) : Promise.resolve([])),
        write: async (_sessions, options) => {
          writes.push(options?.adopted);
        },
      },
    });
    let lastAdopted = '';

    for (let index = 0; index < 70; index += 1) {
      const endedHandle = `ended-${index}`;
      // eslint-disable-next-line no-await-in-loop -- adoptions arrive in order
      await controller.openSession({ controllerId: 'c1', sessionHandle: endedHandle, title: 'E' });
      // eslint-disable-next-line no-await-in-loop -- see above
      await controller.closeSession({ sessionHandle: endedHandle });
      // eslint-disable-next-line no-await-in-loop -- see above
      await controller.adoptEnded({ sessionHandle: `target-${index}` });
      lastAdopted = endedHandle;
    }

    failReads = false;
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'flush', title: 'F' });
    await vi.waitFor(() => {
      expect(writes.at(-1)).toContain(lastAdopted);
    });

    expect(writes.at(-1)?.length).toBeLessThanOrEqual(64);
  });

  it('evicts the oldest ended handle when failed writes hold more adoptions than the limit', async () => {
    let failWrites = true;
    const writes: (readonly string[] | undefined)[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const restored = Array.from({ length: 64 }, (_unused, index) => ({
      ended: true,
      endedAt: index + 1,
      sessionHandle: `restored-${index + 1}`,
      tabs: [index + 1],
      title: `Restored ${index + 1}`,
    }));
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: async () => restored,
        write: async (_sessions, options) => {
          writes.push(options?.adopted);
          if (failWrites) {
            throw new Error('storage busy');
          }
        },
      },
    });
    await controller.restore();

    // Restored ended rows are adopted newest-first, so insertion order is not ended order.
    for (let index = 64; index > 0; index -= 1) {
      // eslint-disable-next-line no-await-in-loop -- adoptions arrive newest-first
      await controller.adoptEnded({ sessionHandle: `target-${index}` });
    }

    await controller.openSession({ controllerId: 'c1', sessionHandle: 'newest', title: 'Newest' });
    await controller.closeSession({ sessionHandle: 'newest' });
    await controller.adoptEnded({ sessionHandle: 'newer-target' });

    failWrites = false;
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'flush', title: 'Flush' });

    expect(writes.at(-1)).toHaveLength(64);
    expect(writes.at(-1)).not.toContain('restored-1');
    expect(writes.at(-1)).toContain('restored-2');
    expect(writes.at(-1)).toContain('restored-64');
    expect(writes.at(-1)).toContain('newest');
    warn.mockRestore();
  });

  it('retries a failed adoption batch ahead of adoptions that arrived while it failed', async () => {
    const gate = Promise.withResolvers<void>();
    const writes: (readonly string[] | undefined)[] = [];
    let writeCount = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: async () => [
          { ended: true, endedAt: 1, sessionHandle: 'alpha', tabs: [1], title: 'Alpha' },
          { ended: true, endedAt: 2, sessionHandle: 'beta', tabs: [2], title: 'Beta' },
        ],
        write: async (_sessions, options) => {
          writes.push(options?.adopted);
          writeCount += 1;
          if (writeCount === 1) {
            await gate.promise;
            throw new Error('storage busy');
          }
        },
      },
    });
    await controller.restore();

    // The newest ended session (beta) is adopted into a write that will fail.
    const firstAdoption = controller.adoptEnded({ sessionHandle: 'first-target' });
    await vi.waitFor(() => {
      expect(writes).toStrictEqual([['beta']]);
    });
    // Another adoption arrives while the failed write is still in flight.
    const secondAdoption = controller.adoptEnded({ sessionHandle: 'second-target' });

    gate.resolve();
    await Promise.all([firstAdoption, secondAdoption]);

    // The older failed batch stays ahead of the newer handle on the retry.
    expect(writes).toStrictEqual([['beta'], ['beta', 'alpha']]);
    warn.mockRestore();
  });

  it('applies buffered tab group changes and group removals when restoring', async () => {
    const read = Promise.withResolvers<PersistedTabGroupSession[] | undefined>();
    const writes: PersistedTabGroupSession[][] = [];
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: () => read.promise,
        write: async sessions => {
          writes.push([...sessions]);
        },
      },
    });

    void controller.noteTabGroupChanged(7, -1);
    void controller.noteTabGroupChanged(8, 10);
    controller.noteGroupRemoved(12);
    read.resolve([
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [7, 8, 9], title: 'One' },
      { ended: false, groupId: 12, sessionHandle: 's2', tabs: [10], title: 'Two' },
    ]);
    await controller.restore();

    const expected = [
      { ended: false, groupId: 9, sessionHandle: 's1', tabs: [9], title: 'One' },
      { ended: false, sessionHandle: 's2', tabs: [], title: 'Two' },
    ];
    expect(controller.listSessions()).toStrictEqual(expected);
    expect(controller.isTabAllowed('s1', 7)).toBe(false);
    expect(controller.isTabAllowed('s1', 8)).toBe(false);
    expect(controller.isTabAllowed('s2', 10)).toBe(false);
    expect(
      controller.takeDroppedRestoredTabs().toSorted((first, second) => first.tabId - second.tabId)
    ).toStrictEqual([
      { sessionHandles: ['s1'], tabId: 7 },
      { sessionHandles: ['s1'], tabId: 8 },
      { sessionHandles: ['s2'], tabId: 10 },
    ]);
    expect(controller.takeDroppedRestoredTabs()).toStrictEqual([]);
    await vi.waitFor(() => {
      expect(writes.at(-1)).toStrictEqual(expected);
    });
  });

  it('reports stored tabs invalidated by pre-restore events for a session this worker changed', async () => {
    const read = Promise.withResolvers<PersistedTabGroupSession[] | undefined>();
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: { read: () => read.promise, write: async () => {} },
    });

    void controller.noteTabGroupChanged(7, -1);
    await controller.openSession({ controllerId: 'c1', sessionHandle: 's1', title: 'New' });
    read.resolve([{ ended: false, groupId: 9, sessionHandle: 's1', tabs: [7, 8], title: 'Old' }]);
    await controller.restore();

    expect(controller.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 's1', tabs: [], title: 'New' },
    ]);
    expect(controller.takeDroppedRestoredTabs()).toStrictEqual([
      { sessionHandles: ['s1'], tabId: 7 },
    ]);
  });

  it('reports stored ended tabs invalidated before restore', async () => {
    const read = Promise.withResolvers<PersistedTabGroupSession[] | undefined>();
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: { read: () => read.promise, write: async () => {} },
    });

    controller.noteGroupRemoved(12);
    read.resolve([
      {
        ended: true,
        endedAt: 1,
        groupId: 12,
        sessionHandle: 'old',
        tabs: [7],
        title: 'Old',
      },
    ]);
    await controller.restore();

    expect(controller.listSessions()).toStrictEqual([
      { ended: true, sessionHandle: 'old', tabs: [], title: 'Old' },
    ]);
    expect(controller.takeDroppedRestoredTabs()).toStrictEqual([
      { sessionHandles: ['old'], tabId: 7 },
    ]);
  });

  it('drops stored tabs after the pre-restore buffers overflow', async () => {
    const read = Promise.withResolvers<PersistedTabGroupSession[] | undefined>();
    const writes: PersistedTabGroupSession[][] = [];
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: {
        read: () => read.promise,
        write: async sessions => {
          writes.push([...sessions]);
        },
      },
    });

    for (let index = 0; index <= RESTORE_BUFFER_LIMIT; index += 1) {
      void controller.noteTabGroupChanged(10_000 + index, -1);
    }

    read.resolve([{ ended: false, groupId: 9, sessionHandle: 's1', tabs: [7, 8], title: 'One' }]);
    await controller.restore();

    const expected = [{ ended: false, sessionHandle: 's1', tabs: [], title: 'One' }];

    expect(controller.listSessions()).toStrictEqual(expected);
    expect(
      controller.takeDroppedRestoredTabs().toSorted((first, second) => first.tabId - second.tabId)
    ).toStrictEqual([
      { sessionHandles: ['s1'], tabId: 7 },
      { sessionHandles: ['s1'], tabId: 8 },
    ]);
    await vi.waitFor(() => {
      expect(writes.at(-1)).toStrictEqual(expected);
    });
  });

  it('keeps only the newest 64 ended sessions', async () => {
    const store = createSessionStore();
    const controller = createBrowserTabGroupController({
      api: {},
      persistence: store.persistence,
    });

    for (let index = 0; index < 70; index += 1) {
      const sessionHandle = `s${index}`;

      // eslint-disable-next-line no-await-in-loop -- sessions end in order
      await controller.openSession({ controllerId: 'c1', sessionHandle, title: sessionHandle });
      // eslint-disable-next-line no-await-in-loop -- see above
      await controller.closeSession({ sessionHandle });
    }
    await controller.openSession({ controllerId: 'c1', sessionHandle: 'live', title: 'Live' });

    const handles = controller.listSessions().map(session => session.sessionHandle);

    expect(handles).toHaveLength(65);
    expect(handles).not.toContain('s5');
    expect(handles).toContain('s6');
    expect(handles).toContain('live');
    await vi.waitFor(() => {
      expect(store.stored()).toHaveLength(65);
    });
  });
});
