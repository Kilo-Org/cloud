/* eslint-disable max-lines, typescript-eslint/consistent-type-definitions -- One storage record holds the controllers, the refused controllers and the stopped handles, and every write must keep all three; AGENTS.md prefers type over interface. */
import { z } from 'zod';
import { ENDED_SESSION_LIMIT } from '../browser-tab-groups';
import type {
  BrowserTabGroupPersistence,
  BrowserTabGroupWriteOptions,
  PersistedTabGroupSession,
} from '../browser-tab-groups';
import { createSerialAsyncChain } from '../serial-async-chain';
import type { LocalAgentTransport } from './envelope';
import { LocalAgentRpcError, LOCAL_AGENT_ERROR_CODES } from './jsonrpc';
import type { LocalAgentStorageArea } from './storage';

/*
 * Controller and session bookkeeping for the connected-agents list, plus the
 * handles the user stopped. It lives in `storage.session`, so a service-worker
 * restart keeps both: a CLI's session survives the restart, and a session the
 * user stopped stays stopped.
 */

export const LOCAL_AGENT_CONTROLLERS_STORAGE_KEY = 'session:kiloLocalAgentControllers';
/** Mutable live-session tab membership, kept apart from the watched controller registry. */
export const LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY = 'session:kiloLocalAgentTabGroups';
/** What a disconnected controller's calls answer, with the `user_stopped` code. */
export const LOCAL_AGENT_DISCONNECTED_MESSAGE = 'The user disconnected this agent.';
/** Enough stopped handles to answer a CLI that raced its own revoke, and nothing more. */
const STOPPED_SESSION_LIMIT = 256;
/** A cached registry older than this is reloaded even when no write touched it. */
export const DEFAULT_CACHE_TTL_MS = 30_000;
/** Beyond these sizes a snapshot is still served, just never kept in memory. */
export const MAX_CACHED_CONTROLLERS = 64;
export const MAX_CACHED_SESSIONS = 256;

export type LocalAgentSessionInput = {
  sessionId: string;
  title: string;
  cwd: string;
  cliVersion: string;
};

const tabGroupIdSchema = z.number().int().nonnegative();

const sessionSchema = z.object({
  cliVersion: z.string(),
  cwd: z.string(),
  /** The Chrome tab group this live session owns, once its first tab joined one. */
  groupId: tabGroupIdSchema.optional(),
  openedAt: z.number(),
  sessionHandle: z.uuid(),
  sessionId: z.string(),
  /** Tabs the session may target; absent on payloads written before tab groups moved here. */
  tabs: z.array(z.number().int()).optional(),
  title: z.string(),
});

const endedSessionSchema = z.object({
  endedAt: z.number(),
  groupId: tabGroupIdSchema.optional(),
  sessionHandle: z.string().min(1),
  tabs: z.array(z.number().int()).default([]),
  title: z.string(),
});

const controllerSchema = z.object({
  connectedAt: z.number(),
  controllerId: z.uuid(),
  hubId: z.uuid().optional(),
  sessions: z.array(sessionSchema).default([]),
  transport: z.enum(['native', 'loopback']),
});

export const localAgentControllersSchema = z
  .object({
    controllers: z.array(controllerSchema).default([]),
    /** Adoptable ended sessions, oldest first; disjoint from every live session handle. */
    endedSessions: z.array(endedSessionSchema).default([]),
    /* Controllers the user disconnected. The hub announces them again after every
       reconnect, so they stay refused until their CLI connection ends. */
    revoked: z.array(z.uuid()).default([]),
    /** Handles a Stop all, a switch-off or a Disconnect ended, oldest first. */
    stopped: z.array(z.string()).default([]),
  })
  .strip();

const liveTabGroupSchema = z.object({
  groupId: tabGroupIdSchema.optional(),
  sessionHandle: z.string().min(1),
  tabs: z.array(z.number().int()),
  title: z.string(),
});

export const localAgentTabGroupsSchema = z
  .object({
    /** Live-session tab membership, overlaid on the canonical controller rows. */
    sessions: z.array(liveTabGroupSchema).default([]),
  })
  .strip();

type LiveTabGroupEntry = z.infer<typeof liveTabGroupSchema>;

export type LocalAgentSession = z.infer<typeof sessionSchema>;

export type LocalAgentEndedSession = z.infer<typeof endedSessionSchema>;

export type LocalAgentController = z.infer<typeof controllerSchema>;

type LocalAgentRegistryState = z.infer<typeof localAgentControllersSchema>;

