/* eslint-disable max-lines, typescript-eslint/consistent-type-definitions -- The watched controller record holds controllers, refusals and stopped handles while tab membership lives separately, and every write must keep them consistent; AGENTS.md prefers type over interface. */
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
/** Mutable per-session tab membership, kept out of the watched controller record. */
export const LOCAL_AGENT_SESSION_TABS_STORAGE_KEY = 'session:kiloLocalAgentSessionTabs';
export const localAgentSessionTabsSchema = z.record(z.string(), z.array(z.number().int()));
export type LocalAgentSessionTabs = z.infer<typeof localAgentSessionTabsSchema>;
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
    /**
     * Handles whose inline tabs were written while the dedicated map was
     * unreadable, so they take precedence over that map once it is readable.
     */
    inlineTabOverrides: z.array(z.string()).default([]),
    /* Controllers the user disconnected. The hub announces them again after every
       reconnect, so they stay refused until their CLI connection ends. */
    revoked: z.array(z.uuid()).default([]),
    /** Handles a Stop all, a switch-off or a Disconnect ended, oldest first. */
    stopped: z.array(z.string()).default([]),
  })
  .strip();

const inlineTabsPresenceSchema = z.object({
  controllers: z
    .array(
      z.object({
        sessions: z
          .array(
            z.object({
              tabs: z.unknown().optional(),
            })
          )
          .optional(),
      })
    )
    .optional(),
  endedSessions: z
    .array(
      z.object({
        tabs: z.unknown().optional(),
      })
    )
    .optional(),
});

const hasInlineTabs = (raw: unknown): boolean => {
  const parsed = inlineTabsPresenceSchema.safeParse(raw);

  if (!parsed.success) {
    return false;
  }

  return (
    (parsed.data.controllers ?? []).some(controller =>
      (controller.sessions ?? []).some(session => session.tabs !== undefined)
    ) || (parsed.data.endedSessions ?? []).some(session => session.tabs !== undefined)
  );
};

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
   * Writes tab-group state into the canonical record without adding a second
   * store, and answers the resulting canonical session list.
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
  inlineTabOverrides: [],
  revoked: [],
  stopped: [],
});

const applyTabMembership = (
  state: LocalAgentRegistryState,
  tabsByHandle: LocalAgentSessionTabs
): LocalAgentRegistryState => {
  const hasTabs = (sessionHandle: string): boolean => Object.hasOwn(tabsByHandle, sessionHandle);

  return {
    ...state,
    controllers: state.controllers.map(controller => ({
      ...controller,
      sessions: controller.sessions.map(session =>
        hasTabs(session.sessionHandle)
          ? { ...session, tabs: [...(tabsByHandle[session.sessionHandle] ?? [])] }
          : session
      ),
    })),
    endedSessions: state.endedSessions.map(session =>
      hasTabs(session.sessionHandle)
        ? { ...session, tabs: [...(tabsByHandle[session.sessionHandle] ?? [])] }
        : session
    ),
  };
};

const sameNumbers = (first: readonly number[], second: readonly number[]): boolean =>
  first.length === second.length && first.every((value, index) => value === second[index]);

const tabsMapOf = (state: LocalAgentRegistryState): LocalAgentSessionTabs => {
  const tabs: LocalAgentSessionTabs = {};

  for (const controller of state.controllers) {
    for (const session of controller.sessions) {
      if (session.tabs !== undefined) {
        tabs[session.sessionHandle] = [...session.tabs];
      }
    }
  }

  for (const session of state.endedSessions) {
    tabs[session.sessionHandle] = [...session.tabs];
  }

  return tabs;
};

/** True when the dedicated map already has the same entry for every merged handle. */
const tabsCovered = (dedicated: LocalAgentSessionTabs, state: LocalAgentRegistryState): boolean =>
  Object.entries(tabsMapOf(state)).every(
    ([handle, tabs]) =>
      Object.hasOwn(dedicated, handle) && sameNumbers(dedicated[handle] ?? [], tabs)
  );

type LoadedRegistryState = {
  readonly readable: boolean;
  readonly state: LocalAgentRegistryState;
  /** Whether the stored controller record still carries inline tabs. */
  readonly inlineTabs: boolean;
  /** Whether the dedicated key already holds every tab entry in `state`. */
  readonly tabsPersisted: boolean;
  /** Whether the dedicated key existed in a parseable form, so rollback restores it. */
  readonly tabsKeyPresent: boolean;
  /** Whether reading the dedicated key failed, so its contents are unknown. */
  readonly tabsReadFailed: boolean;
};

