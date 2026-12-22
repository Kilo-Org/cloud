/* eslint-disable max-lines -- The controller owns session, group and tab-id state that reads as one state machine; splitting it would scatter the id bookkeeping. */
import { z } from 'zod';

/**
 * One Chrome tab group per agent session, titled `Kilo · <title>`. Every
 * injected member is optional: Firefox before 139 has no `tabGroups` API.
 */
export const BROWSER_TAB_GROUP_COLOR = 'grey';

/** The ended group keeps its tabs; the title and collapsed state say so. */
export const browserTabGroupEndedTitle = (): string => 'Kilo · ended';

/** Exact live title, with the middle dot and the spaces around it. */
export const browserTabGroupTitle = (title: string): string => `Kilo · ${title}`;

type MaybeAsync<Value> = Value | Promise<Value>;

export interface BrowserTabGroupInfo {
  readonly collapsed?: boolean | undefined;
  readonly color?: string | undefined;
  readonly id?: number | undefined;
  readonly title?: string | undefined;
  readonly windowId?: number | undefined;
}
export type BrowserTabGroupUpdate = Pick<BrowserTabGroupInfo, 'collapsed' | 'color' | 'title'>;
export interface BrowserActiveTabInfo {
  readonly active?: boolean | undefined;
  readonly id?: number | undefined;
}
export type BrowserTabQuery = Pick<BrowserActiveTabInfo, 'active'> & {
  readonly lastFocusedWindow?: boolean | undefined;
};

/** The injected browser surface; responses are validated at every call. */
export interface BrowserTabGroupsApi {
  /**
   * `tabs.group`: with `groupId` a tab joins that group; without it the tab's
   * window gets a new group. chrome rejects an empty `tabIds`.
   */
  readonly group?: (options: {
    readonly groupId?: number;
    readonly tabIds: number[];
  }) => MaybeAsync<number>;
  readonly queryGroup?: (groupId: number) => MaybeAsync<readonly BrowserTabGroupInfo[]>;
  /** `tabGroups.update`: the only way to set a title or collapsed state. */
  readonly update?: (groupId: number, props: BrowserTabGroupUpdate) => MaybeAsync<void>;
  readonly get?: (groupId: number) => MaybeAsync<BrowserTabGroupInfo | undefined>;
  /** `tabs.get(tabId).groupId`: the live group a tab is in, `-1` or undefined when ungrouped. */
  readonly tabGroupOf?: (tabId: number) => MaybeAsync<number | undefined>;
  /** `tabs.query`: resolves the active tab when a share names none. */
  readonly tabQuery?: (query: BrowserTabQuery) => MaybeAsync<readonly BrowserActiveTabInfo[]>;
  /** `tabGroups.onRemoved`: fires with the dissolved `TabGroup` object. */
  readonly onRemoved?: {
    readonly addListener: (listener: (group: { readonly id: number }) => void) => void;
    readonly removeListener?: (listener: (group: { readonly id: number }) => void) => void;
  };
}
export interface BrowserTabGroupSessionSummary {
  readonly ended: boolean;
  readonly groupId?: number | undefined;
  readonly sessionHandle: string;
  readonly tabs: readonly number[];
  readonly title: string;
}
export interface BrowserSessionRef {
  readonly sessionHandle: string;
}
export interface BrowserOpenSessionInput extends BrowserSessionRef {
  readonly controllerId: string;
  readonly title: string;
}
export interface BrowserShareTabInput extends BrowserSessionRef {
  readonly tabId?: number | undefined;
}
export interface BrowserTabGroupOpenResult {
  readonly groupId?: number | undefined;
}
/** `shareActiveTab`'s outcome; only `shared` grouped and recorded the tab. */
export type BrowserShareTabResult =
  | { readonly kind: 'shared'; readonly groupId?: number | undefined; readonly tabId: number }
  /** The browser reported no active tab. */
  | { readonly kind: 'no_tab' }
  /** The tab is in another live session's reach (D9). */
  | { readonly kind: 'held'; readonly tabId: number }
  | { readonly kind: 'no_session' };
/**
 * `adoptEnded`'s outcome: `kept` is a session that already owns tabs, `none` means nothing had ended.
 * When an adopted group could not be verified and its tabs were cleared, the retired ended handle and
 * dropped tab ids travel with the result so the runtime releases their tab state.
 */
export type BrowserTabGroupAdoptResult =
  | {
      readonly droppedTabs?: readonly number[] | undefined;
      readonly groupId?: number | undefined;
      readonly kind: 'adopted';
      readonly retiredSessionHandle?: string | undefined;
    }
  | { readonly kind: 'kept' }
  | { readonly kind: 'none' };