export type LocalAgentControllerRegistry = {
  listControllers(): Promise<LocalAgentController[]>;
  /** False, and nothing recorded, for a controller the user disconnected. */
  registerController(input: {
    controllerId: string;
    transport: LocalAgentTransport;
    hubId?: string;
  }): Promise<boolean>;
  /** The controller's CLI connection ended: its row goes, and so does any refusal. */
  removeController(controllerId: string): Promise<LocalAgentController | null>;
  /**
   * The user disconnected the controller: its row goes, it is refused from now
   * on, and its sessions' handles are remembered as stopped by the user.
   */
  revokeController(controllerId: string): Promise<LocalAgentController | null>;
  openSession(
    controllerId: string,
    input: LocalAgentSessionInput
  ): Promise<{ sessionHandle: string }>;
  /**
   * Closes a live session. A normal close keeps its tab group adoptable as an
   * ended session; `{ discard: true }` rolls back a failed open without one.
   */
  closeSession(
    controllerId: string,
    sessionHandle: string,
    options?: { discard?: boolean }
  ): Promise<boolean>;
  /**
   * The session's state in one read: stopped by the user, owned by a controller,
   * or missing. A stopped handle takes precedence over ownership.
   */
  lookupSession(sessionHandle: string): Promise<LocalAgentSessionLookup>;
  /**
   * Removes every session (and its controller), remembers their handles as
   * stopped by the user, and reports what was revoked.
   */
  takeAllSessions(): Promise<{ controllerId: string; sessionHandle: string }[]>;
  /** Drops the cached snapshot; the next operation reloads from storage. */
  invalidate(): void;
  /** The tab-group view: live sessions with their tab-group state plus adoptable ended ones. */
  readTabGroupSessions(): Promise<PersistedTabGroupSession[] | undefined>;
  /**
   * Writes live tab membership to its own record (leaving the watched controller
   * registry untouched when only that membership changed) and answers the merged
   * session list.
   */
  writeTabGroupSessions(
    sessions: readonly PersistedTabGroupSession[],
    options?: BrowserTabGroupWriteOptions
  ): Promise<readonly PersistedTabGroupSession[]>;
};

export type LocalAgentSessionLookup =
  | { kind: 'stopped' }
  | { kind: 'owned'; controllerId: string }
  | { kind: 'missing' };

const emptyRegistryState = (): LocalAgentRegistryState => ({
  controllers: [],
  endedSessions: [],
  revoked: [],
  stopped: [],
});

const tabGroupsRecordSchema = z
  .object({
    sessions: z.array(z.unknown()),
  })
  .strip();

type TabGroupState = {
  readonly entries: Map<string, LiveTabGroupEntry>;
  /** Whether the stored record can be served: parsed, with at least one salvageable row. */
  readonly readable: boolean;
  /** Whether absent rows may fall back to legacy inline controller fields. */
  readonly allowLegacyFallback: boolean;
};

const loadTabGroupState = async (storage: LocalAgentStorageArea): Promise<TabGroupState> => {
  const stored = await storage.getItem(LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY);

  if (stored === null || stored === undefined) {
    return { allowLegacyFallback: true, entries: new Map(), readable: true };
  }

  const record = tabGroupsRecordSchema.safeParse(stored);

  if (!record.success) {
    return { allowLegacyFallback: false, entries: new Map(), readable: false };
  }

  const entries = new Map<string, LiveTabGroupEntry>();
  let malformed = false;

  for (const item of record.data.sessions) {
    const parsed = liveTabGroupSchema.safeParse(item);

    if (!parsed.success) {
      malformed = true;
    } else if (!entries.has(parsed.data.sessionHandle)) {
      entries.set(parsed.data.sessionHandle, parsed.data);
    }
  }

  // Peeling valid entries keeps one corrupt row from dropping the rest.
  // Records with nothing salvageable are still surfaced as unreadable, and
  // Corruption disables legacy fallback so a dropped row cannot resurrect it.
  return {
    allowLegacyFallback: !malformed,
    entries,
    readable: !malformed || entries.size > 0,
  };
};

const loadRegistryState = async (
  storage: LocalAgentStorageArea
): Promise<{ readable: boolean; state: LocalAgentRegistryState }> => {
  const parsed = localAgentControllersSchema.safeParse(
    await storage.getItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
  );

  return parsed.success
    ? { readable: true, state: parsed.data }
    : { readable: false, state: emptyRegistryState() };
};

const withStopped = (
  stopped: readonly string[],
  sessions: readonly { readonly sessionHandle: string }[]
): string[] =>
  [...stopped, ...sessions.map(session => session.sessionHandle)].slice(-STOPPED_SESSION_LIMIT);

export const loadLocalAgentControllers = async (
  storage: LocalAgentStorageArea
): Promise<LocalAgentController[]> => {
  const { state } = await loadRegistryState(storage);

  return state.controllers;
};