const loadRegistryState = async (storage: LocalAgentStorageArea): Promise<LoadedRegistryState> => {
  // Both keys load together so legacy inline tabs remain a fallback until the
  // Dedicated tab membership key has an entry for that handle.
  const [rawControllers, tabsRead] = await Promise.all([
    storage.getItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY),
    Promise.resolve()
      .then(() => storage.getItem(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
      .then(
        value => ({ ok: true as const, value }),
        () => ({ ok: false as const })
      ),
  ]);
  const parsed = localAgentControllersSchema.safeParse(rawControllers);
  const parsedTabs = tabsRead.ok ? localAgentSessionTabsSchema.safeParse(tabsRead.value) : null;
  const tabsKeyPresent = parsedTabs !== null && parsedTabs.success;
  const tabsReadFailed = !tabsRead.ok;

  if (!parsed.success) {
    return {
      inlineTabs: false,
      readable: false,
      state: emptyRegistryState(),
      tabsKeyPresent,
      tabsPersisted: false,
      tabsReadFailed,
    };
  }

  const dedicatedTabs = parsedTabs !== null && parsedTabs.success ? parsedTabs.data : {};
  const inlineTabsByHandle = tabsMapOf(parsed.data);
  const inlineTabOverrides = parsed.data.inlineTabOverrides.filter(handle =>
    Object.hasOwn(inlineTabsByHandle, handle)
  );
  const overrideHandles = new Set(inlineTabOverrides);
  const readableDedicatedTabs = Object.fromEntries(
    Object.entries(dedicatedTabs).filter(([handle]) => !overrideHandles.has(handle))
  );
  const state = {
    ...applyTabMembership(parsed.data, readableDedicatedTabs),
    inlineTabOverrides,
  };

  return {
    inlineTabs: hasInlineTabs(rawControllers),
    readable: true,
    state,
    tabsKeyPresent,
    tabsPersisted:
      tabsKeyPresent && inlineTabOverrides.length === 0 && tabsCovered(dedicatedTabs, state),
    tabsReadFailed,
  };
};

const sameTabsMap = (first: LocalAgentSessionTabs, second: LocalAgentSessionTabs): boolean => {
  const firstKeys = Object.keys(first);

  if (firstKeys.length !== Object.keys(second).length) {
    return false;
  }

  return firstKeys.every(
    key => Object.hasOwn(second, key) && sameNumbers(first[key] ?? [], second[key] ?? [])
  );
};

/** The watched record carries metadata only; tabs live in the dedicated key. */
const withoutTabs = (
  state: LocalAgentRegistryState
): z.input<typeof localAgentControllersSchema> => {
  const { inlineTabOverrides: _inlineTabOverrides, ...metadata } = state;

  return {
    ...metadata,
    controllers: state.controllers.map(controller => ({
      ...controller,
      sessions: controller.sessions.map(session => {
        const { tabs: _tabs, ...sessionMetadata } = session;

        return sessionMetadata;
      }),
    })),
    endedSessions: state.endedSessions.map(session => {
      const { tabs: _tabs, ...sessionMetadata } = session;

      return sessionMetadata;
    }),
  };
};

const sameStringList = (first: readonly string[], second: readonly string[]): boolean =>
  first.length === second.length && first.every((value, index) => value === second[index]);

/** Compares the watched controller record independently of mutable tab membership. */
const sameRegistryMetadata = (
  first: LocalAgentRegistryState,
  second: LocalAgentRegistryState
): boolean => {
  if (
    !sameStringList(first.inlineTabOverrides, second.inlineTabOverrides) ||
    !sameStringList(first.revoked, second.revoked) ||
    !sameStringList(first.stopped, second.stopped) ||
    first.controllers.length !== second.controllers.length ||
    first.endedSessions.length !== second.endedSessions.length
  ) {
    return false;
  }

  for (let index = 0; index < first.controllers.length; index += 1) {
    const left = first.controllers[index];
    const right = second.controllers[index];

    if (
      left === undefined ||
      right === undefined ||
      left.connectedAt !== right.connectedAt ||
      left.controllerId !== right.controllerId ||
      left.hubId !== right.hubId ||
      left.transport !== right.transport ||
      left.sessions.length !== right.sessions.length
    ) {
      return false;
    }

    for (let sessionIndex = 0; sessionIndex < left.sessions.length; sessionIndex += 1) {
      const leftSession = left.sessions[sessionIndex];
      const rightSession = right.sessions[sessionIndex];

      if (
        leftSession === undefined ||
        rightSession === undefined ||
        leftSession.cliVersion !== rightSession.cliVersion ||
        leftSession.cwd !== rightSession.cwd ||
        leftSession.groupId !== rightSession.groupId ||
        leftSession.openedAt !== rightSession.openedAt ||
        leftSession.sessionHandle !== rightSession.sessionHandle ||
        leftSession.sessionId !== rightSession.sessionId ||
        leftSession.title !== rightSession.title
      ) {
        return false;
      }
    }
  }

  for (let index = 0; index < first.endedSessions.length; index += 1) {
    const left = first.endedSessions[index];
    const right = second.endedSessions[index];

    if (
      left === undefined ||
      right === undefined ||
      left.endedAt !== right.endedAt ||
      left.groupId !== right.groupId ||
      left.sessionHandle !== right.sessionHandle ||
      left.title !== right.title
    ) {
      return false;
    }
  }

  return true;
};

const withStopped = (
  stopped: readonly string[],
  sessions: readonly { readonly sessionHandle: string }[]
): string[] =>
  [...stopped, ...sessions.map(session => session.sessionHandle)].slice(-STOPPED_SESSION_LIMIT);

export const loadLocalAgentControllers = async (
  storage: LocalAgentStorageArea
): Promise<LocalAgentController[]> => {
  // The connected-agents list only needs the watched controller record; tab
  // Membership lives in a separate key and is read by the registry snapshot.
  const raw = await storage.getItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY);
  const parsed = localAgentControllersSchema.safeParse(raw);

  return parsed.success ? parsed.data.controllers : [];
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
  entry: PersistedTabGroupSession
): LocalAgentSession => {
  const tabsChanged = !sameNumbers(session.tabs ?? [], entry.tabs);
  const tabs = tabsChanged ? entry.tabs : session.tabs;

  return {
    cliVersion: session.cliVersion,
    cwd: session.cwd,
    ...(entry.groupId === undefined ? {} : { groupId: entry.groupId }),
    openedAt: session.openedAt,
    sessionHandle: session.sessionHandle,
    sessionId: session.sessionId,
    ...(tabs === undefined ? {} : { tabs: [...tabs] }),
    title: entry.title,
  };
};

