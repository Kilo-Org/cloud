/* eslint-disable max-lines, typescript-eslint/consistent-type-definitions -- One storage record holds the controllers, the refused controllers and the stopped handles, and every write must keep all three; AGENTS.md prefers type over interface. */
import { z } from 'zod';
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
/** Enough disconnected controllers for every CLI the user could have running at once. */
const REVOKED_CONTROLLER_LIMIT = 64;
/** What a disconnected controller's calls answer, with the `user_stopped` code. */
export const LOCAL_AGENT_DISCONNECTED_MESSAGE = 'The user disconnected this agent.';
/** Enough stopped handles to answer a CLI that raced its own revoke, and nothing more. */
const STOPPED_SESSION_LIMIT = 256;
/** How long a warm mirror serves lookups before the next read revalidates against storage. */
const REGISTRY_CACHE_TTL_MS = 30_000;
/** Larger states are served without retaining an unbounded in-memory mirror. */
const MIRROR_CONTROLLER_LIMIT = 256;
const MIRROR_SESSION_LIMIT = 1024;

export type LocalAgentSessionInput = {
  sessionId: string;
  title: string;
  cwd: string;
  cliVersion: string;
};

export type LocalAgentConnectedAgent = {
  controllerId: string;
  transport: LocalAgentTransport;
  sessionHandle: string;
  sessionId: string;
  title: string;
  cwd: string;
  cliVersion: string;
};

const sessionSchema = z.object({
  cliVersion: z.string(),
  cwd: z.string(),
  openedAt: z.number(),
  sessionHandle: z.uuid(),
  sessionId: z.string(),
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
    /* Controllers the user disconnected. The hub announces them again after every
       reconnect, so they stay refused until their CLI connection ends. */
    revoked: z.array(z.uuid()).default([]),
    /** Handles a Stop all, a switch-off or a Disconnect ended, oldest first. */
    stopped: z.array(z.string()).default([]),
  })
  .strip();

export type LocalAgentSession = z.infer<typeof sessionSchema>;

export type LocalAgentController = z.infer<typeof controllerSchema>;

type LocalAgentRegistryState = z.infer<typeof localAgentControllersSchema>;

export type LocalAgentControllerRegistry = {
  listControllers(): Promise<LocalAgentController[]>;
  listConnectedAgents(): Promise<LocalAgentConnectedAgent[]>;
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
  closeSession(controllerId: string, sessionHandle: string): Promise<boolean>;
  /** The controller that opened a session; undefined when no row holds that handle. */
  sessionOwner(sessionHandle: string): Promise<string | undefined>;
  /**
   * Removes every session (and its controller), remembers their handles as
   * stopped by the user, and reports what was revoked.
   */
  takeAllSessions(): Promise<{ controllerId: string; sessionHandle: string }[]>;
  /** Whether a Stop all, a switch-off or a Disconnect ended this handle; false when storage cannot be read. */
  wasStopped(sessionHandle: string): Promise<boolean>;
  /** Drops the cached mirror so the next read reloads from storage. */
  invalidate(): Promise<void>;
};

const loadRegistryState = async (
  storage: LocalAgentStorageArea
): Promise<LocalAgentRegistryState> => {
  const parsed = localAgentControllersSchema.safeParse(
    await storage.getItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
  );

  return parsed.success ? parsed.data : { controllers: [], revoked: [], stopped: [] };
};

const withStopped = (
  stopped: readonly string[],
  sessions: readonly { readonly sessionHandle: string }[]
): string[] =>
  [...stopped, ...sessions.map(session => session.sessionHandle)].slice(-STOPPED_SESSION_LIMIT);

export const loadLocalAgentControllers = async (
  storage: LocalAgentStorageArea
): Promise<LocalAgentController[]> => {
  const { controllers } = await loadRegistryState(storage);

  return controllers;
};

const connectedAgentsOf = (controllers: LocalAgentController[]): LocalAgentConnectedAgent[] =>
  controllers.flatMap(controller =>
    controller.sessions.map(session => ({
      cliVersion: session.cliVersion,
      controllerId: controller.controllerId,
      cwd: session.cwd,
      sessionHandle: session.sessionHandle,
      sessionId: session.sessionId,
      title: session.title,
      transport: controller.transport,
    }))
  );

export const loadLocalAgentConnectedAgents = async (
  storage: LocalAgentStorageArea
): Promise<LocalAgentConnectedAgent[]> =>
  connectedAgentsOf(await loadLocalAgentControllers(storage));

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

