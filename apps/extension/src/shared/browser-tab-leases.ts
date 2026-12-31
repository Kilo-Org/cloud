/* eslint-disable max-lines -- the lease table, its queue and its storage adapter share one contract (D10); splitting them would scatter the one-owner-per-tab invariant. */
import { z } from 'zod';
import { browserCallerKey, browserCallerSchema } from './browser-caller';
import type { BrowserCaller } from './browser-caller';

/**
 * How long a caller that may not take a tab over — an agent or a workflow run —
 * waits for a tab someone else holds before `tab_busy`. A panel does not wait
 * out a free tab owned by a live agent session or a tab held by an agent: it
 * returns `needs_take_over` immediately and asks the user for confirmation. A panel
 * queued behind another panel or a workflow run waits without a timeout until
 * the tab is released, closed, or the wait is aborted.
 */
export const AGENT_TAB_WAIT_MS = 30_000;

export const TAB_LEASES_STORAGE_KEY = 'session:kiloBrowserTabLeases';

export interface TabLeaseHolder {
  readonly caller: BrowserCaller;
  readonly key: string;
  readonly title?: string;
}

/**
 * The live agent session whose tab group holds a tab. The tab is that session's
 * between its calls too (D10): a panel needs the confirmation before it acts on
 * it, lease or no lease. An ended session's group holds nothing.
 */
export interface TabSessionOwner {
  readonly sessionHandle: string;
  readonly title?: string;
}

/**
 * - `granted`: the caller owns the tab now. `takeover` names the agent it took
 *   the tab from, whose in-flight call the runtime ends with `tab_taken`.
 * - `busy`: the wait ran out (`tab_busy`). Non-panel callers (agents and
 *   workflow runs) time out after `AGENT_TAB_WAIT_MS`; a dropped queue slot
 *   for a disposed caller or an aborted wait also lands here, and so does a
 *   workflow run on a tab that a live session owns, whoever holds it.
 * - `needs_take_over`: a panel asked for a tab an agent holds or a live
 *   session owns. The panel must show its confirmation and ask again with
 *   `takeOver`.
 * - `taken`: a panel took this agent's tab between its calls. The agent's
 *   first call after that gets `tab_taken` once, so it re-reads the page.
 */
export type TabLeaseResult =
  | { readonly kind: 'granted'; readonly takeover?: TabLeaseHolder }
  | { readonly kind: 'busy' }
  | { readonly kind: 'needs_take_over'; readonly owner: TabSessionOwner }
  | { readonly kind: 'taken' };

export interface TabLeaseAcquireOptions {
  /** Reads the tab's live session owner after persisted leases load, and again only when a queued workflow run reaches the front of the queue: a session can get the tab meanwhile. */
  readonly currentOwner?: (() => TabSessionOwner | undefined) | undefined;
  /** The live agent session whose group holds the tab, if any. `currentOwner` replaces it when given. */
  readonly owner?: TabSessionOwner | undefined;
  readonly signal?: AbortSignal | undefined;
  /** A panel passes this only after its take-over confirmation. */
  readonly takeOver?: boolean;
  /** Display name for the holder, shown in another panel's take-over prompt. */
  readonly title?: string;
}

export interface TabLeasePersistence {
  /** `undefined` when storage held nothing usable: the tab is free. */
  readonly read: () => Promise<PersistedTabLeases | undefined>;
  readonly write: (leases: PersistedTabLeases) => Promise<void>;
}

export interface TabLeaseRegistry {
  readonly acquire: (
    tabId: number,
    caller: BrowserCaller,
    options?: TabLeaseAcquireOptions
  ) => Promise<TabLeaseResult>;
  /** Waits until every pending persistence write has landed. */
  readonly flush: () => Promise<void>;
  readonly holder: (tabId: number) => TabLeaseHolder | undefined;
  readonly release: (tabId: number, caller: BrowserCaller) => void;
  /** Releases every tab the caller holds and drops its queued waits; returns how many leases it freed. */
  readonly releaseCaller: (caller: BrowserCaller) => number;
  /** Drops one session's hold and queued waits on one tab, including a stored lease not loaded yet. */
  readonly releaseSessionTab: (sessionHandle: string, tabId: number) => void;
  /** Tab closed: the lease and its whole queue go away. */
  readonly releaseTab: (tabId: number) => void;
}