const sameTabGroupState = (session: LocalAgentSession, entry: PersistedTabGroupSession): boolean =>
  session.groupId === entry.groupId &&
  session.title === entry.title &&
  sameNumbers(session.tabs ?? [], entry.tabs);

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
  readonly controllersById: Map<string, LocalAgentController>;
  readonly expiresAt: number;
  readonly readable: boolean;
  readonly revoked: Set<string>;
  readonly sessionOwners: Map<string, string>;
  readonly state: LocalAgentRegistryState;
  readonly stopped: Set<string>;
  readonly inlineTabs: boolean;
  readonly tabsKeyPresent: boolean;
  readonly tabsPersisted: boolean;
  readonly tabsReadFailed: boolean;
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

const snapshotOf = (
  state: LocalAgentRegistryState,
  options: {
    readonly expiresAt: number;
    readonly readable?: boolean;
    readonly inlineTabs?: boolean;
    readonly tabs?: {
      readonly keyPresent: boolean;
      readonly persisted: boolean;
      readonly readFailed?: boolean;
    };
  }
): RegistrySnapshot => {
  const readable = options.readable ?? true;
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
    expiresAt: options.expiresAt,
    inlineTabs: options.inlineTabs ?? false,
    readable,
    revoked: new Set(state.revoked),
    sessionOwners,
    state,
    stopped: new Set(state.stopped),
    tabsKeyPresent: options.tabs?.keyPresent ?? false,
    tabsPersisted: options.tabs?.persisted ?? false,
    tabsReadFailed: options.tabs?.readFailed ?? false,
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
    state: LocalAgentRegistryState,
    keepInlineTabs: boolean
  ): Promise<void> => {
    await storage.setItem(
      LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
      keepInlineTabs ? state : withoutTabs(state)
    );
  };

  const writeSessionTabs = async (state: LocalAgentRegistryState): Promise<void> => {
    await storage.setItem(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, tabsMapOf(state));
  };

  const restoreSessionTabs = async (
    previousTabs: LocalAgentSessionTabs,
    keyPresent: boolean
  ): Promise<void> => {
    try {
      if (keyPresent) {
        await storage.setItem(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, previousTabs);

        return;
      }

      await storage.removeItem(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY);
    } catch {
      // Keep the original failure; invalidation makes the next read reload storage.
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
      const { inlineTabs, readable, state, tabsKeyPresent, tabsPersisted, tabsReadFailed } =
        await loadRegistryState(storage);
      const snapshot = snapshotOf(state, {
        expiresAt: now() + DEFAULT_CACHE_TTL_MS,
        inlineTabs,
        readable,
        tabs: {
          keyPresent: tabsKeyPresent,
          persisted: tabsPersisted,
          readFailed: tabsReadFailed,
        },
      });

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
    task: (
      snapshot: RegistrySnapshot
    ) =>
      | { next?: LocalAgentRegistryState; result: Value }
      | Promise<{ next?: LocalAgentRegistryState; result: Value }>
  ): Promise<Value> => {
    const result = runExclusive.enqueue(async (): Promise<Value> => {
      const startGeneration = generation;
      const snapshot = await getSnapshot();
      const { next, result: value } = await task(snapshot);

      if (next !== undefined) {
        const previousTabs = tabsMapOf(snapshot.state);
        const nextTabs = tabsMapOf(next);
        const { tabsReadFailed } = snapshot;
        let nextState = next;

        if (tabsReadFailed) {
          // Inline tabs written while the dedicated key is unreadable must win
          // Over its stale entries when a later read succeeds.
          const presentHandles = new Set(Object.keys(nextTabs));
          const overrides = snapshot.state.inlineTabOverrides.filter(handle =>
            presentHandles.has(handle)
          );
          const overrideHandles = new Set(overrides);

          for (const [handle, tabs] of Object.entries(nextTabs)) {
            const previous = previousTabs[handle];
            // Absent tab entries mean unknown while the dedicated key is
            // Unreadable; ending a session materializes [] without a tab change.
            const changedTabs =
              previous === undefined ? tabs.length > 0 : !sameNumbers(previous, tabs);

            if (!overrideHandles.has(handle) && changedTabs) {
              overrides.push(handle);
              overrideHandles.add(handle);
            }
          }

          nextState = { ...next, inlineTabOverrides: overrides };
        } else if (next.inlineTabOverrides.length > 0) {
          nextState = { ...next, inlineTabOverrides: [] };
        }

        const metadataChanged = !sameRegistryMetadata(snapshot.state, nextState);
        const tabsChanged = !sameTabsMap(previousTabs, nextTabs);
        // A metadata write strips inline tabs, so the dedicated key must hold
        // The full map first whenever it does not already cover every handle.
        // While the dedicated key is unreadable, its contents are unknown:
        // Leave it untouched and keep tabs inline in the controller record.
        const writeMetadata =
          metadataChanged || (tabsChanged && (snapshot.inlineTabs || tabsReadFailed));
        const writeTabs =
          !tabsReadFailed && (tabsChanged || (writeMetadata && !snapshot.tabsPersisted));

        if (metadataChanged || tabsChanged) {
          let wroteTabs = false;

          try {
            if (writeTabs) {
              await writeSessionTabs(nextState);
              wroteTabs = true;
            }

            if (writeMetadata) {
              await writeState(nextState, tabsReadFailed);
            }
          } catch (error) {
            if (wroteTabs && writeMetadata) {
              await restoreSessionTabs(previousTabs, snapshot.tabsKeyPresent);
            }

            invalidate();
            throw error;
          }

          if (startGeneration === generation) {
            generation += 1;
            pendingLoad = null;
            cache = withinCacheBounds(nextState)
              ? snapshotOf(nextState, {
                  expiresAt: now() + DEFAULT_CACHE_TTL_MS,
                  inlineTabs: tabsReadFailed,
                  readable: true,
                  tabs: tabsReadFailed
                    ? { keyPresent: false, persisted: false, readFailed: true }
                    : { keyPresent: true, persisted: true, readFailed: false },
                })
              : null;
          }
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
  const tabGroupSessionsOf = (state: LocalAgentRegistryState): PersistedTabGroupSession[] => {
    const sessions: PersistedTabGroupSession[] = [];

    for (const controller of state.controllers) {
      for (const session of controller.sessions) {
        sessions.push({
          ended: false,
          ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
          sessionHandle: session.sessionHandle,
          tabs: session.tabs === undefined ? [] : [...session.tabs],
          title: session.title,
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

      return {
        next: {
          controllers: snapshot.state.controllers.filter(
            entry => entry.controllerId !== controllerId
          ),
          endedSessions: appendEnded(snapshot.state, droppedSessions, now()),
          inlineTabOverrides: snapshot.state.inlineTabOverrides,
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

      return snapshot.readable ? tabGroupSessionsOf(snapshot.state) : undefined;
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
              } else if (sameTabGroupState(session, entry)) {
                nextSessions.push(session);
              } else {
                changed = true;
                nextSessions.push(withTabGroupState(session, entry));
              }
            }
          }

          return changed ? replaceSessions(controller, nextSessions) : controller;
        });
        const liveHandles = new Set(
          controllers.flatMap(controller =>
            controller.sessions.map(session => session.sessionHandle)
          )
        );
        const endedSessions = state.endedSessions
          .filter(
            session =>
              !liveHandles.has(session.sessionHandle) && !adopted.has(session.sessionHandle)
          )
          .map(session => {
            const entry = entries.get(session.sessionHandle);

            // A stale snapshot may still report a removed handle live; only browser ended state refreshes tabs.
            // Only the registry creates or retires ended rows.
            if (entry === undefined || !entry.ended) {
              return session;
            }

            if (session.groupId === entry.groupId && sameNumbers(session.tabs, entry.tabs)) {
              return session;
            }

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

            return ended;
          });
        const nextState = { ...state, controllers, endedSessions };

        return {
          next: nextState,
          result: tabGroupSessionsOf(nextState),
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