const cloneController = (controller: LocalAgentController): LocalAgentController => ({
  ...controller,
  sessions: controller.sessions.map(session => ({ ...session })),
});

type RegistryMirror = {
  state: LocalAgentRegistryState;
  sessionOwners: Map<string, string>;
  stoppedSet: Set<string>;
  loadedAt: number;
};

const buildMirror = (state: LocalAgentRegistryState, loadedAt: number): RegistryMirror | null => {
  if (
    state.controllers.length > MIRROR_CONTROLLER_LIMIT ||
    state.revoked.length > REVOKED_CONTROLLER_LIMIT ||
    state.stopped.length > STOPPED_SESSION_LIMIT
  ) {
    return null;
  }

  const sessionOwners = new Map<string, string>();
  let sessionCount = 0;

  for (const controller of state.controllers) {
    sessionCount += controller.sessions.length;

    if (sessionCount > MIRROR_SESSION_LIMIT) {
      return null;
    }

    for (const session of controller.sessions) {
      sessionOwners.set(session.sessionHandle, controller.controllerId);
    }
  }

  return {
    loadedAt,
    sessionOwners,
    state,
    stoppedSet: new Set(state.stopped),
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
  let mirror: RegistryMirror | null = null;
  let generation = 0;
  let pendingMutations = 0;
  let writeTail: Promise<void> = Promise.resolve();
  let inflightHydration: { generation: number; promise: Promise<LocalAgentRegistryState> } | null =
    null;

  const freshMirror = (): RegistryMirror | null => {
    if (mirror === null) {
      return null;
    }

    if (now() - mirror.loadedAt >= REGISTRY_CACHE_TTL_MS) {
      mirror = null;
      return null;
    }

    return mirror;
  };

  const waitForWrites = async (): Promise<void> => {
    let draining = pendingMutations > 0;

    while (draining) {
      // eslint-disable-next-line no-await-in-loop -- wait for the serialized write queue to drain
      await writeTail;
      draining = pendingMutations > 0;
    }
  };

  const loadSharedState = (): Promise<LocalAgentRegistryState> => {
    if (inflightHydration !== null && inflightHydration.generation === generation) {
      return inflightHydration.promise;
    }

    const startedAt = generation;
    const promise = (async (): Promise<LocalAgentRegistryState> => {
      try {
        const state = await loadRegistryState(storage);

        if (startedAt === generation && pendingMutations === 0) {
          mirror = buildMirror(state, now());
        }

        return state;
      } finally {
        if (inflightHydration?.generation === startedAt) {
          inflightHydration = null;
        }
      }
    })();

    inflightHydration = { generation: startedAt, promise };

    return promise;
  };

  const readState = async (): Promise<LocalAgentRegistryState> => {
    await waitForWrites();
    const cached = freshMirror();

    return cached === null ? loadSharedState() : cached.state;
  };

  const swallowWriteFailure = async (result: Promise<unknown>): Promise<void> => {
    try {
      await result;
    } catch {
      // The mutation's caller observes the failure; later queued writes still run.
    }
  };

  const runWrite = <Value>(task: () => Promise<Value>): Promise<Value> => {
    const previous = writeTail;
    pendingMutations += 1;
    const result = (async (): Promise<Value> => {
      try {
        await previous;
        generation += 1;
        return await task();
      } catch (error) {
        mirror = null;
        generation += 1;
        throw error;
      } finally {
        pendingMutations -= 1;
      }
    })();

    writeTail = swallowWriteFailure(result);

    return result;
  };

  const loadStateForMutation = (): Promise<LocalAgentRegistryState> => {
    const cached = freshMirror();

    return cached === null ? loadRegistryState(storage) : Promise.resolve(cached.state);
  };

  const writeState = async (state: LocalAgentRegistryState): Promise<void> => {
    const startedAt = generation;
    await storage.setItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, state);

    // An invalidation during the write must not be defeated by a stale mirror.
    if (startedAt === generation) {
      mirror = buildMirror(state, now());
    }
  };

  /**
   * Drops the controller's row; `refuse` keeps it out until its CLI connection
   * ends and remembers its sessions as stopped by the user.
   */
  const dropController = (controllerId: string, refuse: boolean) =>
    runWrite(async () => {
      const state = await loadStateForMutation();
      const removed = state.controllers.find(entry => entry.controllerId === controllerId) ?? null;
      const revoked = state.revoked.filter(entry => entry !== controllerId);

      await writeState({
        controllers: state.controllers.filter(entry => entry.controllerId !== controllerId),
        revoked: refuse ? [...revoked, controllerId].slice(-REVOKED_CONTROLLER_LIMIT) : revoked,
        stopped: refuse ? withStopped(state.stopped, removed?.sessions ?? []) : state.stopped,
      });

      return removed;
    });

  return {
    closeSession: (controllerId, sessionHandle) =>
      runWrite(async () => {
        const state = await loadStateForMutation();
        const controller = state.controllers.find(entry => entry.controllerId === controllerId);
        const remaining = controller?.sessions.filter(
          session => session.sessionHandle !== sessionHandle
        );

        if (controller === undefined || remaining === undefined) {
          return false;
        }

        const closed = remaining.length !== controller.sessions.length;

        if (closed) {
          await writeState({
            ...state,
            controllers: state.controllers.map(entry =>
              entry.controllerId === controllerId ? replaceSessions(entry, remaining) : entry
            ),
          });
        }

        return closed;
      }),

    invalidate: async () => {
      generation += 1;
      mirror = null;
      inflightHydration = null;

      await waitForWrites();
      generation += 1;
      mirror = null;
      inflightHydration = null;
    },

    listConnectedAgents: async () => {
      const state = await readState();
      return connectedAgentsOf(state.controllers);
    },

    listControllers: async () => {
      const state = await readState();
      return state.controllers.map(cloneController);
    },

    openSession: (controllerId, input) =>
      runWrite(async () => {
        const state = await loadStateForMutation();
        const controller = state.controllers.find(entry => entry.controllerId === controllerId);

        if (controller === undefined) {
          throw state.revoked.includes(controllerId)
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
        await writeState({
          ...state,
          controllers: state.controllers.map(entry =>
            entry.controllerId === controllerId
              ? replaceSessions(entry, [
                  ...entry.sessions,
                  { ...input, openedAt: now(), sessionHandle },
                ])
              : entry
          ),
        });

        return { sessionHandle };
      }),

    registerController: input =>
      runWrite(async () => {
        const state = await loadStateForMutation();

        if (state.revoked.includes(input.controllerId)) {
          return false;
        }

        const existing = state.controllers.find(entry => entry.controllerId === input.controllerId);
        const next: LocalAgentController = existing ?? {
          connectedAt: now(),
          controllerId: input.controllerId,
          sessions: [],
          transport: input.transport,
          ...(input.hubId === undefined ? {} : { hubId: input.hubId }),
        };

        await writeState({
          ...state,
          controllers: [
            ...state.controllers.filter(entry => entry.controllerId !== input.controllerId),
            next,
          ],
        });

        return true;
      }),

    removeController: controllerId => dropController(controllerId, false),

    revokeController: controllerId => dropController(controllerId, true),

    sessionOwner: async sessionHandle => {
      if (pendingMutations === 0) {
        const cached = freshMirror();

        if (cached !== null) {
          return cached.sessionOwners.get(sessionHandle);
        }
      }

      await waitForWrites();
      const afterWait = freshMirror();

      if (afterWait !== null) {
        return afterWait.sessionOwners.get(sessionHandle);
      }

      const state = await loadSharedState();

      return state.controllers.find(controller =>
        controller.sessions.some(session => session.sessionHandle === sessionHandle)
      )?.controllerId;
    },

    takeAllSessions: () =>
      runWrite(async () => {
        const state = await loadStateForMutation();
        const revoked = state.controllers.flatMap(controller =>
          controller.sessions.map(session => ({
            controllerId: controller.controllerId,
            sessionHandle: session.sessionHandle,
          }))
        );

        await writeState({
          ...state,
          controllers: [],
          stopped: withStopped(state.stopped, revoked),
        });

        return revoked;
      }),

    wasStopped: async sessionHandle => {
      if (pendingMutations === 0) {
        const cached = freshMirror();

        if (cached !== null) {
          return cached.stoppedSet.has(sessionHandle);
        }
      }

      // Every request asks this first: storage trouble must not turn every agent call into an internal error.
      try {
        await waitForWrites();
        const afterWait = freshMirror();

        if (afterWait !== null) {
          return afterWait.stoppedSet.has(sessionHandle);
        }

        const { stopped } = await loadSharedState();

        return stopped.includes(sessionHandle);
      } catch {
        return false;
      }
    },
  };
};
