/* eslint-disable max-lines, typescript-eslint/consistent-type-definitions -- One storage record holds the controllers, the refused controllers and the stopped handles, and every write must keep all three; AGENTS.md prefers type over interface. */
import { z } from 'zod';
import type { LocalAgentTransport } from './envelope';
import { LocalAgentRpcError, LOCAL_AGENT_ERROR_CODES } from './jsonrpc';
import { createSerialTaskQueue } from './storage';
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

export const createLocalAgentControllerRegistry = ({
  createHandle,
  now,
  storage,
}: {
  createHandle: () => string;
  now: () => number;
  storage: LocalAgentStorageArea;
}): LocalAgentControllerRegistry => {
  const runSerial = createSerialTaskQueue();

  const writeState = async (state: LocalAgentRegistryState): Promise<void> => {
    await storage.setItem(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, state);
  };

  let current: LocalAgentRegistryState | null = null;
  let hydration: Promise<LocalAgentRegistryState> | null = null;
  /* Settles after every scheduled write, so readers see linearizable state. */
  let writeTail: Promise<void> = Promise.resolve();
  const revokedSet = new Set<string>();
  const stoppedSet = new Set<string>();
  const sessionOwners = new Map<string, string>();

  const adopt = (state: LocalAgentRegistryState): LocalAgentRegistryState => {
    current = state;
    revokedSet.clear();
    for (const controllerId of state.revoked) {
      revokedSet.add(controllerId);
    }
    stoppedSet.clear();
    for (const sessionHandle of state.stopped) {
      stoppedSet.add(sessionHandle);
    }
    sessionOwners.clear();
    for (const controller of state.controllers) {
      for (const session of controller.sessions) {
        sessionOwners.set(session.sessionHandle, controller.controllerId);
      }
    }

    return state;
  };

  const hydrate = (): Promise<LocalAgentRegistryState> => {
    if (current !== null) {
      return Promise.resolve(current);
    }

    hydration ??= (async () => {
      try {
        return adopt(await loadRegistryState(storage));
      } finally {
        hydration = null;
      }
    })();

    return hydration;
  };

  const awaitQuietly = async (promise: Promise<unknown>): Promise<void> => {
    try {
      await promise;
    } catch {
      // Callers observe the rejection through the original promise.
    }
  };

  const runExclusive = <Value>(
    task: (
      state: LocalAgentRegistryState
    ) =>
      | { next?: LocalAgentRegistryState; value: Value }
      | Promise<{ next?: LocalAgentRegistryState; value: Value }>
  ): Promise<Value> => {
    const result = runSerial(async (): Promise<Value> => {
      const state = await hydrate();
      const { next, value } = await task(state);

      if (next === undefined) {
        return value;
      }

      // Persist before committing: a failed write leaves memory at the last persisted state.
      await writeState(next);
      adopt(next);

      return value;
    });

    writeTail = awaitQuietly(result);

    return result;
  };

  const read = async <Value>(reader: (state: LocalAgentRegistryState) => Value): Promise<Value> => {
    await writeTail;

    return reader(await hydrate());
  };

  /**
   * Drops the controller's row; `refuse` keeps it out until its CLI connection
   * ends and remembers its sessions as stopped by the user.
   */
  const dropController = (
    controllerId: string,
    refuse: boolean
  ): Promise<LocalAgentController | null> =>
    runExclusive(state => {
      const removed = state.controllers.find(entry => entry.controllerId === controllerId) ?? null;
      const revoked = state.revoked.filter(entry => entry !== controllerId);
      const nextRevoked = refuse
        ? [...revoked, controllerId].slice(-REVOKED_CONTROLLER_LIMIT)
        : revoked;
      const nextStopped = refuse
        ? withStopped(state.stopped, removed?.sessions ?? [])
        : state.stopped;
      const changed =
        removed !== null ||
        nextRevoked.length !== state.revoked.length ||
        nextRevoked.some((entry, index) => entry !== state.revoked[index]) ||
        nextStopped.length !== state.stopped.length ||
        nextStopped.some((entry, index) => entry !== state.stopped[index]);

      if (!changed) {
        return { value: null };
      }

      return {
        next: {
          controllers: state.controllers.filter(entry => entry.controllerId !== controllerId),
          revoked: nextRevoked,
          stopped: nextStopped,
        },
        value: removed,
      };
    });

  return {
    closeSession: (controllerId, sessionHandle) =>
      runExclusive(state => {
        const controller = state.controllers.find(entry => entry.controllerId === controllerId);
        const remaining = controller?.sessions.filter(
          session => session.sessionHandle !== sessionHandle
        );

        if (controller === undefined || remaining === undefined) {
          return { value: false };
        }

        if (remaining.length === controller.sessions.length) {
          return { value: false };
        }

        return {
          next: {
            ...state,
            controllers: state.controllers.map(entry =>
              entry.controllerId === controllerId ? replaceSessions(entry, remaining) : entry
            ),
          },
          value: true,
        };
      }),

    listConnectedAgents: () => read(state => connectedAgentsOf(state.controllers)),

    listControllers: () => read(state => [...state.controllers]),

    openSession: (controllerId, input) =>
      runExclusive(state => {
        const controller = state.controllers.find(entry => entry.controllerId === controllerId);

        if (controller === undefined) {
          throw revokedSet.has(controllerId)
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
            ...state,
            controllers: state.controllers.map(entry =>
              entry.controllerId === controllerId
                ? replaceSessions(entry, [
                    ...entry.sessions,
                    { ...input, openedAt: now(), sessionHandle },
                  ])
                : entry
            ),
          },
          value: { sessionHandle },
        };
      }),

    registerController: input =>
      runExclusive(state => {
        if (revokedSet.has(input.controllerId)) {
          return { value: false };
        }

        const existing = state.controllers.find(entry => entry.controllerId === input.controllerId);

        if (existing !== undefined) {
          return { value: true };
        }

        const next: LocalAgentController = {
          connectedAt: now(),
          controllerId: input.controllerId,
          sessions: [],
          transport: input.transport,
          ...(input.hubId === undefined ? {} : { hubId: input.hubId }),
        };

        return {
          next: {
            ...state,
            controllers: [...state.controllers, next],
          },
          value: true,
        };
      }),

    removeController: controllerId => dropController(controllerId, false),

    revokeController: controllerId => dropController(controllerId, true),

    sessionOwner: sessionHandle => read(() => sessionOwners.get(sessionHandle)),

    takeAllSessions: () =>
      runExclusive(state => {
        const revoked = state.controllers.flatMap(controller =>
          controller.sessions.map(session => ({
            controllerId: controller.controllerId,
            sessionHandle: session.sessionHandle,
          }))
        );

        if (state.controllers.length === 0) {
          return { value: revoked };
        }

        return {
          next: {
            ...state,
            controllers: [],
            stopped: withStopped(state.stopped, revoked),
          },
          value: revoked,
        };
      }),

    wasStopped: async sessionHandle => {
      // Every request asks this first: storage trouble must not turn every agent call into an internal error.
      try {
        await writeTail;
        await hydrate();

        return stoppedSet.has(sessionHandle);
      } catch {
        return false;
      }
    },
  };
};
