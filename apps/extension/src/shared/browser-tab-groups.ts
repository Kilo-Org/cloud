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
  /** `tabGroups.onRemoved`: a whole Kilo group was dissolved or closed. */
  readonly onRemoved?: {
    readonly addListener: (listener: (group: BrowserTabGroupInfo) => void) => void;
    readonly removeListener?: (listener: (group: BrowserTabGroupInfo) => void) => void;
  };
  readonly get?: (groupId: number) => MaybeAsync<BrowserTabGroupInfo | undefined>;
  /** `tabs.get(tabId).groupId`: the live group a tab is in, `-1` or undefined when ungrouped. */
  readonly tabGroupOf?: (tabId: number) => MaybeAsync<number | undefined>;
  /** `tabs.query`: resolves the active tab when a share names none. */
  readonly tabQuery?: (query: BrowserTabQuery) => MaybeAsync<readonly BrowserActiveTabInfo[]>;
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
export interface BrowserShareTabsInput extends BrowserSessionRef {
  readonly tabIds: readonly number[];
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
/** `adoptEnded`'s outcome: `kept` is a session that already owns tabs, `none` means nothing had ended. */
export type BrowserTabGroupAdoptResult =
  | { readonly groupId?: number | undefined; readonly kind: 'adopted' }
  | { readonly kind: 'kept' }
  | { readonly kind: 'none' };

export interface BrowserTabGroupController {
  readonly adoptEnded: (input: BrowserSessionRef) => Promise<BrowserTabGroupAdoptResult>;
  readonly closeSession: (input: BrowserSessionRef) => Promise<void>;
  readonly isTabAllowed: (sessionHandle: string, tabId: number) => boolean;
  readonly listSessions: () => BrowserTabGroupSessionSummary[];
  readonly noteTabAdded: (tabId: number, groupId?: number) => void;
  readonly noteTabGroupRemoved: (groupId: number) => void;
  readonly noteTabGroupUpdated: (tabId: number, groupId: number) => void;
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
  readonly sessionForTab: (tabId: number) => string | undefined;
  readonly shareActiveTab: (input: BrowserShareTabInput) => Promise<BrowserShareTabResult>;
  /**
   * Shares several tabs of one session in order, persisting the resulting
   * session state once after the grouping work. A tab removed or revoked while
   * an earlier grouping call is pending is not added back.
   */
  readonly shareTabs?: (input: BrowserShareTabsInput) => Promise<readonly BrowserShareTabResult[]>;
  readonly tabsForSession: (sessionHandle: string) => number[];
}

/** Ended groups kept for `/browser adopt`; every conversation leaves one. */
export const ENDED_SESSION_LIMIT = 64;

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

interface ShareBatch {
  readonly revokedTabs: Set<number>;
  readonly sessionHandle: string;
  stopped: boolean;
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
  /* Group updates observed while storage is read: a stored session must not resurrect a tab that left its group. */
  const updatedBeforeRestore = new Map<number, Set<number>>();
  /* Groups dissolved while storage is read: a stored session must not resurrect their tabs or stale ids. */
  const removedGroupsBeforeRestore = new Set<number>();
  /* A write is owed; a burst of changes writes only the newest state. */
  let dirty = false;
  let writing = false;
  let writingPromise: Promise<void> = Promise.resolve();
  /* Ended handles adopted into a live session, with their ended order; the next write retires their canonical rows. */
  const pendingAdopted = new Map<string, number>();
  /* Handles whose close is still updating the browser group, so adoption waits for it. */
  const closing = new Set<string>();
  /* Share batches awaiting browser grouping, so removals during grouping are not added back. */
  const shareBatches = new Set<ShareBatch>();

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