const persistedTabLeaseSchema = z.object({
  caller: browserCallerSchema,
  tabId: z.number(),
  title: z.string().optional(),
});
const persistedTabLeasesSchema = z.object({
  leases: z.array(persistedTabLeaseSchema),
  /** The sessions whose next call on a tab owes `tab_taken` (a take-over between their calls). */
  owedTaken: z.array(z.object({ sessionHandle: z.string(), tabId: z.number() })),
});

export type PersistedTabLease = z.infer<typeof persistedTabLeaseSchema>;
export type PersistedTabLeases = z.infer<typeof persistedTabLeasesSchema>;

interface QueuedWaiter {
  readonly caller: BrowserCaller;
  readonly currentOwner: TabLeaseAcquireOptions['currentOwner'];
  readonly key: string;
  readonly title?: string;
  readonly resolve: (result: TabLeaseResult) => void;
  detachAbort?: (() => void) | undefined;
  timer?: ReturnType<typeof setTimeout>;
}

/** A settled waiter fires nothing again: its timeout is cancelled and its abort listener detached. */
const settleWaiter = (waiter: QueuedWaiter): void => {
  clearTimeout(waiter.timer);
  waiter.detachAbort?.();
  waiter.detachAbort = undefined;
};

/**
 * The tab lease table: one owner per tab, a FIFO queue of waiting callers, and
 * the one asymmetry the design fixes (D10) — a panel may take a tab from an
 * agent after a confirmation, and an agent never takes a tab from anyone.
 *
 * Holders and owed `tab_taken` errors persist. Waiters belong to live message calls and cannot outlive
 * the service worker that received them.
 */
