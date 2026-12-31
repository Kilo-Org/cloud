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
/** Mutable tab membership, keyed by session handle, kept out of the watched controller record. */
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
  tabs: z.array(z.number().int()).optional(),
  title: z.string(),
});

const tabGroupMembershipSchema = z.object({
  groupId: tabGroupIdSchema.optional(),
  tabs: z.array(z.number().int()).default([]),
});

const localAgentTabGroupsSchema = z.record(z.string(), tabGroupMembershipSchema);
const tabGroupsRecordSchema = z.record(z.string(), z.unknown());

type TabGroupMembership = z.infer<typeof tabGroupMembershipSchema>;

type LocalAgentTabGroups = z.infer<typeof localAgentTabGroupsSchema>;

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
  /** The tab-group view of the canonical record: live sessions plus adoptable ended ones. */
  readTabGroupSessions(): Promise<PersistedTabGroupSession[] | undefined>;
  /**
   * Writes tab-group state, keeping mutable tab membership out of the watched
   * controller record, and answers the resulting canonical session list.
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

type StoredTabGroups = {
  readonly exists: boolean;
  readonly value: unknown;
};

type LoadedTabGroups = {
  readonly readable: boolean;
  readonly stored: StoredTabGroups;
  readonly tabGroups: LocalAgentTabGroups;
};

/** Keeps valid entries from a partially corrupt record so a later write does not drop them. */
const salvageTabGroups = (value: unknown): LocalAgentTabGroups => {
  const record = tabGroupsRecordSchema.safeParse(value);

  if (!record.success) {
    return {};
  }

  const salvaged: LocalAgentTabGroups = {};

  for (const [sessionHandle, entry] of Object.entries(record.data)) {
    const parsed = tabGroupMembershipSchema.safeParse(entry);

    if (parsed.success) {
      Object.defineProperty(salvaged, sessionHandle, {
        configurable: true,
        enumerable: true,
        value: parsed.data,
        writable: true,
      });
    }
  }

  return salvaged;
};