const replaceSessions = (
  entry: LocalAgentController,
  sessions: LocalAgentSession[]
): LocalAgentController => ({
  connectedAt: entry.connectedAt,
  controllerId: entry.controllerId,
  sessions,
  transport: entry.transport,
  ...(entry.hubId === undefined ? {} : { hubId: entry.hubId }),
});

/** Applies the tab-group controller's view of one live session to the canonical row. */
const withTabGroupState = (
  session: LocalAgentSession,
  entry: {
    readonly groupId?: number | undefined;
    readonly tabs: readonly number[];
    readonly title: string;
  }
): LocalAgentSession => ({
  cliVersion: session.cliVersion,
  cwd: session.cwd,
  ...(entry.groupId === undefined ? {} : { groupId: entry.groupId }),
  openedAt: session.openedAt,
  sessionHandle: session.sessionHandle,
  sessionId: session.sessionId,
  tabs: [...entry.tabs],
  title: entry.title,
});

type TabGroupFields = {
  readonly groupId?: number | undefined;
  readonly tabs?: readonly number[] | undefined;
  readonly title: string;
};

const sameTabs = (first: readonly number[] | undefined, second: readonly number[] | undefined) => {
  const left = first ?? [];
  const right = second ?? [];

  return left.length === right.length && left.every((tabId, index) => tabId === right[index]);
};

const sameTabGroupFields = (first: TabGroupFields | undefined, second: TabGroupFields): boolean =>
  first !== undefined &&
  first.groupId === second.groupId &&
  first.title === second.title &&
  sameTabs(first.tabs, second.tabs);

/** The tab-group view of a live session: a dedicated entry wins over legacy inline fields. */
const liveTabGroupFields = (
  session: LocalAgentSession,
  entry: LiveTabGroupEntry | undefined,
  allowLegacyFallback: boolean
): TabGroupFields | undefined =>
  entry ??
  (allowLegacyFallback
    ? {
        ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
        tabs: session.tabs ?? [],
        title: session.title,
      }
    : undefined);

const withLiveTabGroupState = (
  session: LocalAgentSession,
  tabGroups: ReadonlyMap<string, LiveTabGroupEntry>,
  allowLegacyFallback = true
): LocalAgentSession => {
  const entry = tabGroups.get(session.sessionHandle);

  if (entry !== undefined) {
    return withTabGroupState(session, entry);
  }

  if (allowLegacyFallback) {
    return session;
  }

  // An unreadable tab-group record must not resurrect legacy inline fields.
  return {
    cliVersion: session.cliVersion,
    cwd: session.cwd,
    openedAt: session.openedAt,
    sessionHandle: session.sessionHandle,
    sessionId: session.sessionId,
    title: session.title,
  };
};

/**
 * Clears legacy inline tab fields for live handles without a tab-group entry,
 * so compacting a corrupt record cannot resurrect stale fields for a dropped row.
 */
const clearLegacyTabFields = (
  state: LocalAgentRegistryState,
  tabGroups: ReadonlyMap<string, LiveTabGroupEntry>
): LocalAgentRegistryState => {
  let changedControllers = false;
  const controllers = state.controllers.map(controller => {
    let changed = false;
    const sessions = controller.sessions.map(session => {
      if (
        tabGroups.has(session.sessionHandle) ||
        (session.groupId === undefined && session.tabs === undefined)
      ) {
        return session;
      }

      changed = true;
      const { groupId: _groupId, tabs: _tabs, ...rest } = session;

      return rest;
    });

    if (!changed) {
      return controller;
    }

    changedControllers = true;

    return replaceSessions(controller, sessions);
  });

  return changedControllers ? { ...state, controllers } : state;
};

const pruneTabGroups = (
  tabGroups: ReadonlyMap<string, LiveTabGroupEntry>,
  state: LocalAgentRegistryState
): Map<string, LiveTabGroupEntry> | undefined => {
  const liveHandles = new Set<string>();

  for (const controller of state.controllers) {
    for (const session of controller.sessions) {
      liveHandles.add(session.sessionHandle);
    }
  }

  let changed = false;
  const next = new Map<string, LiveTabGroupEntry>();

  for (const [sessionHandle, entry] of tabGroups) {
    if (liveHandles.has(sessionHandle)) {
      next.set(sessionHandle, entry);
    } else {
      changed = true;
    }
  }

  return changed ? next : undefined;
};

/** A cached snapshot is the base for later mutations, so callers get their own copy. */
const copySession = (session: LocalAgentSession): LocalAgentSession => ({
  ...session,
  ...(session.tabs === undefined ? {} : { tabs: [...session.tabs] }),
});