export interface BrowserDroppedRestoredTab {
  readonly sessionHandles: readonly string[];
  readonly tabId: number;
}

export interface BrowserTabGroupController {
  readonly adoptEnded: (input: BrowserSessionRef) => Promise<BrowserTabGroupAdoptResult>;
  readonly closeSession: (input: BrowserSessionRef) => Promise<void>;
  readonly isTabAllowed: (sessionHandle: string, tabId: number) => boolean;
  readonly listSessions: () => BrowserTabGroupSessionSummary[];
  readonly noteGroupRemoved: (groupId: number) => void;
  readonly noteTabAdded: (tabId: number, groupId?: number) => void;
  readonly noteTabGroupChanged: (tabId: number, groupId: number) => undefined | Promise<void>;
  readonly noteTabRemoved: (tabId: number) => void;
  readonly openSession: (input: BrowserOpenSessionInput) => Promise<BrowserTabGroupOpenResult>;
  /**
   * Reads the sessions an earlier service worker stored. A session this worker
   * already knows wins over its stored copy, and a tab removed before the read
   * finished stays removed. Never rejects: it answers false when storage could
   * not be read, and the next call reads again; nothing is written until a read
   * succeeds, so the stored sessions survive a failed read.
   */
  readonly restore: () => Promise<boolean>;
  /** Tabs that stored sessions named but a pre-restore group change removed, with the sessions that named them. */
  readonly takeDroppedRestoredTabs: () => BrowserDroppedRestoredTab[];
  readonly sessionForTab: (tabId: number) => string | undefined;
  readonly shareActiveTab: (input: BrowserShareTabInput) => Promise<BrowserShareTabResult>;
  readonly tabsForSession: (sessionHandle: string) => number[];
}

/** Ended groups kept for `/browser adopt`; every conversation leaves one. */
export const ENDED_SESSION_LIMIT = 64;
/** How many pre-restore tab/group invalidations are remembered before the stored tabs are treated as untrusted. */
export const RESTORE_BUFFER_LIMIT = 1024;

const tabGroupIdSchema = z.number().int().nonnegative();
const activeTabInfosSchema = z.array(
  z.object({ active: z.boolean().optional(), id: z.number().optional() })
);
const persistedTabGroupSessionSchema = z.object({
  ended: z.boolean(),
  endedAt: z.number().optional(),
  groupId: tabGroupIdSchema.optional(),
  sessionHandle: z.string().min(1),
  tabs: z.array(z.number().int()),
  title: z.string(),
});
export type PersistedTabGroupSession = z.infer<typeof persistedTabGroupSessionSchema>;

export interface BrowserTabGroupWriteOptions {
  /** Ended handles whose tabs a live session adopted; their canonical ended rows retire. */
  readonly adopted?: readonly string[] | undefined;
}

export interface BrowserTabGroupPersistence {
  /** `undefined` when storage held nothing usable: no session survives. */
  readonly read: () => Promise<PersistedTabGroupSession[] | undefined>;
  /**
   * Resolves to the store's canonical session list when the store owns both
   * live and ended rows, so this controller can use the same ended timestamps
   * as a restored worker. A store that writes the snapshot verbatim returns
   * nothing, and this controller keeps its own ended ordering.
   */
  readonly write: (
    sessions: readonly PersistedTabGroupSession[],
    options?: BrowserTabGroupWriteOptions
  ) => Promise<readonly PersistedTabGroupSession[] | undefined | void>;
}

interface SessionState {
  ended: boolean;
  endedAt?: number | undefined;
  groupId?: number | undefined;
  sessionHandle: string;
  tabs: number[];
  title: string;
}

/**
 * `now` supplies the ended ordering. The factory keeps it monotonic, so a
 * coarse or real-clock source can never tie two sessions: the newest closed
 * session always wins `adoptEnded`.
 */