  const merge = (stored: readonly PersistedTabGroupSession[]): void => {
    let changed = false;

    for (const entry of stored) {
      // A session this worker already changed is newer than anything an earlier worker stored.
      if (!sessions.has(entry.sessionHandle)) {
        let { groupId } = entry;
        let tabs = entry.tabs.filter(tabId => !removedBeforeRestore.has(tabId));

        if (tabs.length !== entry.tabs.length) {
          changed = true;
        }

        if (groupId !== undefined && removedGroupsBeforeRestore.has(groupId)) {
          groupId = undefined;

          if (tabs.length > 0) {
            tabs = [];
          }

          changed = true;
        } else if (groupId !== undefined) {
          const kept = tabs.filter(tabId => {
            const observed = updatedBeforeRestore.get(tabId);

            return observed === undefined || [...observed].every(id => id === groupId);
          });

          if (kept.length !== tabs.length) {
            tabs = kept;
            changed = true;
          }
        }

        sessions.set(entry.sessionHandle, {
          ended: entry.ended,
          ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
          ...(groupId === undefined ? {} : { groupId }),
          sessionHandle: entry.sessionHandle,
          tabs,
          title: entry.title,
        });
        clock = Math.max(clock, entry.endedAt ?? 0);
      }
    }

    if (changed) {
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
      updatedBeforeRestore.clear();
      removedGroupsBeforeRestore.clear();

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
  const isMissingGroupError = (message: string): boolean =>
    /no group with id|invalid group id|group .*not found/i.test(message);

  const createGroup = async (
    tabIds: number[],
    groupId?: number
  ): Promise<{ readonly groupId: number | undefined; readonly message?: string }> => {
    const { group } = api;
    if (group === undefined) {
      return { groupId: undefined };
    }
    try {
      const parsed = tabGroupIdSchema.safeParse(
        await group(groupId === undefined ? { tabIds } : { groupId, tabIds })
      );
      return parsed.success ? { groupId: parsed.data } : { groupId: undefined };
    } catch (error) {
      console.warn('Browser tab group call failed:', error);
      return {
        groupId: undefined,
        message: error instanceof Error ? error.message : '',
      };
    }
  };

  /**
   * Whether the recorded group is confirmed gone. A lookup decides when the browser can answer it;
   * otherwise only a missing-group error is proof that the recorded id is stale rather than a transient failure.
   */
  const recordedGroupGone = async (groupId: number, message: string): Promise<boolean> => {
    const { get, queryGroup } = api;
    if (get !== undefined) {
      try {
        return (await get(groupId)) === undefined;
      } catch (readError) {
        if (readError instanceof Error && isMissingGroupError(readError.message)) {
          return true;
        }
      }
    } else if (queryGroup !== undefined) {
      try {
        const found = await queryGroup(groupId);

        return found.length === 0;
      } catch (readError) {
        if (readError instanceof Error && isMissingGroupError(readError.message)) {
          return true;
        }
      }
    }
    return get === undefined && queryGroup === undefined && isMissingGroupError(message);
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

    for (const batch of shareBatches) {
      if (batch.sessionHandle === sessionHandle) {
        batch.stopped = true;
      }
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
    const recorded = session.groupId;
    const created = await createGroup([tabId], recorded);
    let { groupId } = created;

    // Only a confirmed dissolved group is stale: a transient failure keeps the recorded id and does not retry.
    if (
      groupId === undefined &&
      recorded !== undefined &&
      created.message !== undefined &&
      (await recordedGroupGone(recorded, created.message))
    ) {
      session.groupId = undefined;
      const retried = await createGroup([tabId]);

      ({ groupId } = retried);
    }

    if (groupId === undefined) {
      return session.groupId;
    }

    if (session.groupId !== groupId) {
      session.groupId = groupId;
      await updateGroup(groupId, {
        color: BROWSER_TAB_GROUP_COLOR,
        title: browserTabGroupTitle(session.title),
      });
    }

    return session.groupId;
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
    await updateGroup(adopted.groupId, {
      collapsed: false,
      title: browserTabGroupTitle(adopted.title),
    });
    return { groupId: adopted.groupId, kind: 'adopted' };
  };

  const shareTab = async (
    session: SessionState,
    input: BrowserShareTabInput,
    resolved: number
  ): Promise<BrowserShareTabResult> => {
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
    return session.groupId === undefined
      ? { kind: 'shared', tabId: resolved }
      : { groupId: session.groupId, kind: 'shared', tabId: resolved };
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
    const result = await shareTab(session, input, resolved);
    await persist();
    return result;
  };

  const shareTabs = async (
    input: BrowserShareTabsInput
  ): Promise<readonly BrowserShareTabResult[]> => {
    const initial = sessions.get(input.sessionHandle);
    if (initial === undefined) {
      return input.tabIds.map(() => ({ kind: 'no_session' }));
    }

    const initiallyOwned = new Set(initial.tabs);
    const batch: ShareBatch = {
      revokedTabs: new Set(),
      sessionHandle: input.sessionHandle,
      stopped: false,
    };
    const results: BrowserShareTabResult[] = [];

    shareBatches.add(batch);
    try {
      for (const tabId of input.tabIds) {
        const session = sessions.get(input.sessionHandle);

        if (
          batch.stopped ||
          batch.revokedTabs.has(tabId) ||
          session === undefined ||
          session.ended
        ) {
          results.push({ kind: 'no_session' });
          continue;
        }

        // An owned tab removed while an earlier tab grouped stays removed rather than being added back.
        if (initiallyOwned.has(tabId) && !session.tabs.includes(tabId)) {
          results.push({ kind: 'no_session' });
          continue;
        }

        // A new tab another live session took while grouping stays with that session.
        if (!initiallyOwned.has(tabId)) {
          const holder = sessionForTab(tabId);

          if (holder !== undefined && holder !== input.sessionHandle) {
            results.push({ kind: 'held', tabId });
            continue;
          }
        }

        // eslint-disable-next-line no-await-in-loop -- grouping one tab per call, order matters for the first group
        const result = await shareTab(
          session,
          { sessionHandle: input.sessionHandle, tabId },
          tabId
        );
        results.push(result);
      }

      if (results.some(result => result.kind === 'shared')) {
        await persist();
      }
    } finally {
      shareBatches.delete(batch);
    }

    return results;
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
  const noteTabGroupUpdated = (tabId: number, groupId: number): void => {
    if (!restored) {
      const observed = updatedBeforeRestore.get(tabId) ?? new Set<number>();

      observed.add(groupId);
      updatedBeforeRestore.set(tabId, observed);
    }

    let changed = false;

    for (const session of sessions.values()) {
      if (
        session.groupId !== undefined &&
        session.groupId !== groupId &&
        session.tabs.includes(tabId)
      ) {
        session.tabs = session.tabs.filter(id => id !== tabId);
        changed = true;

        for (const batch of shareBatches) {
          if (batch.sessionHandle === session.sessionHandle) {
            batch.revokedTabs.add(tabId);
          }
        }
      }
    }

    if (changed) {
      void persist();
    }
  };
  const noteTabGroupRemoved = (groupId: number): void => {
    if (!restored) {
      removedGroupsBeforeRestore.add(groupId);
    }

    let changed = false;

    for (const session of sessions.values()) {
      if (session.groupId === groupId) {
        if (session.tabs.length > 0) {
          session.tabs = [];
        }

        delete session.groupId;
        changed = true;

        for (const batch of shareBatches) {
          if (batch.sessionHandle === session.sessionHandle) {
            batch.stopped = true;
          }
        }
      }
    }

    if (changed) {
      void persist();
    }
  };
  const noteTabRemoved = (tabId: number): void => {
    if (!restored) {
      removedBeforeRestore.add(tabId);
    }

    for (const batch of shareBatches) {
      batch.revokedTabs.add(tabId);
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

  // The read starts with the controller, so only tabs closed while it runs need remembering.
  void restore();

  return {
    adoptEnded,
    closeSession,
    isTabAllowed,
    listSessions,
    noteTabAdded,
    noteTabGroupRemoved,
    noteTabGroupUpdated,
    noteTabRemoved,
    openSession,
    restore,
    sessionForTab,
    shareActiveTab,
    shareTabs,
    tabsForSession,
  };
};