type RegistrySnapshot = {
  readonly controllersById: Map<string, LocalAgentController>;
  readonly expiresAt: number;
  readonly readable: boolean;
  readonly revoked: Set<string>;
  readonly sessionOwners: Map<string, string>;
  readonly state: LocalAgentRegistryState;
  readonly stopped: Set<string>;
  readonly tabGroups: ReadonlyMap<string, LiveTabGroupEntry>;
  readonly tabGroupsAllowLegacyFallback: boolean;
  readonly tabGroupsReadable: boolean;
};

const withinCacheBounds = (
  state: LocalAgentRegistryState,
  tabGroups: ReadonlyMap<string, LiveTabGroupEntry>
): boolean => {
  if (state.controllers.length > MAX_CACHED_CONTROLLERS || tabGroups.size > MAX_CACHED_SESSIONS) {
    return false;
  }

  let sessions = 0;

  for (const controller of state.controllers) {
    sessions += controller.sessions.length;

    if (sessions > MAX_CACHED_SESSIONS) {
      return false;
    }
  }

  return true;
};

const snapshotOf = (
  state: LocalAgentRegistryState,
  expiresAt: number,
  {
    readable = true,
    tabGroups = new Map(),
    tabGroupsAllowLegacyFallback = true,
    tabGroupsReadable = true,
  }: {
    readable?: boolean;
    tabGroups?: ReadonlyMap<string, LiveTabGroupEntry>;
    tabGroupsAllowLegacyFallback?: boolean;
    tabGroupsReadable?: boolean;
  } = {}
): RegistrySnapshot => {
  const controllersById = new Map<string, LocalAgentController>();
  const sessionOwners = new Map<string, string>();

  for (const controller of state.controllers) {
    controllersById.set(controller.controllerId, controller);

    for (const session of controller.sessions) {
      if (!sessionOwners.has(session.sessionHandle)) {
        sessionOwners.set(session.sessionHandle, controller.controllerId);
      }
    }
  }

  return {
    controllersById,
    expiresAt,
    readable,
    revoked: new Set(state.revoked),
    sessionOwners,
    state,
    stopped: new Set(state.stopped),
    tabGroups,
    tabGroupsAllowLegacyFallback,
    tabGroupsReadable,
  };
};