export const createBrowserTabGroupController = ({
  api,
  now,
  persistence,
}: {
  readonly api: BrowserTabGroupsApi;
  readonly now?: (() => number) | undefined;
  readonly persistence?: BrowserTabGroupPersistence | undefined;
}): BrowserTabGroupController => {
  const sessions = new Map<string, SessionState>();
  let clock = 0;
  let restoring: Promise<boolean> | undefined = undefined;
  let restored = persistence === undefined;
  /* Tabs closed while the stored sessions are read: the stored copy must not bring them back. */
  const removedBeforeRestore = new Set<number>();
  /* Tab group changes that arrived before the stored sessions were read, applied during merge. */
  const tabGroupChangesBeforeRestore = new Map<number, number>();
  /* Groups dissolved before the stored sessions were read, applied during merge. */
  const removedGroupsBeforeRestore = new Set<number>();
  /* Whether any pre-restore buffer exceeded its bound: stored tabs are then dropped instead of trusted. */
  let restoreBufferOverflowed = false;
  /* Tabs whose `tabs.group` call is still in flight: Chrome's own group event must not revoke them. */
  const groupingTabs = new Map<number, number>();
  /* Group events that arrived while `tabs.group` was in flight and wait for the live membership read. */
  const pendingGroupReconciles = new Map<number, (() => void)[]>();
  /* Tabs that stored sessions named but pre-restore events removed, and the sessions that named them. */
  const droppedTabsAfterRestore = new Map<number, Set<string>>();
  /* A write is owed; a burst of changes writes only the newest state. */
  let dirty = false;
  let writing = false;
  let writingPromise: Promise<void> = Promise.resolve();
  /* Ended handles adopted into a live session, with their ended order; the next write retires their canonical rows. */
  const pendingAdopted = new Map<string, number>();
  /* Handles whose close is still updating the browser group, so adoption waits for it. */
  const closing = new Set<string>();

  const trimPendingAdopted = (): void => {
    while (pendingAdopted.size > ENDED_SESSION_LIMIT) {
      let oldestHandle: string | undefined = undefined;
      let oldestEndedAt = Number.POSITIVE_INFINITY;

      for (const [sessionHandle, endedAt] of pendingAdopted) {
        if (endedAt < oldestEndedAt) {
          oldestEndedAt = endedAt;
          oldestHandle = sessionHandle;
        }
      }

      if (oldestHandle === undefined) {
        break;
      }

      pendingAdopted.delete(oldestHandle);
    }
  };

  /** Bounds the retirement list to the ended rows a canonical store can still hold. */
  const rememberAdopted = (sessionHandle: string, endedAt: number): void => {
    pendingAdopted.delete(sessionHandle);
    pendingAdopted.set(sessionHandle, endedAt);
    trimPendingAdopted();
  };

  /**
   * Puts a failed batch back ahead of adoptions that arrived while its write
   * was in flight, so the bounded list still drops the oldest ended rows first.
   */
  const restoreAdopted = (adopted: readonly (readonly [string, number])[]): void => {
    const pending = new Map<string, number>(adopted);

    for (const [sessionHandle, endedAt] of pendingAdopted) {
      pending.set(sessionHandle, endedAt);
    }

    pendingAdopted.clear();

    for (const [sessionHandle, endedAt] of pending) {
      pendingAdopted.set(sessionHandle, endedAt);
    }

    trimPendingAdopted();
  };

  /**
   * Applies the canonical store's ended ordering to sessions this write sent.
   * A handle the canonical store no longer holds was discarded and is dropped;
   * one still live there is a browser-first close waiting for the registry move,
   * which the registry will stamp after every ended row it already has.
   */
  const syncCanonical = (
    sent: readonly PersistedTabGroupSession[],
    canonical: readonly PersistedTabGroupSession[] | undefined | void
  ): void => {
    if (canonical === undefined) {
      return;
    }

    const canonicalSessions = canonical as readonly PersistedTabGroupSession[];
    const sentEnded = new Set(
      sent.filter(session => session.ended).map(session => session.sessionHandle)
    );
    const canonicalByHandle = new Map(
      canonicalSessions.map(session => [session.sessionHandle, session])
    );
    const confirmed = new Set<string>();

    for (const session of sessions.values()) {
      if (session.ended && sentEnded.has(session.sessionHandle)) {
        const entry = canonicalByHandle.get(session.sessionHandle);

        if (entry === undefined) {
          sessions.delete(session.sessionHandle);
        } else if (entry.ended && entry.endedAt !== undefined) {
          session.endedAt = entry.endedAt;
          confirmed.add(session.sessionHandle);
        }
      }
    }

    for (const entry of canonicalSessions) {
      clock = Math.max(clock, entry.endedAt ?? 0);
    }

    // Keep browser-first closes ahead of confirmed canonical rows in close order,
    // Matching the timestamps the registry will assign them.
    const pending = [...sessions.values()]
      .filter(session => session.ended && !confirmed.has(session.sessionHandle))
      .toSorted((first, second) => (first.endedAt ?? 0) - (second.endedAt ?? 0));

    for (const session of pending) {
      clock = Math.max(clock + 1, session.endedAt ?? 0);
      session.endedAt = clock;
    }
  };

  const snapshotSessions = (): PersistedTabGroupSession[] =>
    [...sessions.values()].map(session => {
      const stored: PersistedTabGroupSession = {
        ended: session.ended,
        sessionHandle: session.sessionHandle,
        tabs: [...session.tabs],
        title: session.title,
      };

      if (session.endedAt !== undefined) {
        stored.endedAt = session.endedAt;
      }

      if (session.groupId !== undefined) {
        stored.groupId = session.groupId;
      }

      return stored;
    });

  /** Only the newest ended sessions stay; adoption always takes the newest first. */
  const pruneEnded = (): void => {
    const ended = [...sessions.values()]
      .filter(session => session.ended)
      .toSorted((first, second) => (first.endedAt ?? 0) - (second.endedAt ?? 0));

    for (const session of ended.slice(0, Math.max(0, ended.length - ENDED_SESSION_LIMIT))) {
      sessions.delete(session.sessionHandle);
    }
  };

  const dropStoredTab = (entry: PersistedTabGroupSession, tabId: number): void => {
    const sessionsForTab = droppedTabsAfterRestore.get(tabId) ?? new Set<string>();

    sessionsForTab.add(entry.sessionHandle);
    droppedTabsAfterRestore.set(tabId, sessionsForTab);
  };

  const merge = (stored: readonly PersistedTabGroupSession[]): void => {
    let cleaned = false;

    for (const entry of stored) {
      const overflowed = restoreBufferOverflowed;
      const groupRemoved =
        overflowed ||
        (entry.groupId !== undefined && removedGroupsBeforeRestore.has(entry.groupId));
      const tabs = groupRemoved
        ? []
        : entry.tabs.filter(tabId => {
            if (removedBeforeRestore.has(tabId)) {
              return false;
            }

            if (!tabGroupChangesBeforeRestore.has(tabId)) {
              return true;
            }

            const groupId = tabGroupChangesBeforeRestore.get(tabId);
            const kept =
              entry.groupId !== undefined &&
              groupId !== undefined &&
              groupId === entry.groupId &&
              groupId >= 0;

            if (!kept) {
              dropStoredTab(entry, tabId);
            }

            return kept;
          });

      if (groupRemoved) {
        for (const tabId of entry.tabs) {
          if (!removedBeforeRestore.has(tabId)) {
            dropStoredTab(entry, tabId);
          }
        }
      }

      // A session this worker already changed is newer than anything an earlier worker stored.
      if (!sessions.has(entry.sessionHandle)) {
        if (groupRemoved || tabs.length !== entry.tabs.length) {
          cleaned = true;
        }

        sessions.set(entry.sessionHandle, {
          ended: entry.ended,
          ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
          ...(groupRemoved || entry.groupId === undefined ? {} : { groupId: entry.groupId }),
          sessionHandle: entry.sessionHandle,
          tabs,
          title: entry.title,
        });
        clock = Math.max(clock, entry.endedAt ?? 0);
      }
    }

    if (cleaned) {
      dirty = true;
    }
  };

  const restore = (): Promise<boolean> => {
    if (persistence === undefined) {
      return Promise.resolve(true);
    }

    restoring ??= (async () => {
      try {
        merge((await persistence.read()) ?? []);
      } catch (error) {
        console.warn('Failed to read browser tab group sessions:', error);
        // Unread is not empty: forget this attempt so the next call reads again.
        restoring = undefined;
        return false;
      }

      restored = true;
      removedBeforeRestore.clear();
      tabGroupChangesBeforeRestore.clear();
      removedGroupsBeforeRestore.clear();
      restoreBufferOverflowed = false;

      // Changes made while the stored sessions were unreadable are written now.
      if (dirty) {
        void persist();
      }

      return true;
    })();

    return restoring;
  };

  const drain = async (store: BrowserTabGroupPersistence): Promise<void> => {
    try {
      // The first write waits for the read: writing this worker's sessions first would erase the stored ones.
      // A failed read writes nothing; `dirty` stays set for the next attempt.
      if (!(await restore())) {
        return;
      }

      while (dirty) {
        dirty = false;
        const adopted = [...pendingAdopted];
        pendingAdopted.clear();
        const sent = snapshotSessions();

        try {
          // eslint-disable-next-line no-await-in-loop -- one write at a time, always the newest state
          const canonical = await store.write(
            sent,
            adopted.length === 0
              ? undefined
              : { adopted: adopted.map(([sessionHandle]) => sessionHandle) }
          );

          syncCanonical(sent, canonical);
        } catch (error) {
          restoreAdopted(adopted);

          console.warn('Failed to persist browser tab group sessions:', error);
        }
      }
    } finally {
      writing = false;
    }
  };

  /**
   * Awaits the write once the initial restore has succeeded: before that the
   * restore itself is the pending decision, and awaiting a failed read would
   * stall the caller instead of letting the next attempt retry it.
   */
  const persist = (): Promise<void> => {
    if (persistence === undefined) {
      return Promise.resolve();
    }

    dirty = true;

    if (!writing) {
      writing = true;
      writingPromise = drain(persistence);
    }

    return restored ? writingPromise : Promise.resolve();
  };

  const attempt = async <Value>(run: () => MaybeAsync<Value>): Promise<Value | undefined> => {
    try {
      return await run();
    } catch (error) {
      console.warn('Browser tab group call failed:', error);
      return undefined;
    }
  };
  const ensureSession = (sessionHandle: string): SessionState => {
    const existing = sessions.get(sessionHandle);
    if (existing !== undefined) {
      return existing;
    }
    const created: SessionState = { ended: false, sessionHandle, tabs: [], title: sessionHandle };
    sessions.set(sessionHandle, created);
    return created;
  };
  /** A tab sits in one group at a time: joining this session's group takes it out of every other session's record. */
  const recordTab = (session: SessionState, tabId: number): boolean => {
    let changed = false;

    for (const other of sessions.values()) {
      if (other !== session) {
        const remaining = other.tabs.filter(id => id !== tabId);

        if (remaining.length !== other.tabs.length) {
          other.tabs = remaining;
          changed = true;
        }
      }
    }
    if (!session.tabs.includes(tabId)) {
      session.tabs.push(tabId);
      changed = true;
    }

    return changed;
  };
  const createGroup = async (tabIds: number[], groupId?: number): Promise<number | undefined> => {
    const { group } = api;
    if (group === undefined) {
      return undefined;
    }

    const parsed = tabGroupIdSchema.safeParse(
      await attempt(() => group(groupId === undefined ? { tabIds } : { groupId, tabIds }))
    );
    return parsed.success ? parsed.data : undefined;
  };
  const liveTabGroupId = async (tabId: number): Promise<number | undefined> => {
    const { tabGroupOf } = api;
    if (tabGroupOf === undefined) {
      return undefined;
    }

    const groupId = await attempt(() => tabGroupOf(tabId));

    return groupId;
  };
  /**
   * Whether a recorded group still exists or still has one of the session's other tabs:
   * a rejected `tabs.group` must leave such a group id alone so the other tabs keep their reach.
   */
  const recordedGroupIsLive = async (
    session: SessionState,
    groupId: number,
    tabId: number
  ): Promise<boolean> => {
    const { get, tabGroupOf } = api;

    if (get !== undefined) {
      try {
        const group = await get(groupId);

        return group !== undefined && (group.id === undefined || group.id === groupId);
      } catch {
        return false;
      }
    }

    const otherTabs = session.tabs.filter(id => id !== tabId);

    if (tabGroupOf !== undefined) {
      for (const other of otherTabs) {
        // eslint-disable-next-line no-await-in-loop -- one live membership read per other tab, in order
        const liveGroupId = await attempt(() => tabGroupOf(other));

        if (liveGroupId === undefined || liveGroupId === groupId) {
          return true;
        }
      }

      return false;
    }

    return otherTabs.length > 0;
  };
  /**
   * Whether a group an adopted session still records is live in the browser. A
   * failed `tabGroups.update` can be transient, so the group or one of its tabs
   * has to confirm it before the id and its tabs are discarded.
   */
  const adoptedGroupIsLive = async (session: SessionState, groupId: number): Promise<boolean> => {
    const { get, tabGroupOf } = api;

    if (get !== undefined) {
      try {
        const group = await get(groupId);

        if (group !== undefined && (group.id === undefined || group.id === groupId)) {
          return true;
        }
      } catch {
        // The group lookup failed: tab membership can still confirm the group.
      }
    }

    if (tabGroupOf === undefined) {
      return false;
    }

    for (const tabId of session.tabs) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one live membership read per tab, in order
        if ((await tabGroupOf(tabId)) === groupId) {
          return true;
        }
      } catch {
        // A failed tab read does not confirm the group; try the next tab.
      }
    }

    return false;
  };
  const applyTabGroupChange = (tabId: number, groupId: number): void => {
    if (!restored) {
      if (
        !tabGroupChangesBeforeRestore.has(tabId) &&
        tabGroupChangesBeforeRestore.size >= RESTORE_BUFFER_LIMIT
      ) {
        restoreBufferOverflowed = true;
      } else {
        tabGroupChangesBeforeRestore.set(tabId, groupId);
      }
    }

    let changed = false;

    for (const session of sessions.values()) {
      if (session.tabs.includes(tabId) && (groupId < 0 || session.groupId !== groupId)) {
        session.tabs = session.tabs.filter(id => id !== tabId);
        changed = true;
      }
    }

    if (changed || !restored) {
      void persist();
    }
  };
  const finishGroupingTab = async (tabId: number, reconcile: boolean): Promise<void> => {
    const remaining = (groupingTabs.get(tabId) ?? 1) - 1;

    if (remaining > 0) {
      groupingTabs.set(tabId, remaining);
      return;
    }

    // Keep the tab marked as grouping while the deferred events are reconciled, so new events queue too.
    groupingTabs.set(tabId, 1);
    let pendingReconcile = reconcile;

    try {
      while (pendingReconcile || pendingGroupReconciles.has(tabId)) {
        pendingReconcile = false;
        const waiters = pendingGroupReconciles.get(tabId) ?? [];
        pendingGroupReconciles.delete(tabId);
        // eslint-disable-next-line no-await-in-loop -- one live membership read per deferred event batch
        const liveGroupId = await liveTabGroupId(tabId);

        if (liveGroupId !== undefined) {
          applyTabGroupChange(tabId, liveGroupId);
        }

        for (const resolve of waiters) {
          resolve();
        }
      }
    } finally {
      const remainingAfter = (groupingTabs.get(tabId) ?? 1) - 1;

      if (remainingAfter > 0) {
        groupingTabs.set(tabId, remainingAfter);
      } else {
        groupingTabs.delete(tabId);
      }
    }
  };
  const updateGroup = async (groupId: number, props: BrowserTabGroupUpdate): Promise<boolean> => {
    const { update } = api;
    if (update === undefined) {
      return false;
    }
    try {
      await update(groupId, props);
      return true;
    } catch (error) {
      console.warn('Browser tab group call failed:', error);
      return false;
    }
  };

  /**
   * The group a session's tabs are in right now. The recorded id is preferred,
   * but a group id can be missing (the first grouping never reported one) or
   * stale (Chrome recreated the group), and the tabs always know the truth.
   */
  const liveGroupId = async (tabs: readonly number[]): Promise<number | undefined> => {
    const { tabGroupOf } = api;
    if (tabGroupOf === undefined) {
      return undefined;
    }
    for (const tabId of tabs) {
      // eslint-disable-next-line no-await-in-loop -- one tab lookup per tab, in order
      const groupId = await attempt(() => tabGroupOf(tabId));
      if (groupId !== undefined && groupId >= 0) {
        return groupId;
      }
    }
    return undefined;
  };
  const activeTabId = async (): Promise<number | undefined> => {
    const { tabQuery } = api;
    if (tabQuery === undefined) {
      return undefined;
    }
    const parsed = activeTabInfosSchema.safeParse(
      await attempt(() => tabQuery({ active: true, lastFocusedWindow: true }))
    );
    if (!parsed.success) {
      return undefined;
    }
    return parsed.data.find(tab => tab.active === true)?.id ?? parsed.data[0]?.id;
  };

  const openSession = async (
    input: BrowserOpenSessionInput
  ): Promise<BrowserTabGroupOpenResult> => {
    const session = ensureSession(input.sessionHandle);
    session.ended = false;
    delete session.endedAt;
    session.title = input.title;
    await persist();
    // Chrome rejects an empty tabs.group, so the group is created with the first tab.
    return session.groupId === undefined ? {} : { groupId: session.groupId };
  };

  const closeSession = async ({ sessionHandle }: BrowserSessionRef): Promise<void> => {
    const session = sessions.get(sessionHandle);
    if (session === undefined) {
      return;
    }

    closing.add(sessionHandle);

    try {
      clock = now === undefined ? clock + 1 : Math.max(clock + 1, now());
      session.ended = true;
      session.endedAt = clock;
      pruneEnded();
      // Start the write without delaying the recorded-group update; await it before returning.
      let pendingWrite = persist();
      const props = {
        collapsed: true,
        color: BROWSER_TAB_GROUP_COLOR,
        title: browserTabGroupEndedTitle(),
      } as const;
      const groupId = session.groupId ?? (await liveGroupId(session.tabs));
      if (groupId === undefined) {
        await pendingWrite;
        return;
      }
      // The group outlives the session; its tab ids stay targetable only after adoption.
      if (session.groupId !== groupId) {
        session.groupId = groupId;
        pendingWrite = persist();
      }
      if (await updateGroup(groupId, props)) {
        await pendingWrite;
        return;
      }
      // A recorded id that no longer updates is stale: retry once with the group the tab is actually in.
      const recovered = await liveGroupId(session.tabs);
      if (recovered !== undefined && recovered !== groupId) {
        session.groupId = recovered;
        pendingWrite = persist();
        await updateGroup(recovered, props);
      }
      await pendingWrite;
    } finally {
      closing.delete(sessionHandle);
    }
  };

  /** Moves a tab into the session's group, creating and titling the group on first use. */
  const groupTab = async (session: SessionState, tabId: number): Promise<number | undefined> => {
    groupingTabs.set(tabId, (groupingTabs.get(tabId) ?? 0) + 1);
    let grouped = false;

    try {
      let groupId = await createGroup([tabId], session.groupId);

      // A recorded group the browser rejects may be gone: only replace it when no other recorded tab still uses it.
      if (
        groupId === undefined &&
        session.groupId !== undefined &&
        api.group !== undefined &&
        !(await recordedGroupIsLive(session, session.groupId, tabId))
      ) {
        // A fresh group holds only this tab: other recorded tabs were not in the recorded group.
        session.tabs = session.tabs.filter(id => id === tabId);
        const fresh = await createGroup([tabId]);

        if (fresh === undefined) {
          delete session.groupId;
        } else {
          groupId = fresh;
        }
      }

      if (groupId === undefined) {
        return session.groupId;
      }

      grouped = true;

      if (session.groupId !== groupId) {
        session.groupId = groupId;
        await updateGroup(groupId, {
          color: BROWSER_TAB_GROUP_COLOR,
          title: browserTabGroupTitle(session.title),
        });
      }

      return session.groupId;
    } finally {
      // A rejected `tabs.group` can leave the tab ungrouped without firing a change event of its own.
      await finishGroupingTab(tabId, !grouped && api.group !== undefined);
    }
  };

  /**
   * `/browser adopt`: the newest ended group becomes the calling session's group.
   * The ended handle is retired so the adopted tabs are the new session's reach
   * (D9), and a session that already owns tabs keeps them instead.
   */
  const adoptEnded = async ({
    sessionHandle,
  }: BrowserSessionRef): Promise<BrowserTabGroupAdoptResult> => {
    const ended = [...sessions.values()].filter(
      session => session.ended && !closing.has(session.sessionHandle)
    );
    const adopted = ended.reduce<SessionState | undefined>(
      (best, session) =>
        best === undefined || (session.endedAt ?? 0) > (best.endedAt ?? 0) ? session : best,
      ended[0]
    );
    const existing = sessions.get(sessionHandle);

    if (existing !== undefined && existing.tabs.length > 0) {
      return { kind: 'kept' };
    }
    if (adopted === undefined) {
      ensureSession(sessionHandle);
      await persist();
      return { kind: 'none' };
    }

    // The group outlives its session's handle: re-key it to the caller, or the caller could not reach a single tab in it.
    const adoptedHandle = adopted.sessionHandle;
    const adoptedEndedAt = adopted.endedAt ?? 0;
    sessions.delete(adoptedHandle);
    adopted.sessionHandle = sessionHandle;
    sessions.set(sessionHandle, adopted);
    adopted.ended = false;
    delete adopted.endedAt;
    if (persistence !== undefined) {
      rememberAdopted(adoptedHandle, adoptedEndedAt);
    }
    await persist();
    if (adopted.groupId === undefined) {
      return { kind: 'adopted' };
    }
    // `update` cannot clear a colour, so the collapsed state alone reports "live".
    const adoptedGroupId = adopted.groupId;
    const updated = await updateGroup(adoptedGroupId, {
      collapsed: false,
      title: browserTabGroupTitle(adopted.title),
    });

    if (!updated && api.update !== undefined) {
      // A rejected update can be transient: only forget the recorded group when the browser no longer
      // Reports it, and drop its tabs with it so they are not left reachable outside a group.
      if (await adoptedGroupIsLive(adopted, adoptedGroupId)) {
        return { groupId: adoptedGroupId, kind: 'adopted' };
      }

      const droppedTabs = adopted.tabs;

      delete adopted.groupId;
      adopted.tabs = [];
      await persist();
      return droppedTabs.length === 0
        ? { kind: 'adopted' }
        : { droppedTabs, kind: 'adopted', retiredSessionHandle: adoptedHandle };
    }

    return { groupId: adoptedGroupId, kind: 'adopted' };
  };

  const shareActiveTab = async (input: BrowserShareTabInput): Promise<BrowserShareTabResult> => {
    const session = sessions.get(input.sessionHandle);
    const resolved = input.tabId ?? (await activeTabId());
    if (resolved === undefined) {
      return { kind: 'no_tab' };
    }
    if (session === undefined) {
      return { kind: 'no_session' };
    }
    // `/browser share` names no tab: the user's active tab must not reach into another live session's group (D9).
    // A tab the runtime names itself (a session's new tab, a popup of its own tab) is the caller's already.
    const holder = input.tabId === undefined ? sessionForTab(resolved) : undefined;
    if (holder !== undefined && holder !== input.sessionHandle) {
      return { kind: 'held', tabId: resolved };
    }
    recordTab(session, resolved);
    if (api.group !== undefined) {
      await groupTab(session, resolved);
    }
    await persist();
    return session.groupId === undefined
      ? { kind: 'shared', tabId: resolved }
      : { groupId: session.groupId, kind: 'shared', tabId: resolved };
  };

  const tabsForSession = (sessionHandle: string): number[] => {
    const session = sessions.get(sessionHandle);
    // An ended session's tabs are not targetable until a new session adopts it.
    return session === undefined || session.ended ? [] : [...session.tabs];
  };
  const sessionForTab = (tabId: number): string | undefined =>
    [...sessions.values()].find(session => !session.ended && session.tabs.includes(tabId))
      ?.sessionHandle;
  const isTabAllowed = (sessionHandle: string, tabId: number): boolean =>
    tabsForSession(sessionHandle).includes(tabId);
  const listSessions = (): BrowserTabGroupSessionSummary[] => {
    const summaries: BrowserTabGroupSessionSummary[] = [];
    for (const session of sessions.values()) {
      summaries.push({
        ended: session.ended,
        ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
        sessionHandle: session.sessionHandle,
        tabs: [...session.tabs],
        title: session.title,
      });
    }
    return summaries;
  };
  const noteTabRemoved = (tabId: number): void => {
    if (!restored) {
      if (!removedBeforeRestore.has(tabId) && removedBeforeRestore.size >= RESTORE_BUFFER_LIMIT) {
        restoreBufferOverflowed = true;
      } else {
        removedBeforeRestore.add(tabId);
      }
    }

    let changed = false;

    for (const session of sessions.values()) {
      if (session.tabs.includes(tabId)) {
        session.tabs = session.tabs.filter(id => id !== tabId);
        changed = true;
      }
    }

    if (changed) {
      void persist();
    }
  };
  const noteTabGroupChanged = (tabId: number, groupId: number): undefined | Promise<void> => {
    if ((groupingTabs.get(tabId) ?? 0) > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const waiters = pendingGroupReconciles.get(tabId) ?? [];

      waiters.push(() => {
        resolve();
      });
      pendingGroupReconciles.set(tabId, waiters);

      return promise;
    }

    applyTabGroupChange(tabId, groupId);
    return undefined;
  };
  const noteGroupRemoved = (groupId: number): void => {
    if (!restored) {
      if (
        !removedGroupsBeforeRestore.has(groupId) &&
        removedGroupsBeforeRestore.size >= RESTORE_BUFFER_LIMIT
      ) {
        restoreBufferOverflowed = true;
      } else {
        removedGroupsBeforeRestore.add(groupId);
      }
    }

    let changed = false;

    for (const session of sessions.values()) {
      if (session.groupId === groupId) {
        delete session.groupId;
        session.tabs = [];
        changed = true;
      }
    }

    if (changed || !restored) {
      void persist();
    }
  };
  const noteTabAdded = (tabId: number, groupId?: number): void => {
    const session =
      groupId === undefined
        ? undefined
        : [...sessions.values()].find(
            candidate => !candidate.ended && candidate.groupId === groupId
          );
    // An ended session's group still exists, but it must not swallow new tabs.
    if (session !== undefined && recordTab(session, tabId)) {
      void persist();
    }
  };

  const takeDroppedRestoredTabs = (): BrowserDroppedRestoredTab[] => {
    const tabs = [...droppedTabsAfterRestore].map(([tabId, sessionHandles]) => ({
      sessionHandles: [...sessionHandles],
      tabId,
    }));

    droppedTabsAfterRestore.clear();
    return tabs;
  };

  // The read starts with the controller, so only tabs closed while it runs need remembering.
  void restore();

  return {
    adoptEnded,
    closeSession,
    isTabAllowed,
    listSessions,
    noteGroupRemoved,
    noteTabAdded,
    noteTabGroupChanged,
    noteTabRemoved,
    openSession,
    restore,
    sessionForTab,
    shareActiveTab,
    tabsForSession,
    takeDroppedRestoredTabs,
  };
};