export const createTabLeaseRegistry = ({
  persistence,
}: {
  readonly persistence?: TabLeasePersistence | undefined;
}): TabLeaseRegistry => {
  const holders = new Map<number, TabLeaseHolder>();
  const queues = new Map<number, QueuedWaiter[]>();
  let loadPromise: Promise<void> | undefined = undefined;
  /*
   * Releases that land before the initial storage read finishes. They can see an
   * empty holders map — the read has not started yet, or is in flight — so the
   * stored copy must not be re-inserted afterwards: a closed tab or a disposed
   * caller would come back as a phantom owner, or a disposed session as owing
   * `tab_taken`.
   */
  const releasedWhileLoading = {
    callers: new Set<string>(),
    sessions: new Set<string>(),
    tabs: new Set<number>(),
  };
  /*
   * Session tabs released before the stored leases were read: `noteReleased` only filters by caller key and tab,
   * while a session release names no controller id, so the pair is remembered until the read finishes.
   */
  const releasedSessionTabsWhileLoading = new Map<string, Set<number>>();
  let leasesLoaded = false;
  // The newest snapshot not yet written; a burst of lease changes writes only the last one.
  let pendingSnapshot: PersistedTabLeases | undefined = undefined;
  let writeChain: Promise<void> = Promise.resolve();
  let draining = false;
  /*
   * Tabs a panel took from a live session between its calls, and the session
   * whose next call owes `tab_taken`. Persisted with the leases: an idle worker
   * is evicted well inside a model's gap between calls.
   */
  const takenBetweenCalls = new Map<number, string>();

  const snapshotLeases = (): PersistedTabLeases => {
    const leases: PersistedTabLease[] = [];

    for (const [tabId, holder] of holders) {
      leases.push({
        caller: holder.caller,
        tabId,
        ...(holder.title === undefined ? {} : { title: holder.title }),
      });
    }

    return {
      leases,
      owedTaken: [...takenBetweenCalls].map(([tabId, sessionHandle]) => ({ sessionHandle, tabId })),
    };
  };

  const writePending = async (store: TabLeasePersistence): Promise<void> => {
    const snapshot = pendingSnapshot;
    pendingSnapshot = undefined;

    // Cleared in the same turn as the empty check: a change landing after it starts its own write instead of being dropped.
    if (snapshot === undefined) {
      draining = false;
      return;
    }

    try {
      await store.write(snapshot);
    } catch (error) {
      console.warn('Failed to persist browser tab leases:', error);
    }

    // Leases changed while the write was in flight: write the newest snapshot too.
    await writePending(store);
  };

  const startWrite = (store: TabLeasePersistence): Promise<void> => {
    draining = true;

    return writePending(store);
  };

  const persist = (): void => {
    if (persistence === undefined) {
      return;
    }

    pendingSnapshot = snapshotLeases();

    if (!draining) {
      writeChain = startWrite(persistence);
    }
  };

  const readStored = async (
    store: TabLeasePersistence
  ): Promise<PersistedTabLeases | undefined> => {
    try {
      return await store.read();
    } catch (error) {
      console.warn('Failed to read browser tab leases:', error);
      return undefined;
    }
  };

  const load = async (store: TabLeasePersistence): Promise<void> => {
    const stored = await readStored(store);

    if (stored === undefined) {
      return;
    }

    let droppedStored = false;

    for (const lease of stored.leases) {
      const releasedSessionTab =
        lease.caller.kind === 'agent' &&
        releasedSessionTabsWhileLoading.get(lease.caller.sessionHandle)?.has(lease.tabId) === true;
      const releasedWhileReading =
        releasedWhileLoading.tabs.has(lease.tabId) ||
        releasedWhileLoading.callers.has(browserCallerKey(lease.caller));

      if (releasedSessionTab || releasedWhileReading) {
        droppedStored = true;
      }

      // A live waiter already claimed the tab in this service worker; the persisted copy is stale.
      // So is a lease a close or a dispose released while this read was in flight.
      if (!holders.has(lease.tabId) && !releasedWhileReading && !releasedSessionTab) {
        holders.set(lease.tabId, {
          caller: lease.caller,
          key: browserCallerKey(lease.caller),
          ...(lease.title === undefined ? {} : { title: lease.title }),
        });
      }
    }

    for (const { sessionHandle, tabId } of stored.owedTaken) {
      const releasedSessionTab =
        releasedSessionTabsWhileLoading.get(sessionHandle)?.has(tabId) === true;
      const releasedWhileReading =
        releasedWhileLoading.tabs.has(tabId) || releasedWhileLoading.sessions.has(sessionHandle);

      if (releasedSessionTab || releasedWhileReading) {
        droppedStored = true;
      }

      if (!releasedWhileReading && !releasedSessionTab) {
        takenBetweenCalls.set(tabId, sessionHandle);
      }
    }

    if (droppedStored) {
      persist();
      await writeChain;
    }
  };

  /** `undefined` when leases are already in memory: the caller must not yield before it queues. */
  const ready = (): Promise<void> | undefined => {
    if (persistence === undefined) {
      return undefined;
    }

    loadPromise ??= (async () => {
      try {
        await load(persistence);
      } finally {
        leasesLoaded = true;
        releasedWhileLoading.callers.clear();
        releasedWhileLoading.sessions.clear();
        releasedWhileLoading.tabs.clear();
        releasedSessionTabsWhileLoading.clear();
      }
    })();

    return loadPromise;
  };

  /**
   * Remembers a release that arrived before the persisted leases were read (see
   * `releasedWhileLoading`). The caller key, a disposed agent session and the tab
   * are remembered until the read finishes, so a release that is a fresh worker's
   * first lease operation is not undone by the stored copy.
   */
  const noteReleased = ({
    key,
    sessionHandle,
    tabId,
  }: {
    key?: string;
    sessionHandle?: string;
    tabId?: number;
  }): void => {
    if (leasesLoaded || persistence === undefined) {
      return;
    }

    if (key !== undefined) {
      releasedWhileLoading.callers.add(key);
    }

    if (sessionHandle !== undefined) {
      releasedWhileLoading.sessions.add(sessionHandle);
    }

    if (tabId !== undefined) {
      releasedWhileLoading.tabs.add(tabId);
    }
  };

  const queueFor = (tabId: number): QueuedWaiter[] => {
    const existing = queues.get(tabId);

    if (existing !== undefined) {
      return existing;
    }

    const created: QueuedWaiter[] = [];
    queues.set(tabId, created);
    return created;
  };

  const grantNext = (tabId: number): void => {
    const queue = queues.get(tabId);

    if (queue === undefined) {
      return;
    }

    for (let waiter = queue.shift(); waiter !== undefined; waiter = queue.shift()) {
      settleWaiter(waiter);

      if (waiter.caller.kind !== 'workflow' || waiter.currentOwner?.() === undefined) {
        grant(tabId, waiter.caller, waiter.title);
        waiter.resolve({ kind: 'granted' });
        return;
      }

      waiter.resolve({ kind: 'busy' });
    }

    queues.delete(tabId);
  };

  /** A session that holds the tab owes no `tab_taken` for it: whichever of its calls got the tab drives it from here. */
  const grant = (tabId: number, caller: BrowserCaller, title?: string): void => {
    holders.set(tabId, {
      caller,
      key: browserCallerKey(caller),
      ...(title === undefined ? {} : { title }),
    });

    if (caller.kind === 'agent' && takenBetweenCalls.get(tabId) === caller.sessionHandle) {
      takenBetweenCalls.delete(tabId);
    }
  };

  const removeQueued = (tabId: number, predicate: (waiter: QueuedWaiter) => boolean): void => {
    const queue = queues.get(tabId);

    if (queue === undefined) {
      return;
    }

    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const waiter = queue[index];

      if (waiter !== undefined && predicate(waiter)) {
        queue.splice(index, 1);
        settleWaiter(waiter);
        waiter.resolve({ kind: 'busy' });
      }
    }

    if (queue.length === 0) {
      queues.delete(tabId);
    }
  };

  /**
   * A caller that may not take a tab over waits a bounded window. The timed-out
   * waiter leaves the queue like every other settle path: a later release must
   * not hand the tab to a caller that already got `tab_busy`, which no one would
   * ever release.
   */
  const waitForCallerTimeout = (tabId: number, waiter: QueuedWaiter): void => {
    waiter.timer = setTimeout(() => {
      removeQueued(tabId, candidate => candidate === waiter);
    }, AGENT_TAB_WAIT_MS);
  };

  const release = (tabId: number, caller: BrowserCaller): void => {
    const holder = holders.get(tabId);
    const key = browserCallerKey(caller);

    /*
     * The caller's stored leases must not come back either way: a handover asks this
     * caller to drop the tab, and after a restart the stored copy is the only record
     * of it. The tab itself is only free when this caller really held it — otherwise
     * the stored lease belongs to another caller and must survive the read.
     */
    noteReleased({ key, ...(holder?.key === key ? { tabId } : {}) });

    if (!leasesLoaded && persistence !== undefined) {
      void ready();
    }

    if (holder === undefined || holder.key !== key) {
      return;
    }

    holders.delete(tabId);
    grantNext(tabId);
    persist();
  };

  const acquire = async (
    tabId: number,
    caller: BrowserCaller,
    options?: TabLeaseAcquireOptions
  ): Promise<TabLeaseResult> => {
    const signal = options?.signal;
    // Read through a call: the signal can also fire while the persisted leases load.
    const callerGone = (): boolean => signal?.aborted === true;

    // An aborted caller owns nothing: it must not take a lease it will never release.
    if (callerGone()) {
      return { kind: 'busy' };
    }

    const pending = ready();

    if (pending !== undefined) {
      await pending;

      if (callerGone()) {
        return { kind: 'busy' };
      }
    }

    const key = browserCallerKey(caller);
    const owner = options?.currentOwner === undefined ? options?.owner : options.currentOwner();

    // Only a call that names its own session as the owner is the session's next call; a step's inner acquire is not.
    if (
      caller.kind === 'agent' &&
      owner?.sessionHandle === caller.sessionHandle &&
      takenBetweenCalls.get(tabId) === caller.sessionHandle
    ) {
      takenBetweenCalls.delete(tabId);
      persist();
      return { kind: 'taken' };
    }

    const holder = holders.get(tabId);

    // The owner asking again keeps its lease; calls are serialized separately.
    if (holder?.key === key) {
      return { kind: 'granted' };
    }

    // A workflow run has nobody to ask for the take-over: only a panel that already holds the tab can hand it over.
    if (caller.kind === 'workflow' && owner !== undefined) {
      return { kind: 'busy' };
    }

    if (holder === undefined) {
      if (caller.kind === 'panel' && owner !== undefined) {
        if (options?.takeOver !== true) {
          return { kind: 'needs_take_over', owner };
        }

        // No call of the session is in flight to end, so its next call is the one that learns the page moved on.
        takenBetweenCalls.set(tabId, owner.sessionHandle);
      }

      grant(tabId, caller, options?.title);
      persist();
      return { kind: 'granted' };
    }

    if (caller.kind === 'panel' && holder.caller.kind === 'agent') {
      // The session holding the lease is the one the card asks about, whichever group the tab sits in now.
      if (options?.takeOver !== true) {
        return {
          kind: 'needs_take_over',
          owner:
            owner?.sessionHandle === holder.caller.sessionHandle
              ? owner
              : {
                  sessionHandle: holder.caller.sessionHandle,
                  ...(holder.title === undefined ? {} : { title: holder.title }),
                },
        };
      }

      grant(tabId, caller, options.title);
      persist();
      return { kind: 'granted', takeover: holder };
    }

    const { promise, resolve } = Promise.withResolvers<TabLeaseResult>();
    const waiter: QueuedWaiter = {
      caller,
      currentOwner: options?.currentOwner,
      key,
      resolve,
      ...(options?.title === undefined ? {} : { title: options.title }),
    };

    queueFor(tabId).push(waiter);

    // Only a panel may take a tab over, so only a panel may queue without a bound, waiting behind another panel or workflow run until released, closed, or aborted. Take-over confirmation happens before queuing (acquire returns `needs_take_over`).
    if (caller.kind !== 'panel') {
      waitForCallerTimeout(tabId, waiter);
    }

    if (signal !== undefined) {
      const onAbort = (): void => {
        removeQueued(tabId, candidate => candidate === waiter);
      };

      // Detached when the waiter settles: a long-lived turn controller must not accumulate listeners.
      waiter.detachAbort = () => {
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort);
    }

    return promise;
  };

  const releaseSessionTab = (sessionHandle: string, tabId: number): void => {
    if (!leasesLoaded && persistence !== undefined) {
      const tabs = releasedSessionTabsWhileLoading.get(sessionHandle) ?? new Set<number>();

      tabs.add(tabId);
      releasedSessionTabsWhileLoading.set(sessionHandle, tabs);
      void ready();
    }

    removeQueued(
      tabId,
      waiter => waiter.caller.kind === 'agent' && waiter.caller.sessionHandle === sessionHandle
    );

    let changed = false;

    if (takenBetweenCalls.get(tabId) === sessionHandle) {
      takenBetweenCalls.delete(tabId);
      changed = true;
    }

    const holder = holders.get(tabId);

    if (holder?.caller.kind === 'agent' && holder.caller.sessionHandle === sessionHandle) {
      release(tabId, holder.caller);
      return;
    }

    if (changed) {
      persist();
    }
  };

  const releaseCaller = (caller: BrowserCaller): number => {
    const key = browserCallerKey(caller);
    let released = 0;
    let changed = false;

    noteReleased({
      key,
      ...(caller.kind === 'agent' ? { sessionHandle: caller.sessionHandle } : {}),
    });

    // Start the read now so a release from a fresh worker cleans the stored copy.
    // Otherwise a stop before the next acquire would resurrect it.
    if (!leasesLoaded && persistence !== undefined) {
      void ready();
    }

    if (caller.kind === 'agent') {
      for (const [tabId, sessionHandle] of takenBetweenCalls) {
        if (sessionHandle === caller.sessionHandle) {
          takenBetweenCalls.delete(tabId);
          changed = true;
        }
      }
    }

    for (const [tabId, holder] of holders) {
      if (holder.key === key) {
        holders.delete(tabId);
        released += 1;
        changed = true;
        grantNext(tabId);
      }
    }

    if (changed) {
      persist();
    }

    for (const tabId of queues.keys()) {
      removeQueued(tabId, waiter => waiter.key === key);
    }

    return released;
  };

  const releaseTab = (tabId: number): void => {
    const holder = holders.get(tabId);

    noteReleased({ tabId });

    if (!leasesLoaded && persistence !== undefined) {
      void ready();
    }

    const owedDropped = takenBetweenCalls.delete(tabId);

    if (holder !== undefined) {
      holders.delete(tabId);
    }

    if (holder !== undefined || owedDropped) {
      persist();
    }

    removeQueued(tabId, () => true);
  };

  return {
    acquire,
    flush: async () => {
      await loadPromise;
      await writeChain;
    },
    holder: tabId => holders.get(tabId),
    release,
    releaseCaller,
    releaseSessionTab,
    releaseTab,
  };
};

/**
 * Leases survive a service-worker restart in `storage.session`: a restart must
 * not hand an agent's tab to the side panel without the confirmation, must not
 * let two owners believe they hold the same tab, and must not forget a
 * session's owed `tab_taken`.
 */
export const createStorageSessionLeasePersistence = (storageArea: {
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- storage hands back whatever an earlier write left; `read` parses it with the lease schema.
  readonly getItem: (key: typeof TAB_LEASES_STORAGE_KEY) => unknown;
  readonly setItem: (
    key: typeof TAB_LEASES_STORAGE_KEY,
    value: PersistedTabLeases
  ) => Promise<void> | void;
}): TabLeasePersistence => ({
  read: async () => {
    const parsed = persistedTabLeasesSchema.safeParse(
      await storageArea.getItem(TAB_LEASES_STORAGE_KEY)
    );

    return parsed.success ? parsed.data : undefined;
  },
  write: async snapshot => {
    await storageArea.setItem(TAB_LEASES_STORAGE_KEY, snapshot);
  },
});