const loadTabGroups = async (storage: LocalAgentStorageArea): Promise<LoadedTabGroups> => {
  const value = await storage.getItem(LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY);

  if (value === null || value === undefined) {
    return {
      readable: true,
      stored: { exists: false, value: undefined },
      tabGroups: {},
    };
  }

  const parsed = localAgentTabGroupsSchema.safeParse(value);

  return parsed.success
    ? { readable: true, stored: { exists: true, value }, tabGroups: parsed.data }
    : { readable: false, stored: { exists: true, value }, tabGroups: salvageTabGroups(value) };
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

const tabsOf = (session: { readonly tabs?: readonly number[] | undefined }): number[] => [
  ...(session.tabs ?? []),
];

const membershipOf = (session: {
  readonly groupId?: number | undefined;
  readonly tabs?: readonly number[] | undefined;
}): TabGroupMembership => ({
  ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
  tabs: tabsOf(session),
});

const membershipOfEntry = (entry: PersistedTabGroupSession): TabGroupMembership => ({
  ...(entry.groupId === undefined ? {} : { groupId: entry.groupId }),
  tabs: [...entry.tabs],
});

const sameMembership = (
  first: { readonly groupId?: number | undefined; readonly tabs?: readonly number[] | undefined },
  second: { readonly groupId?: number | undefined; readonly tabs?: readonly number[] | undefined }
): boolean => {
  const firstTabs = first.tabs ?? [];
  const secondTabs = second.tabs ?? [];

  return (
    first.groupId === second.groupId &&
    firstTabs.length === secondTabs.length &&
    firstTabs.every((tabId, index) => tabId === secondTabs[index])
  );
};

const effectiveMembership = (
  tabGroups: LocalAgentTabGroups,
  session: {
    readonly sessionHandle: string;
    readonly groupId?: number | undefined;
    readonly tabs?: readonly number[] | undefined;
  }
): TabGroupMembership =>
  Object.hasOwn(tabGroups, session.sessionHandle)
    ? (tabGroups[session.sessionHandle] ?? membershipOf(session))
    : membershipOf(session);

const stripSessionMembership = (session: LocalAgentSession): LocalAgentSession => {
  if (!('groupId' in session) && !('tabs' in session)) {
    return session;
  }

  const { groupId: _groupId, tabs: _tabs, ...rest } = session;

  return rest;
};

const stripEndedMembership = (session: LocalAgentEndedSession): LocalAgentEndedSession => {
  if (!('groupId' in session) && !('tabs' in session)) {
    return session;
  }

  const { groupId: _groupId, tabs: _tabs, ...rest } = session;

  return rest;
};

/** A cached snapshot is the base for later mutations, so callers get their own copy. */
const copySession = (session: LocalAgentSession): LocalAgentSession => ({
  ...session,
  ...(session.tabs === undefined ? {} : { tabs: [...session.tabs] }),
});

const copyController = (controller: LocalAgentController): LocalAgentController => ({
  ...controller,
  sessions: controller.sessions.map(copySession),
});

type RegistrySnapshot = {
  readonly controllerReadable: boolean;
  readonly controllersById: Map<string, LocalAgentController>;
  readonly expiresAt: number;
  readonly revoked: Set<string>;
  readonly sessionOwners: Map<string, string>;
  readonly state: LocalAgentRegistryState;
  readonly stopped: Set<string>;
  readonly storedTabGroups: StoredTabGroups;
  readonly tabGroups: LocalAgentTabGroups;
  readonly tabGroupsReadable: boolean;
};

const withinCacheBounds = (state: LocalAgentRegistryState): boolean => {
  if (state.controllers.length > MAX_CACHED_CONTROLLERS) {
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

type SnapshotInput = {
  readonly controllerReadable: boolean;
  readonly state: LocalAgentRegistryState;
  readonly storedTabGroups: StoredTabGroups;
  readonly tabGroups: LocalAgentTabGroups;
  readonly tabGroupsReadable: boolean;
};

const snapshotOf = (input: SnapshotInput, expiresAt: number): RegistrySnapshot => {
  const { controllerReadable, state, storedTabGroups, tabGroups, tabGroupsReadable } = input;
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
    controllerReadable,
    controllersById,
    expiresAt,
    revoked: new Set(state.revoked),
    sessionOwners,
    state,
    stopped: new Set(state.stopped),
    storedTabGroups,
    tabGroups,
    tabGroupsReadable,
  };
};

type NormalizedCanonicalState = {
  readonly state: LocalAgentRegistryState;
  readonly stateChanged: boolean;
  readonly tabGroups: LocalAgentTabGroups;
  readonly tabGroupsChanged: boolean;
};

/**
 * Keeps the canonical controller record free of mutable tab membership, moving
 * legacy inline values into the separate record and pruning retired handles.
 */
const normalizeCanonicalState = (
  state: LocalAgentRegistryState,
  tabGroups: LocalAgentTabGroups
): NormalizedCanonicalState => {
  const handles = new Set<string>();
  let nextTabGroups: LocalAgentTabGroups | null = null;
  const mutableTabGroups = (): LocalAgentTabGroups => {
    nextTabGroups ??= { ...tabGroups };

    return nextTabGroups;
  };
  const migrate = (session: {
    readonly sessionHandle: string;
    readonly groupId?: number | undefined;
    readonly tabs?: readonly number[] | undefined;
  }): void => {
    handles.add(session.sessionHandle);

    if (
      Object.hasOwn(tabGroups, session.sessionHandle) ||
      (nextTabGroups !== null && Object.hasOwn(nextTabGroups, session.sessionHandle))
    ) {
      return;
    }

    if (session.groupId === undefined && tabsOf(session).length === 0) {
      return;
    }

    mutableTabGroups()[session.sessionHandle] = membershipOf(session);
  };

  const stripSession = (session: LocalAgentSession): LocalAgentSession => {
    migrate(session);

    return stripSessionMembership(session);
  };
  const stripEnded = (session: LocalAgentEndedSession): LocalAgentEndedSession => {
    migrate(session);

    return stripEndedMembership(session);
  };
  const controllers = state.controllers.map(controller => {
    const sessions = controller.sessions.map(stripSession);

    return sessions.every((session, index) => session === controller.sessions[index])
      ? controller
      : replaceSessions(controller, sessions);
  });
  const endedSessions = state.endedSessions.map(stripEnded);
  const stateChanged =
    controllers.some((controller, index) => controller !== state.controllers[index]) ||
    endedSessions.some((session, index) => session !== state.endedSessions[index]);

  const currentTabGroups = nextTabGroups ?? tabGroups;

  for (const handle of Object.keys(currentTabGroups)) {
    if (!handles.has(handle)) {
      const copy = mutableTabGroups();

      delete copy[handle];
    }
  }

  return {
    state: stateChanged ? { ...state, controllers, endedSessions } : state,
    stateChanged,
    tabGroups: nextTabGroups ?? tabGroups,
    tabGroupsChanged: nextTabGroups !== null,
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
    state: LocalAgentRegistryState | undefined,
    tabGroups: LocalAgentTabGroups | undefined,
    previousTabGroups: StoredTabGroups
  ): Promise<void> => {
    if (tabGroups !== undefined) {
      await storage.setItem(LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY, tabGroups);
    }

    if (state === undefined) {
      return;
    }

    try {
      await storage.setItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, state);
    } catch (error) {
      // Roll back the membership write so a partial failure cannot commit pruned membership.
      // While the controller record still owns those sessions, the old map must survive.
      if (tabGroups !== undefined) {
        try {
          await (previousTabGroups.exists
            ? storage.setItem(LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY, previousTabGroups.value)
            : storage.removeItem(LOCAL_AGENT_TAB_GROUPS_STORAGE_KEY));
        } catch {
          // Keep the original controller write failure; invalidation forces a reload next time.
        }
      }

      throw error;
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
      const [{ readable, state }, loadedTabGroups] = await Promise.all([
        loadRegistryState(storage),
        loadTabGroups(storage),
      ]);
      const snapshot = snapshotOf(
        {
          controllerReadable: readable,
          state,
          storedTabGroups: loadedTabGroups.stored,
          tabGroups: loadedTabGroups.tabGroups,
          tabGroupsReadable: loadedTabGroups.readable,
        },
        now() + DEFAULT_CACHE_TTL_MS
      );

      if (loadGeneration === generation && withinCacheBounds(state)) {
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
          nextTabGroups?: LocalAgentTabGroups;
          result: Value;
        }
      | Promise<{
          next?: LocalAgentRegistryState;
          nextTabGroups?: LocalAgentTabGroups;
          result: Value;
        }>
  ): Promise<Value> => {
    const result = runExclusive.enqueue(async (): Promise<Value> => {
      const startGeneration = generation;
      const snapshot = await getSnapshot();
      const { next, nextTabGroups: rawNextTabGroups, result: value } = await task(snapshot);
      let nextTabGroups = rawNextTabGroups;

      if (next === undefined && nextTabGroups === undefined) {
        return value;
      }

      const normalized = normalizeCanonicalState(
        next ?? snapshot.state,
        nextTabGroups ?? snapshot.tabGroups
      );

      if (normalized.tabGroupsChanged) {
        nextTabGroups = normalized.tabGroups;
      }

      const nextState =
        next !== undefined || normalized.stateChanged ? normalized.state : undefined;

      try {
        await writeState(nextState, nextTabGroups, snapshot.storedTabGroups);
      } catch (error) {
        invalidate();
        throw error;
      }

      if (startGeneration === generation) {
        generation += 1;
        pendingLoad = null;
        const finalState = nextState ?? snapshot.state;
        const finalTabGroups = nextTabGroups ?? snapshot.tabGroups;
        const finalControllerReadable =
          nextState === undefined ? snapshot.controllerReadable : true;
        const finalTabGroupsReadable =
          nextTabGroups === undefined ? snapshot.tabGroupsReadable : true;
        const finalStoredTabGroups =
          nextTabGroups === undefined
            ? snapshot.storedTabGroups
            : { exists: true, value: nextTabGroups };
        cache = withinCacheBounds(finalState)
          ? snapshotOf(
              {
                controllerReadable: finalControllerReadable,
                state: finalState,
                storedTabGroups: finalStoredTabGroups,
                tabGroups: finalTabGroups,
                tabGroupsReadable: finalTabGroupsReadable,
              },
              now() + DEFAULT_CACHE_TTL_MS
            )
          : null;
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
    tabGroups: LocalAgentTabGroups
  ): PersistedTabGroupSession[] => {
    const sessions: PersistedTabGroupSession[] = [];

    for (const controller of state.controllers) {
      for (const session of controller.sessions) {
        const membership = effectiveMembership(tabGroups, session);

        sessions.push({
          ended: false,
          ...(membership.groupId === undefined ? {} : { groupId: membership.groupId }),
          sessionHandle: session.sessionHandle,
          tabs: [...membership.tabs],
          title: session.title,
        });
      }
    }

    for (const session of state.endedSessions) {
      const membership = effectiveMembership(tabGroups, session);

      sessions.push({
        ended: true,
        endedAt: session.endedAt,
        ...(membership.groupId === undefined ? {} : { groupId: membership.groupId }),
        sessionHandle: session.sessionHandle,
        tabs: [...membership.tabs],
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

      return {
        next: {
          controllers: snapshot.state.controllers.filter(
            entry => entry.controllerId !== controllerId
          ),
          endedSessions: appendEnded(snapshot.state, droppedSessions, now()),
          revoked: refuse
            ? [...snapshot.state.revoked.filter(entry => entry !== controllerId), controllerId]
            : snapshot.state.revoked,
          stopped: refuse
            ? withStopped(snapshot.state.stopped, droppedSessions)
            : snapshot.state.stopped,
        },
        result: removed,
      };
    });

  return {
    closeSession: (controllerId, sessionHandle, options) =>
      runMutation(snapshot => {
        const discard = options?.discard === true;
        const controller = snapshot.controllersById.get(controllerId);

        if (controller === undefined) {
          return discard ? discardSession(snapshot.state, sessionHandle) : { result: false };
        }

        const closing = controller.sessions.find(
          session => session.sessionHandle === sessionHandle
        );

        if (closing === undefined) {
          return discard ? discardSession(snapshot.state, sessionHandle) : { result: false };
        }

        const remaining = controller.sessions.filter(
          session => session.sessionHandle !== sessionHandle
        );

        return {
          next: {
            ...snapshot.state,
            controllers: snapshot.state.controllers.map(entry =>
              entry.controllerId === controllerId ? replaceSessions(entry, remaining) : entry
            ),
            endedSessions: discard
              ? snapshot.state.endedSessions.filter(
                  session => session.sessionHandle !== sessionHandle
                )
              : appendEnded(snapshot.state, [closing], now()),
            stopped: discard
              ? snapshot.state.stopped.filter(handle => handle !== sessionHandle)
              : snapshot.state.stopped,
          },
          result: true,
        };
      }),

    invalidate,

    listControllers: async () => {
      const snapshot = await readSnapshot();

      return snapshot.state.controllers.map(copyController);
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

        return {
          next: {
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
          },
          result: { sessionHandle },
        };
      }),

    readTabGroupSessions: async () => {
      const snapshot = await readSnapshot();

      return snapshot.controllerReadable && snapshot.tabGroupsReadable
        ? tabGroupSessionsOf(snapshot.state, snapshot.tabGroups)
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

        return {
          next: {
            ...snapshot.state,
            controllers: [],
            endedSessions: appendEnded(snapshot.state, liveSessions, now()),
            stopped: withStopped(snapshot.state.stopped, revoked),
          },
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
        let { tabGroups } = snapshot;
        let tabGroupsChanged = false;
        const mutableTabGroups = (): LocalAgentTabGroups => {
          if (!tabGroupsChanged) {
            tabGroups = { ...snapshot.tabGroups };
            tabGroupsChanged = true;
          }

          return tabGroups;
        };
        const setMembership = (
          session: {
            readonly sessionHandle: string;
            readonly groupId?: number | undefined;
            readonly tabs?: readonly number[] | undefined;
          },
          membership: TabGroupMembership
        ): void => {
          const existing = Object.hasOwn(tabGroups, session.sessionHandle)
            ? tabGroups[session.sessionHandle]
            : undefined;

          if (existing === undefined) {
            if (!sameMembership(membershipOf(session), membership)) {
              mutableTabGroups()[session.sessionHandle] = membership;
            }

            return;
          }

          if (!sameMembership(existing, membership)) {
            mutableTabGroups()[session.sessionHandle] = membership;
          }
        };
        let controllersChanged = false;
        const controllers = state.controllers.map(controller => {
          let changed = false;
          const nextSessions: LocalAgentSession[] = [];

          for (const session of controller.sessions) {
            // The adopted handle's tabs now belong to a live session; its row must not survive.
            if (adopted.has(session.sessionHandle)) {
              changed = true;
            } else {
              const entry = entries.get(session.sessionHandle);

              if (entry === undefined) {
                nextSessions.push(session);
              } else {
                setMembership(session, membershipOfEntry(entry));

                if (entry.title === session.title) {
                  nextSessions.push(session);
                } else {
                  changed = true;
                  nextSessions.push({ ...session, title: entry.title });
                }
              }
            }
          }

          if (changed) {
            controllersChanged = true;
          }

          return changed ? replaceSessions(controller, nextSessions) : controller;
        });
        const liveHandles = new Set(
          controllers.flatMap(controller =>
            controller.sessions.map(session => session.sessionHandle)
          )
        );
        const endedSessions: LocalAgentEndedSession[] = [];

        for (const session of state.endedSessions) {
          if (!liveHandles.has(session.sessionHandle) && !adopted.has(session.sessionHandle)) {
            endedSessions.push(session);

            const entry = entries.get(session.sessionHandle);

            // A stale snapshot may still report a removed handle live; only browser ended state refreshes tabs.
            // Only the registry creates or retires ended rows.
            if (entry !== undefined && entry.ended) {
              setMembership(session, membershipOfEntry(entry));
            }
          }
        }

        const endedChanged = endedSessions.length !== state.endedSessions.length;
        const registryChanged = controllersChanged || endedChanged;
        const nextState = registryChanged ? { ...state, controllers, endedSessions } : undefined;
        const resultState = nextState ?? state;

        if (nextState === undefined) {
          const handles = new Set<string>();

          for (const controller of resultState.controllers) {
            for (const session of controller.sessions) {
              handles.add(session.sessionHandle);
            }
          }

          for (const session of resultState.endedSessions) {
            handles.add(session.sessionHandle);
          }

          for (const handle of Object.keys(tabGroups)) {
            if (!handles.has(handle)) {
              mutableTabGroups();
              delete tabGroups[handle];
            }
          }
        }

        return {
          ...(nextState === undefined ? {} : { next: nextState }),
          ...(tabGroupsChanged ? { nextTabGroups: tabGroups } : {}),
          result: tabGroupSessionsOf(resultState, tabGroups),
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