export const createLocalAgentControllerRegistry = ({
  createHandle,
  now,
  storage,
}: {
  createHandle: () => string;
  now: () => number;
  storage: LocalAgentStorageArea;
}): LocalAgentControllerRegistry => {
  const runExclusive = createSerialAsyncChain();
  let cache: RegistrySnapshot | null = null;
  let generation = 0;
  let pendingLoad: { generation: number; promise: Promise<RegistrySnapshot> } | null = null;
  let pendingWrites = 0;
  let writeTail: Promise<void> = Promise.resolve();

  const writeState = async (
    previousState: LocalAgentRegistryState,
    nextState: LocalAgentRegistryState | undefined,
    nextTabGroups: ReadonlyMap<string, LiveTabGroupEntry> | undefined
  ): Promise<void> => {
    if (nextState !== undefined) {
      await storage.setItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, nextState);
    }

    if (nextTabGroups !== undefined) {
      try {
        await storage.setItem(LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY, {
          sessions: [...nextTabGroups.values()],
        });
      } catch (error) {
        // Restore the first key so a failed pair write leaves the previous snapshot intact.
        if (nextState !== undefined) {
          try {
            await storage.setItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, previousState);
          } catch {
            // Preserve the original write failure; invalidation forces the next read to reload.
          }
        }

        throw error;
      }
    }
  };

  const invalidate = (): void => {
    generation += 1;
    cache = null;
    pendingLoad = null;
  };

  const freshSnapshot = (): RegistrySnapshot | null =>
    cache !== null && now() < cache.expiresAt ? cache : null;

  const loadSnapshot = async (): Promise<RegistrySnapshot> => {
    const loadGeneration = generation;
    const promise = (async (): Promise<RegistrySnapshot> => {
      const [
        { readable, state },
        {
          allowLegacyFallback: tabGroupsAllowLegacyFallback,
          entries: tabGroups,
          readable: tabGroupsReadable,
        },
      ] = await Promise.all([loadRegistryState(storage), loadTabGroupState(storage)]);
      const snapshot = snapshotOf(state, now() + DEFAULT_CACHE_TTL_MS, {
        readable,
        tabGroups,
        tabGroupsAllowLegacyFallback,
        tabGroupsReadable,
      });

      if (loadGeneration === generation && withinCacheBounds(state, tabGroups)) {
        cache = snapshot;
      }

      return snapshot;
    })();

    pendingLoad = { generation: loadGeneration, promise };

    try {
      return await promise;
    } finally {
      if (pendingLoad?.promise === promise) {
        pendingLoad = null;
      }
    }
  };

  const getSnapshot = (): Promise<RegistrySnapshot> => {
    const fresh = freshSnapshot();

    if (fresh !== null) {
      return Promise.resolve(fresh);
    }

    if (pendingLoad !== null && pendingLoad.generation === generation) {
      return pendingLoad.promise;
    }

    return loadSnapshot();
  };

  const readSnapshot = async (): Promise<RegistrySnapshot> => {
    if (pendingWrites > 0) {
      await writeTail;

      return readSnapshot();
    }

    return getSnapshot();
  };

  const runMutation = <Value>(
    task: (snapshot: RegistrySnapshot) =>
      | {
          next?: LocalAgentRegistryState;
          nextTabGroups?: ReadonlyMap<string, LiveTabGroupEntry>;
          result: Value;
        }
      | Promise<{
          next?: LocalAgentRegistryState;
          nextTabGroups?: ReadonlyMap<string, LiveTabGroupEntry>;
          result: Value;
        }>
  ): Promise<Value> => {
    const result = runExclusive.enqueue(async (): Promise<Value> => {
      const startGeneration = generation;
      const snapshot = await getSnapshot();
      const { next, nextTabGroups: proposedTabGroups, result: value } = await task(snapshot);
      const rawNextState = next ?? snapshot.state;
      const nextTabGroups = proposedTabGroups;
      const nextState =
        proposedTabGroups !== undefined && !snapshot.tabGroupsAllowLegacyFallback
          ? clearLegacyTabFields(rawNextState, proposedTabGroups)
          : rawNextState;

      if (nextState !== snapshot.state || nextTabGroups !== undefined) {
        try {
          await writeState(
            snapshot.state,
            nextState === snapshot.state ? undefined : nextState,
            nextTabGroups
          );
        } catch (error) {
          invalidate();
          throw error;
        }

        if (startGeneration === generation) {
          const nextGroups = nextTabGroups ?? snapshot.tabGroups;
          const nextGroupsReadable =
            nextTabGroups === undefined ? snapshot.tabGroupsReadable : true;
          const nextGroupsAllowLegacyFallback =
            nextTabGroups === undefined ? snapshot.tabGroupsAllowLegacyFallback : true;

          generation += 1;
          pendingLoad = null;
          cache = withinCacheBounds(nextState, nextGroups)
            ? snapshotOf(nextState, now() + DEFAULT_CACHE_TTL_MS, {
                readable: true,
                tabGroups: nextGroups,
                tabGroupsAllowLegacyFallback: nextGroupsAllowLegacyFallback,
                tabGroupsReadable: nextGroupsReadable,
              })
            : null;
        }
      }

      return value;
    });

    const previousTail = writeTail;

    pendingWrites += 1;
    writeTail = (async (): Promise<void> => {
      try {
        await previousTail;
        await result;
      } catch {
        // The caller observes the rejection through `result`.
      } finally {
        pendingWrites -= 1;
      }
    })();

    return result;
  };

  /** Strictly increasing ended timestamps, so the newest closed session always wins adoption. */
  const endedClock = (state: LocalAgentRegistryState, at: number): (() => number) => {
    let clock = state.endedSessions.reduce(
      (latest, session) => Math.max(latest, session.endedAt),
      0
    );

    return () => {
      clock = Math.max(clock + 1, at);

      return clock;
    };
  };

  /**
   * A failed open's handle never reached the CLI: drop it even when a concurrent
   * Stop all or disconnect already moved the row into ended (or stopped).
   */
  const discardSession = (state: LocalAgentRegistryState, sessionHandle: string) => {
    const ended = state.endedSessions.some(session => session.sessionHandle === sessionHandle);
    const stopped = state.stopped.includes(sessionHandle);

    if (!ended && !stopped) {
      return { result: false };
    }

    return {
      next: {
        ...state,
        endedSessions: state.endedSessions.filter(
          session => session.sessionHandle !== sessionHandle
        ),
        stopped: state.stopped.filter(handle => handle !== sessionHandle),
      },
      result: true,
    };
  };

  /** The canonical record as the tab-group controller sees it. */
  const tabGroupSessionsOf = (
    state: LocalAgentRegistryState,
    tabGroups: ReadonlyMap<string, LiveTabGroupEntry>,
    allowLegacyFallback = true
  ): PersistedTabGroupSession[] => {
    const sessions: PersistedTabGroupSession[] = [];

    for (const controller of state.controllers) {
      for (const session of controller.sessions) {
        const { title: sessionTitle } = session;
        const entry = tabGroups.get(session.sessionHandle);
        let groupId: number | undefined = undefined;
        let tabs: readonly number[] | undefined = undefined;
        let title = sessionTitle;

        if (entry !== undefined) {
          ({ groupId, tabs, title } = entry);
        } else if (allowLegacyFallback) {
          ({ groupId, tabs } = session);
        }

        sessions.push({
          ended: false,
          ...(groupId === undefined ? {} : { groupId }),
          sessionHandle: session.sessionHandle,
          tabs: tabs === undefined ? [] : [...tabs],
          title,
        });
      }
    }

    for (const session of state.endedSessions) {
      sessions.push({
        ended: true,
        endedAt: session.endedAt,
        ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
        sessionHandle: session.sessionHandle,
        tabs: [...session.tabs],
        title: session.title,
      });
    }

    return sessions;
  };

  /** Removes moved live sessions and appends them as bounded adoptable ended sessions. */
  const appendEnded = (
    state: LocalAgentRegistryState,
    sessions: readonly LocalAgentSession[],
    at: number
  ): LocalAgentEndedSession[] => {
    if (sessions.length === 0) {
      return state.endedSessions;
    }

    const nextEndedAt = endedClock(state, at);
    const movedHandles = new Set(sessions.map(session => session.sessionHandle));
    const kept = state.endedSessions.filter(session => !movedHandles.has(session.sessionHandle));
    const moved = sessions.map(session => ({
      endedAt: nextEndedAt(),
      ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
      sessionHandle: session.sessionHandle,
      tabs: session.tabs === undefined ? [] : [...session.tabs],
      title: session.title,
    }));

    return [...kept, ...moved]
      .toSorted((first, second) => first.endedAt - second.endedAt)
      .slice(-ENDED_SESSION_LIMIT);
  };

  /**
   * Drops the controller's row; `refuse` keeps it out for good and remembers its
   * sessions as stopped by the user. A plain drop never lifts a refusal: the
   * disconnect it follows is announced by the side the user just refused. The
   * refusals have no limit, because each one is a click of the user and all of
   * them end with the browser session.
   */
  const dropController = (controllerId: string, refuse: boolean) =>
    runMutation(snapshot => {
      const removed = snapshot.controllersById.get(controllerId) ?? null;

      // A plain drop of a controller with no row changes nothing, whether or not the user refused it.
      if (removed === null && !refuse) {
        return { result: null };
      }

      const droppedSessions = removed?.sessions ?? [];
      const resolvedSessions = droppedSessions.map(session =>
        withLiveTabGroupState(session, snapshot.tabGroups, snapshot.tabGroupsAllowLegacyFallback)
      );
      const next = {
        ...snapshot.state,
        controllers: snapshot.state.controllers.filter(
          entry => entry.controllerId !== controllerId
        ),
        endedSessions: appendEnded(snapshot.state, resolvedSessions, now()),
        revoked: refuse
          ? [...snapshot.state.revoked.filter(entry => entry !== controllerId), controllerId]
          : snapshot.state.revoked,
        stopped: refuse
          ? withStopped(snapshot.state.stopped, droppedSessions)
          : snapshot.state.stopped,
      };
      const nextTabGroups = pruneTabGroups(snapshot.tabGroups, next);

      return {
        next,
        ...(nextTabGroups === undefined ? {} : { nextTabGroups }),
        result: removed === null ? null : replaceSessions(removed, resolvedSessions),
      };
    });

  return {
    closeSession: (controllerId, sessionHandle, options) =>
      runMutation(snapshot => {
        const discard = options?.discard === true;
        const controller = snapshot.controllersById.get(controllerId);

        if (controller === undefined) {
          if (!discard) {
            return { result: false };
          }

          const discarded = discardSession(snapshot.state, sessionHandle);
          const nextTabGroups = pruneTabGroups(snapshot.tabGroups, snapshot.state);

          return {
            ...(discarded.next === undefined ? {} : { next: discarded.next }),
            ...(nextTabGroups === undefined ? {} : { nextTabGroups }),
            result: discarded.result,
          };
        }

        const closing = controller.sessions.find(
          session => session.sessionHandle === sessionHandle
        );

        if (closing === undefined) {
          if (!discard) {
            return { result: false };
          }

          const discarded = discardSession(snapshot.state, sessionHandle);
          const nextTabGroups = pruneTabGroups(snapshot.tabGroups, snapshot.state);

          return {
            ...(discarded.next === undefined ? {} : { next: discarded.next }),
            ...(nextTabGroups === undefined ? {} : { nextTabGroups }),
            result: discarded.result,
          };
        }

        const remaining = controller.sessions.filter(
          session => session.sessionHandle !== sessionHandle
        );
        const next = {
          ...snapshot.state,
          controllers: snapshot.state.controllers.map(entry =>
            entry.controllerId === controllerId ? replaceSessions(entry, remaining) : entry
          ),
          endedSessions: discard
            ? snapshot.state.endedSessions.filter(
                session => session.sessionHandle !== sessionHandle
              )
            : appendEnded(
                snapshot.state,
                [
                  withLiveTabGroupState(
                    closing,
                    snapshot.tabGroups,
                    snapshot.tabGroupsAllowLegacyFallback
                  ),
                ],
                now()
              ),
          stopped: discard
            ? snapshot.state.stopped.filter(handle => handle !== sessionHandle)
            : snapshot.state.stopped,
        };
        const nextTabGroups = pruneTabGroups(snapshot.tabGroups, next);

        return {
          next,
          ...(nextTabGroups === undefined ? {} : { nextTabGroups }),
          result: true,
        };
      }),

    invalidate,

    listControllers: async () => {
      const snapshot = await readSnapshot();

      return snapshot.state.controllers.map(controller =>
        replaceSessions(
          controller,
          controller.sessions.map(session =>
            copySession(
              withLiveTabGroupState(
                session,
                snapshot.tabGroups,
                snapshot.tabGroupsAllowLegacyFallback
              )
            )
          )
        )
      );
    },

    lookupSession: async sessionHandle => {
      const snapshot = await readSnapshot();

      if (snapshot.stopped.has(sessionHandle)) {
        return { kind: 'stopped' };
      }

      const controllerId = snapshot.sessionOwners.get(sessionHandle);

      return controllerId === undefined ? { kind: 'missing' } : { controllerId, kind: 'owned' };
    },

    openSession: (controllerId, input) =>
      runMutation(snapshot => {
        const controller = snapshot.controllersById.get(controllerId);

        if (controller === undefined) {
          throw snapshot.revoked.has(controllerId)
            ? new LocalAgentRpcError(
                LOCAL_AGENT_ERROR_CODES.userStopped,
                LOCAL_AGENT_DISCONNECTED_MESSAGE
              )
            : new LocalAgentRpcError(
                LOCAL_AGENT_ERROR_CODES.blocked,
                'This controller is not connected.'
              );
        }

        const sessionHandle = createHandle();
        const next = {
          ...snapshot.state,
          controllers: snapshot.state.controllers.map(entry =>
            entry.controllerId === controllerId
              ? replaceSessions(entry, [
                  ...entry.sessions,
                  { ...input, openedAt: now(), sessionHandle },
                ])
              : entry
          ),
          endedSessions: snapshot.state.endedSessions.filter(
            session => session.sessionHandle !== sessionHandle
          ),
        };
        const withoutHandle = snapshot.tabGroups.has(sessionHandle)
          ? new Map([...snapshot.tabGroups].filter(([handle]) => handle !== sessionHandle))
          : snapshot.tabGroups;
        const pruned = pruneTabGroups(withoutHandle, next);
        const nextTabGroups =
          pruned ?? (withoutHandle === snapshot.tabGroups ? undefined : withoutHandle);

        return {
          next,
          ...(nextTabGroups === undefined ? {} : { nextTabGroups }),
          result: { sessionHandle },
        };
      }),

    readTabGroupSessions: async () => {
      const snapshot = await readSnapshot();

      return snapshot.readable && snapshot.tabGroupsReadable
        ? tabGroupSessionsOf(
            snapshot.state,
            snapshot.tabGroups,
            snapshot.tabGroupsAllowLegacyFallback
          )
        : undefined;
    },

    registerController: input => {
      if (pendingWrites === 0) {
        const fresh = freshSnapshot();

        if (fresh !== null) {
          if (fresh.revoked.has(input.controllerId)) {
            return Promise.resolve(false);
          }

          if (fresh.controllersById.has(input.controllerId)) {
            return Promise.resolve(true);
          }
        }
      }

      return runMutation(snapshot => {
        if (snapshot.revoked.has(input.controllerId)) {
          return { result: false };
        }

        if (snapshot.controllersById.has(input.controllerId)) {
          return { result: true };
        }

        const controller: LocalAgentController = {
          connectedAt: now(),
          controllerId: input.controllerId,
          sessions: [],
          transport: input.transport,
          ...(input.hubId === undefined ? {} : { hubId: input.hubId }),
        };

        return {
          next: {
            ...snapshot.state,
            controllers: [...snapshot.state.controllers, controller],
          },
          result: true,
        };
      });
    },

    removeController: controllerId => dropController(controllerId, false),

    revokeController: controllerId => dropController(controllerId, true),

    takeAllSessions: () =>
      runMutation(snapshot => {
        if (snapshot.state.controllers.length === 0) {
          return { result: [] };
        }

        const liveSessions = snapshot.state.controllers.flatMap(controller => controller.sessions);
        const revoked = snapshot.state.controllers.flatMap(controller =>
          controller.sessions.map(session => ({
            controllerId: controller.controllerId,
            sessionHandle: session.sessionHandle,
          }))
        );
        const next = {
          ...snapshot.state,
          controllers: [],
          endedSessions: appendEnded(
            snapshot.state,
            liveSessions.map(session =>
              withLiveTabGroupState(
                session,
                snapshot.tabGroups,
                snapshot.tabGroupsAllowLegacyFallback
              )
            ),
            now()
          ),
          stopped: withStopped(snapshot.state.stopped, revoked),
        };
        const nextTabGroups = pruneTabGroups(snapshot.tabGroups, next);

        return {
          next,
          ...(nextTabGroups === undefined ? {} : { nextTabGroups }),
          result: revoked,
        };
      }),

    writeTabGroupSessions: (sessions, options) =>
      runMutation(snapshot => {
        const { state } = snapshot;
        const entries = new Map<string, PersistedTabGroupSession>();

        for (const entry of sessions) {
          if (!entries.has(entry.sessionHandle)) {
            entries.set(entry.sessionHandle, entry);
          }
        }

        const adopted = new Set(options?.adopted);
        const nextTabGroups = new Map(snapshot.tabGroups);
        let tabGroupsChanged = false;
        const liveHandles = new Set<string>();
        const controllers = state.controllers.map(controller => {
          let changed = false;
          const nextSessions: LocalAgentSession[] = [];

          for (const session of controller.sessions) {
            // The adopted handle's tabs now belong to a live session; its row must not survive.
            if (adopted.has(session.sessionHandle)) {
              changed = true;
            } else {
              liveHandles.add(session.sessionHandle);
              const entry = entries.get(session.sessionHandle);

              if (entry !== undefined) {
                const incoming: LiveTabGroupEntry = {
                  ...(entry.groupId === undefined ? {} : { groupId: entry.groupId }),
                  sessionHandle: session.sessionHandle,
                  tabs: [...entry.tabs],
                  title: entry.title,
                };

                if (
                  !sameTabGroupFields(
                    liveTabGroupFields(
                      session,
                      snapshot.tabGroups.get(session.sessionHandle),
                      snapshot.tabGroupsAllowLegacyFallback
                    ),
                    incoming
                  )
                ) {
                  nextTabGroups.set(session.sessionHandle, incoming);
                  tabGroupsChanged = true;
                }
              }

              nextSessions.push(session);
            }
          }

          return changed ? replaceSessions(controller, nextSessions) : controller;
        });

        // Live membership only belongs to handles a controller still owns.
        for (const sessionHandle of nextTabGroups.keys()) {
          if (!liveHandles.has(sessionHandle)) {
            nextTabGroups.delete(sessionHandle);
            tabGroupsChanged = true;
          }
        }

        let endedChanged = false;
        const endedSessions: LocalAgentEndedSession[] = [];

        for (const session of state.endedSessions) {
          const entry = entries.get(session.sessionHandle);
          const retired =
            liveHandles.has(session.sessionHandle) || adopted.has(session.sessionHandle);

          if (retired) {
            endedChanged = true;
          } else if (
            entry === undefined ||
            !entry.ended ||
            // A stale snapshot may still report a removed handle live; only browser ended state refreshes tabs.
            // Only the registry creates or retires ended rows.
            (session.groupId === entry.groupId && sameTabs(session.tabs, entry.tabs))
          ) {
            endedSessions.push(session);
          } else {
            endedChanged = true;
            const ended: LocalAgentEndedSession = {
              endedAt: session.endedAt,
              sessionHandle: session.sessionHandle,
              tabs: [...entry.tabs],
              title: session.title,
            };

            // The controller's view is authoritative: a dissolved group clears the stored id instead of reviving it.
            if (entry.groupId !== undefined) {
              ended.groupId = entry.groupId;
            }

            endedSessions.push(ended);
          }
        }

        const changedState =
          controllers.some((controller, index) => controller !== state.controllers[index]) ||
          endedChanged
            ? { ...state, controllers, endedSessions }
            : state;
        const nextState =
          tabGroupsChanged && !snapshot.tabGroupsAllowLegacyFallback
            ? clearLegacyTabFields(changedState, nextTabGroups)
            : changedState;

        return {
          ...(nextState === state ? {} : { next: nextState }),
          ...(tabGroupsChanged ? { nextTabGroups } : {}),
          result: tabGroupSessionsOf(
            nextState,
            tabGroupsChanged ? nextTabGroups : snapshot.tabGroups,
            tabGroupsChanged ? true : snapshot.tabGroupsAllowLegacyFallback
          ),
        };
      }),
  };
};

export const createRegistryTabGroupPersistence = (
  registry: LocalAgentControllerRegistry
): BrowserTabGroupPersistence => ({
  read: () => registry.readTabGroupSessions(),
  write: (sessions, options) => registry.writeTabGroupSessions(sessions, options),
});
