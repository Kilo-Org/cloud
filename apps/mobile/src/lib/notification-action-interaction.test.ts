/* eslint-disable max-lines, require-await, @typescript-eslint/require-await -- one suite pins every notification-action outcome; the injectable fakes settle without await */
import { atom, createStore, type PrimitiveAtom } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type ActiveSessionType,
  type AgentStatus,
  type SessionActivity,
} from '@kilocode/cloud-agent-sdk';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { _signOutActiveListenerCountForTests, setSignOutActive } from '@/lib/auth/sign-out-state';
import { beginAuthenticatedOwner } from '@/lib/context-scope';
import {
  type NeedsInputSessionManager,
  runNeedsInputInteraction,
} from '@/lib/notification-action-interaction';
import { waitForPendingRequestId } from '@/lib/notification-raise';

// Keep this suite on the pure vitest project: the entry point builds the real
// mobile manager and user-web connection, so every RN / Expo / tRPC side-effect
// import it reaches is mocked before the module under test loads.
const {
  getSessionQuery,
  getPreviewStatusQuery,
  getMeQuery,
  createWebTicketMutate,
  readStoredValueMock,
  readAppUnlockPreferenceMock,
  createMobileAgentSessionManagerMock,
  createUserWebConnectionMock,
  ensureMobileGrantRestoredMock,
} = vi.hoisted(() => ({
  getSessionQuery: vi.fn(),
  getPreviewStatusQuery: vi.fn(),
  getMeQuery: vi.fn(),
  createWebTicketMutate: vi.fn(),
  readStoredValueMock: vi.fn(async () => 'user-1'),
  readAppUnlockPreferenceMock: vi.fn<AppUnlockRead>(async () => 'disabled'),
  createMobileAgentSessionManagerMock: vi.fn(
    (_options: ManagerFactoryArgs): NeedsInputSessionManager => {
      throw new Error('createMobileAgentSessionManager not stubbed for this test');
    }
  ),
  createUserWebConnectionMock: vi.fn((_options: UserWebConnectionOptions) => ({})),
  ensureMobileGrantRestoredMock: vi.fn(async () => true),
}));

// The one cross-platform SecureStore entry point is mocked, not
// `expo-secure-store`: a regression to a direct platform import in the module
// under test would bypass this mock and fail the storage assertions below.
vi.mock('@/lib/auth/secure-store-value', () => ({
  readStoredValue: readStoredValueMock,
}));
vi.mock('@/lib/auth/app-unlock-preference', () => ({
  readAppUnlockPreference: readAppUnlockPreferenceMock,
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/lib/config', () => ({
  SESSION_INGEST_WS_URL: 'wss://ingest.test',
}));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: vi.fn(() => ({})),
}));
vi.mock('@/lib/auth/uts-session', () => ({
  ensureMobileGrantRestored: ensureMobileGrantRestoredMock,
}));
vi.mock('@/components/agents/mobile-session-manager', () => ({
  createMobileAgentSessionManager: createMobileAgentSessionManagerMock,
}));
vi.mock('@kilocode/cloud-agent-sdk/user-web-connection', () => ({
  createUserWebConnection: createUserWebConnectionMock,
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cliSessionsV2: {
      get: { query: getSessionQuery },
      getPreviewStatus: { query: getPreviewStatusQuery },
    },
    user: { getMe: { query: getMeQuery } },
    activeSessions: { createWebTicket: { mutate: createWebTicketMutate } },
  },
}));

const contextScopeMock = vi.hoisted(() => ({ throwOnOwnerUnsubscribe: false }));
vi.mock('@/lib/context-scope', async importOriginal => {
  const actual = await importOriginal<{
    subscribeAuthenticatedOwner: (listener: () => void) => () => void;
  }>();
  return {
    ...actual,
    subscribeAuthenticatedOwner: (listener: () => void) => {
      const unsubscribe = actual.subscribeAuthenticatedOwner(listener);
      return () => {
        unsubscribe();
        if (contextScopeMock.throwOnOwnerUnsubscribe) {
          contextScopeMock.throwOnOwnerUnsubscribe = false;
          throw new Error('owner unsubscribe failed');
        }
      };
    },
  };
});

const SESSION_ID = 'ses_notification_action_0001';

type PendingRequest = { requestId: string };

/** The App Lock preference each case returns when the headless action reads it. */
type AppUnlockRead = () => Promise<'enabled' | 'disabled' | 'unreadable'>;

/** The connection options the entry point hands the SDK's web connection. */
type UserWebConnectionOptions = {
  websocketUrl: string;
  getAuthToken: () => Promise<string>;
  lifecycleHooks: unknown;
};

/** The options the entry point hands the mobile manager factory. */
type ManagerFactoryArgs = {
  store: ReturnType<typeof createStore>;
  userWebConnection: unknown;
  organizationId: string | undefined;
  userId: string;
};

/** The atoms whose writes simulate the raise arriving on the live session. */
type RaiseSeeds = {
  store: ReturnType<typeof createStore>;
  activePermission: PrimitiveAtom<PendingRequest | null>;
  activeQuestion: PrimitiveAtom<PendingRequest | null>;
  /** Transport activity; `connecting` until the snapshot lands. */
  activity: PrimitiveAtom<SessionActivity>;
  /** Resolved transport kind; `remote` stands for an opened live socket. */
  sessionType: PrimitiveAtom<ActiveSessionType | null>;
  isReadOnly: PrimitiveAtom<boolean>;
  /** Agent lifecycle status; `error` stands for a failed open. */
  agentStatus: PrimitiveAtom<AgentStatus>;
};

type FakeManager = RaiseSeeds & {
  manager: NeedsInputSessionManager;
  switchSession: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
  answerQuestion: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

/**
 * Fake manager over real jotai atoms in a real store: the entry point reads the
 * raise through `store.get(atom)`, so the fake has to write the same atoms the
 * app's manager writes. The spies are returned beside the manager so assertions
 * never reference a method off the manager type.
 */
function createFakeManager(options?: {
  respondToPermission?: (requestId: string, response: 'once') => Promise<void>;
  answerQuestion?: (requestId: string, answers: string[][]) => Promise<void>;
  onSwitch?: (seeds: RaiseSeeds) => void;
  store?: ReturnType<typeof createStore>;
}): FakeManager {
  const store = options?.store ?? createStore();
  const activePermission = atom<PendingRequest | null>(null);
  const activeQuestion = atom<PendingRequest | null>(null);
  // `connecting` is the app-closed cold start the module must treat as
  // unknown; a test that has a snapshot lands it with `type: 'idle'`. The
  // other three atoms default to the live remote session the snapshot belongs
  // to; a test drives the read-only / failed-open cases by overriding them.
  const activity = atom<SessionActivity>({ type: 'connecting' });
  const sessionType = atom<ActiveSessionType | null>('remote');
  const isReadOnly = atom(false);
  const agentStatus = atom<AgentStatus>({ type: 'idle' });
  const seeds: RaiseSeeds = {
    store,
    activePermission,
    activeQuestion,
    activity,
    sessionType,
    isReadOnly,
    agentStatus,
  };
  const switchSession = vi.fn(async () => {
    options?.onSwitch?.(seeds);
  });
  const respondToPermission = vi.fn(options?.respondToPermission ?? (async () => undefined));
  const answerQuestion = vi.fn(options?.answerQuestion ?? (async () => undefined));
  const destroy = vi.fn<() => void>();
  const manager: NeedsInputSessionManager = {
    switchSession,
    respondToPermission,
    answerQuestion,
    destroy,
    atoms: { activePermission, activeQuestion, activity, sessionType, isReadOnly, agentStatus },
  };
  return { ...seeds, manager, switchSession, respondToPermission, answerQuestion, destroy };
}

/** Fake clock: `sleep` advances `now`, so every bounded wait settles at once. */
function createFakeClock() {
  let current = 0;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

/**
 * Clock whose sleeps advance time but stay pending until the test ticks them,
 * so a test can observe work in progress before the next poll wakes.
 */
function createSteppedClock() {
  let current = 0;
  const sleepers: (() => void)[] = [];
  return {
    now: () => current,
    sleep: (ms: number) => {
      current += ms;
      return new Promise<void>(resolve => {
        sleepers.push(resolve);
      });
    },
    tick: () => {
      const resolve = sleepers.shift();
      if (!resolve) {
        throw new Error('no pending sleep to tick');
      }
      resolve();
    },
    pendingSleeps: () => sleepers.length,
  };
}

/**
 * Clock whose timers stay pending until explicitly advanced and honor the
 * optional abort signal, so tests can assert deferred scheduling and cleanup
 * without wall-clock waits.
 */
function createTimerClock() {
  let current = 0;
  let nextId = 0;
  type Timer = { at: number; resolve: () => void; cleanup: () => void };
  const timers = new Map<number, Timer>();
  return {
    now: () => current,
    sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          const error = new Error('Sleep aborted');
          error.name = 'AbortError';
          reject(error);
          return;
        }
        const id = nextId;
        nextId += 1;
        const timer: Timer = {
          at: current + ms,
          resolve,
          cleanup: () => undefined,
        };
        const onAbort = (): void => {
          timers.delete(id);
          timer.cleanup();
          const error = new Error('Sleep aborted');
          error.name = 'AbortError';
          reject(error);
        };
        timer.cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        timers.set(id, timer);
      }),
    pendingCount: () => timers.size,
    advanceNext: () => {
      const next = [...timers.entries()].sort(([, a], [, b]) => a.at - b.at)[0];
      if (next === undefined) {
        throw new Error('no pending timer to advance');
      }
      const [id, timer] = next;
      timers.delete(id);
      timer.cleanup();
      current = timer.at;
      timer.resolve();
    },
  };
}

function createDeferred<T>() {
  let resolvePromise: (value: T) => void = () => undefined;
  let rejectPromise: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

/** Drain the microtask queue deterministically without wall-clock waits. */
async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- drain one microtask per turn
    await Promise.resolve();
  }
}

function trpcError(code: string): Error {
  return Object.assign(new Error(code), { data: { code } });
}

const WAIT_BUDGET_MS = 300;
const POLL_INTERVAL_MS = 100;

/** Deps shared by every test that drives a fake manager on the fake clock. */
function fakeManagerDeps(
  fake: FakeManager,
  extra?: {
    ack?: (kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void;
  }
): NonNullable<Parameters<typeof runNeedsInputInteraction>[0]['deps']> {
  const clock = createFakeClock();
  return {
    createManager: () => fake.manager,
    store: fake.store,
    ...extra,
    now: clock.now,
    sleep: clock.sleep,
    waitBudgetMs: WAIT_BUDGET_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    // One settle poll keeps the settle loop's shape on the fake clock.
    missingRaiseSettleMs: POLL_INTERVAL_MS,
  };
}

describe('runNeedsInputInteraction', () => {
  beforeEach(() => {
    contextScopeMock.throwOnOwnerUnsubscribe = false;
    setSignOutActive(false);
    bumpAuthEpoch();
    beginAuthenticatedOwner();
    getSessionQuery.mockReset();
    getPreviewStatusQuery.mockReset();
    getMeQuery.mockReset();
    getMeQuery.mockResolvedValue({ id: 'user-1' });
    createWebTicketMutate.mockReset();
    ensureMobileGrantRestoredMock.mockReset();
    ensureMobileGrantRestoredMock.mockResolvedValue(true);
    readStoredValueMock.mockReset();
    readStoredValueMock.mockResolvedValue('user-1');
    readAppUnlockPreferenceMock.mockReset();
    readAppUnlockPreferenceMock.mockResolvedValue('disabled');
    getSessionQuery.mockResolvedValue({ organization_id: 'org-1' });
    getPreviewStatusQuery.mockResolvedValue({ status: 'idle' });
    createMobileAgentSessionManagerMock.mockReset();
    createUserWebConnectionMock.mockReset();
  });

  describe('happy path', () => {
    it('approves the pending permission through the manager and acks attention', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(fake.switchSession).toHaveBeenCalledWith(SESSION_ID);
      expect(fake.respondToPermission).toHaveBeenCalledWith('perm-1', 'once');
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', null);
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('answers the pending question with the typed reply text', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activeQuestion, { requestId: 'question-1' });
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'use the second option',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(fake.answerQuestion).toHaveBeenCalledWith('question-1', [['use the second option']]);
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'question', null);
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('passes existence, organization scope and user id into the manager factory', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-2' });
        },
      });
      const createManager = vi.fn(() => fake.manager);

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          ...fakeManagerDeps(fake),
          getSession: async () => ({ organization_id: 'org-42' }),
          getUserId: async () => 'user-42',
          createManager,
        },
      });

      expect(outcome).toBe('ok');
      expect(createManager).toHaveBeenCalledWith({
        store: fake.store,
        organizationId: 'org-42',
        userId: 'user-42',
      });
    });

    it('keeps waiting inside the budget for a raise that arrives late', async () => {
      const fake = createFakeManager();
      const clock = createFakeClock();
      let seeded = false;

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'late answer',
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          now: clock.now,
          sleep: async ms => {
            clock.advance(ms);
            if (!seeded) {
              seeded = true;
              fake.store.set(fake.activeQuestion, { requestId: 'question-late' });
            }
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('ok');
      expect(fake.answerQuestion).toHaveBeenCalledWith('question-late', [['late answer']]);
    });

    it('looks the session up through cliSessionsV2.get and reads the stored user id', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-3' });
        },
      });
      const createManager = vi.fn(() => fake.manager);

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: { ...fakeManagerDeps(fake), createManager },
      });

      expect(outcome).toBe('ok');
      expect(getSessionQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
      expect(readStoredValueMock).toHaveBeenCalledWith('active-user-id');
      expect(createManager).toHaveBeenCalledWith({
        store: fake.store,
        organizationId: 'org-1',
        userId: 'user-1',
      });
    });

    it('builds the app mobile manager over the native user-web connection and mints its ticket', async () => {
      const store = createStore();
      const captured: { connection: UserWebConnectionOptions | null } = { connection: null };
      const fake = createFakeManager({ store });
      createUserWebConnectionMock.mockImplementation(options => {
        captured.connection = options;
        return {};
      });
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      createWebTicketMutate.mockResolvedValue({ token: 'ticket-9' });
      let token: string | undefined = undefined;
      fake.manager.switchSession = vi.fn(async () => {
        fake.store.set(fake.activePermission, { requestId: 'perm-9' });
        token = await captured.connection?.getAuthToken();
      });
      const clock = createFakeClock();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          store,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('ok');
      expect(createUserWebConnectionMock).toHaveBeenCalledWith(
        expect.objectContaining({ websocketUrl: 'wss://ingest.test/api/user/web' })
      );
      expect(createMobileAgentSessionManagerMock).toHaveBeenCalledWith({
        store,
        userWebConnection: {},
        organizationId: 'org-1',
        userId: 'user-1',
      });
      expect(token).toBe('ticket-9');
      expect(ensureMobileGrantRestoredMock).toHaveBeenCalledTimes(1);
      expect(ensureMobileGrantRestoredMock.mock.invocationCallOrder[0]).toBeLessThan(
        getMeQuery.mock.invocationCallOrder[0] ?? Infinity
      );
      expect(getMeQuery.mock.invocationCallOrder[0] ?? Infinity).toBeLessThan(
        createWebTicketMutate.mock.invocationCallOrder[0] ?? Infinity
      );
      expect(createWebTicketMutate).toHaveBeenCalledTimes(1);
    });

    it('returns retryable without minting when the headless grant restore is refused', async () => {
      const store = createStore();
      const captured: { connection: UserWebConnectionOptions | null } = { connection: null };
      const connectionDestroy = vi.fn();
      const fake = createFakeManager({ store });
      createUserWebConnectionMock.mockImplementation(options => {
        captured.connection = options;
        return { destroy: connectionDestroy };
      });
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      ensureMobileGrantRestoredMock.mockResolvedValue(false);
      fake.manager.switchSession = vi.fn(async () => {
        await captured.connection?.getAuthToken();
      });
      const clock = createFakeClock();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          store,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(ensureMobileGrantRestoredMock).toHaveBeenCalledTimes(1);
      expect(getMeQuery).not.toHaveBeenCalled();
      expect(createWebTicketMutate).not.toHaveBeenCalled();
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
      expect(connectionDestroy).toHaveBeenCalledTimes(1);
    });

    it('returns retryable without minting when a cold-start getMe confirms a different owner', async () => {
      const store = createStore();
      const captured: { connection: UserWebConnectionOptions | null } = { connection: null };
      const connectionDestroy = vi.fn();
      const fake = createFakeManager({ store });
      createUserWebConnectionMock.mockImplementation(options => {
        captured.connection = options;
        return { destroy: connectionDestroy };
      });
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      getMeQuery.mockResolvedValue({ id: 'user-2' });
      fake.manager.switchSession = vi.fn(async () => {
        await captured.connection?.getAuthToken();
        fake.store.set(fake.activePermission, { requestId: 'perm-1' });
      });
      const clock = createFakeClock();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          store,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(ensureMobileGrantRestoredMock).toHaveBeenCalledTimes(1);
      expect(getMeQuery).toHaveBeenCalledTimes(1);
      expect(createWebTicketMutate).not.toHaveBeenCalled();
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
      expect(connectionDestroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('retryable unhappy path', () => {
    it('returns retryable when approving fails on the transport, and does not ack', async () => {
      const fake = createFakeManager({
        respondToPermission: async () => {
          throw new Error('socket closed');
        },
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns retryable when replying fails on the transport', async () => {
      const fake = createFakeManager({
        answerQuestion: async () => {
          throw new Error('socket closed');
        },
        onSwitch: seeds => {
          seeds.store.set(seeds.activeQuestion, { requestId: 'question-1' });
        },
      });

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'answer',
        deps: fakeManagerDeps(fake),
      });

      expect(outcome).toBe('retryable');
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns retryable when the session lookup fails without NOT_FOUND and never builds a manager', async () => {
      const createManager = vi.fn();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          getSession: async () => {
            throw new Error('gateway timeout');
          },
          createManager,
        },
      });

      expect(outcome).toBe('retryable');
      expect(createManager).not.toHaveBeenCalled();
    });

    it('returns retryable when the manager cannot be created', async () => {
      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          getSession: async () => ({ organization_id: 'org-1' }),
          getUserId: async () => 'user-1',
          createManager: () => {
            throw new Error('no native connection');
          },
        },
      });

      expect(outcome).toBe('retryable');
    });

    it('returns retryable when no raise of either kind appears in the budget, so the actions are kept', async () => {
      const fake = createFakeManager();
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      // An expired wait budget is not proof the raise is gone: a cold headless
      // start can exceed the budget while the raise is still live, so the
      // notification must keep its actions instead of turning terminal.
      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns retryable for a reply when neither kind is pending at the deadline', async () => {
      const fake = createFakeManager();
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'answer',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('non-retryable and empty paths', () => {
    it('returns unavailable for a stale session without building a manager', async () => {
      const createManager = vi.fn();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          getSession: async () => {
            throw trpcError('NOT_FOUND');
          },
          createManager,
        },
      });

      expect(outcome).toBe('unavailable');
      expect(createManager).not.toHaveBeenCalled();
    });

    it('returns unavailable when cliSessionsV2.get reports the session is gone', async () => {
      const createManager = vi.fn();
      getSessionQuery.mockRejectedValue(trpcError('NOT_FOUND'));

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'answer',
        deps: { createManager },
      });

      expect(outcome).toBe('unavailable');
      expect(createManager).not.toHaveBeenCalled();
    });

    it('returns unavailable when the connected snapshot reports no raise and the status moved on', async () => {
      // A raise answered elsewhere: the transport connected, the snapshot
      // cleared the pending sets and replayed whatever was still pending, and
      // the session's status has already left needs-input. An empty atom with
      // a moved-on status is authoritative — another tap can never succeed,
      // so the actions must go instead of looping the retry body.
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({ status: 'idle' });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      // The raise is over, so the Agents row and badge stop offering it.
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', null);
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('approves a still-raised raise the live snapshot proves has no ask, and acks attention', async () => {
      // A status-only raise: the notification was posted from the session's
      // needs-input status and no agent ever asked (or the ask is already
      // gone), but nobody answered the raise either. The proven-empty atoms
      // plus the still-raised status mean the user's approve is what ends the
      // raise — the outcome is the approved result, not a gone body and not a
      // retryable loop.
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({ status: 'permission' });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', null);
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('keeps a reply retryable when the raise is still raised but holds no question', async () => {
      // A reply ends nothing it did not answer: with the status still raised
      // the raise may be a permission the Approve control can still answer, so
      // the notification keeps its actions (wrong-kind tap contract).
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({ status: 'permission' });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'answer',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns retryable when the outcome-time status read fails, so nothing terminal is announced', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockRejectedValue(
        Object.assign(new Error('network down'), { data: { code: 'INTERNAL_SERVER_ERROR' } })
      );
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns retryable when the session resolved read-only, so the empty atoms prove nothing', async () => {
      // A historical (read-only) resolution sets activity to idle without ever
      // opening a live socket: the absence of a raise is silence, not proof the
      // raise is gone, so the actions must survive (review finding: a read-only
      // resolution must never drop the Approve/Reply controls).
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.sessionType, 'read-only');
          seeds.store.set(seeds.isReadOnly, true);
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('returns retryable when the live transport failed before its snapshot', async () => {
      // A resolved live session whose transport errors lands activity idle too,
      // so the status is what separates it from a landed snapshot.
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.agentStatus, { type: 'error', message: 'transport failed' });
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('returns retryable when the resolve failed and left no transport kind', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.sessionType, null);
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('returns retryable when a live transport opens but its socket never delivers a raise', async () => {
      // `connecting` is the never-opened socket: the budget expiring here is
      // exactly the cold headless start the raise can still be live behind.
      const fake = createFakeManager();
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(ack).not.toHaveBeenCalled();
    });

    it('acks a session the user can no longer see', async () => {
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          getSession: async () => {
            throw trpcError('NOT_FOUND');
          },
          ack,
        },
      });

      expect(outcome).toBe('unavailable');
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', null);
    });

    it('acks the raise its stored row reports, not the next one', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      getSessionQuery.mockResolvedValue({
        organization_id: 'org-1',
        status: 'permission',
        status_updated_at: '2026-09-18 21:00:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', '2026-09-18 21:00:00+00');
    });

    it('answers a raise that lands with the snapshot replay just after the budget', async () => {
      // The pending-ask replay follows the snapshot as its own events, so a
      // connected snapshot with nothing pending gets one more poll interval
      // before the absence is treated as terminal.
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      const clock = createFakeClock();
      let seeded = false;
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          ack,
          now: clock.now,
          sleep: async ms => {
            clock.advance(ms);
            if (!seeded && clock.now() > WAIT_BUDGET_MS) {
              seeded = true;
              fake.store.set(fake.activePermission, { requestId: 'perm-late' });
            }
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).toHaveBeenCalledWith('perm-late', 'once');
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', null);
    });

    it('returns retryable when the raise does not match the action, so the raise keeps its actions', async () => {
      // The connected snapshot holds the other kind: the wrong-kind tap must
      // not end a live raise the other action can still answer (c2), so this
      // stays retryable even though the transport reported its snapshot.
      const approveFake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.activeQuestion, { requestId: 'question-1' });
        },
      });
      const replyFake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      const approveAck = vi.fn<(kiloSessionId: string) => void>();
      const replyAck = vi.fn<(kiloSessionId: string) => void>();

      const approveOnQuestion = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(approveFake, { ack: approveAck }),
      });
      const replyOnPermission = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: 'answer',
        deps: fakeManagerDeps(replyFake, { ack: replyAck }),
      });

      expect(approveOnQuestion).toBe('retryable');
      expect(approveFake.respondToPermission).not.toHaveBeenCalled();
      expect(approveAck).not.toHaveBeenCalled();
      expect(replyOnPermission).toBe('retryable');
      expect(replyFake.answerQuestion).not.toHaveBeenCalled();
      expect(replyAck).not.toHaveBeenCalled();
    });

    it('returns retryable when only the opposite kind is pending at the deadline, and sends nothing', async () => {
      const fake = createFakeManager();
      const clock = createFakeClock();
      let seeded = false;
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          ack,
          now: clock.now,
          sleep: async ms => {
            clock.advance(ms);
            if (!seeded) {
              seeded = true;
              fake.store.set(fake.activeQuestion, { requestId: 'question-late' });
            }
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('returns empty for a reply with no answer text, before building a manager', async () => {
      const createManager = vi.fn();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: '   ',
        deps: { createManager },
      });

      expect(outcome).toBe('empty');
      expect(createManager).not.toHaveBeenCalled();
    });

    it('returns empty for a reply of only invisible characters, before building a manager', async () => {
      const createManager = vi.fn();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        text: '\u200B\u200B',
        deps: { createManager },
      });

      expect(outcome).toBe('empty');
      expect(createManager).not.toHaveBeenCalled();
    });
  });

  describe('the raise a notification presents', () => {
    const PRESENTED = '2026-09-18T21:00:00.000Z';

    it('answers the raise its notification presents and acks that raise', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      // The stored row arrives in the PostgreSQL spelling of the same instant,
      // which must match the payload's ISO form.
      getPreviewStatusQuery.mockResolvedValue({
        status: 'permission',
        status_updated_at: '2026-09-18 21:00:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).toHaveBeenCalledWith('perm-1', 'once');
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
      // The pre-send raise check uses the narrow status endpoint, not the full
      // session row.
      expect(getPreviewStatusQuery).toHaveBeenCalledTimes(1);
      expect(getPreviewStatusQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
      expect(getSessionQuery).not.toHaveBeenCalled();
    });

    it('sends nothing when the session waits on a different raise', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-2' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'permission',
        status_updated_at: '2026-09-18 21:05:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      // The ack names the raise the notification presented.
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('sends nothing for a reply when the session waits on a different question', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activeQuestion, { requestId: 'question-2' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'question',
        status_updated_at: '2026-09-18 21:05:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        raiseId: PRESENTED,
        text: 'Use the staging bucket',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'question', PRESENTED);
    });

    it('sends nothing when the session no longer waits on the presented raise', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-9' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'idle',
        status_updated_at: '2026-09-18 21:05:00+00',
      });

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
    });

    it("answers a tap whose action is not the kind the row reports, when the payload names the row's raise", async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'permission',
        status_updated_at: PRESENTED,
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'reply',
        raiseId: PRESENTED,
        text: 'Use the staging bucket',
        deps: fakeManagerDeps(fake, { ack }),
      });

      // The push offered both controls for one raise, so a reply tap on a
      // permission row still names that raise: nothing is sent because no
      // question is pending, and the still-waiting raise keeps its badge.
      expect(outcome).toBe('retryable');
      expect(fake.answerQuestion).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      // One background stale probe ran during the wait, and the settle path
      // read the raise once more to confirm it is still current. Because that
      // read already happened, no third sequential lookup is made.
      expect(getPreviewStatusQuery).toHaveBeenCalledTimes(2);
    });

    it('reports a vanished session as gone at the pre-send gate', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      getPreviewStatusQuery.mockRejectedValue(trpcError('NOT_FOUND'));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('keeps the actions when the pre-send gate read fails', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      getPreviewStatusQuery.mockRejectedValue(new Error('deadline exceeded'));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('keeps the earlier outcome when the payload names no raise', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-2' });
        },
      });
      getSessionQuery.mockResolvedValue({
        organization_id: 'org-1',
        status: 'permission',
        status_updated_at: '2026-09-18 21:05:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).toHaveBeenCalledWith('perm-2', 'once');
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', '2026-09-18 21:05:00+00');
    });

    it('sends nothing when another raise arrives while the wait runs', async () => {
      // The live atoms carry a request id but not the raise it belongs to, so
      // the row is read right before the answer: the request is sent only
      // while the session waits on the raise the notification presents.
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-late' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'permission',
        status_updated_at: '2026-09-18 21:05:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('stays retryable when the identity read fails', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      getPreviewStatusQuery.mockRejectedValue(new Error('deadline exceeded'));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('reports the presented raise gone when the settle path finds a different one raised', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'permission',
        status_updated_at: '2026-09-18 21:05:00+00',
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      // The row still waits, but on a raise the notification never presented:
      // approving would answer that one, so the presented raise is reported gone.
      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('reports a vanished session on the settle path as gone without a second lookup', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockRejectedValue(trpcError('NOT_FOUND'));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
      expect(getPreviewStatusQuery).toHaveBeenCalledTimes(1);
      expect(getSessionQuery).not.toHaveBeenCalled();
    });

    it('approves a still-raised presented raise the settle path proves has no ask', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      getPreviewStatusQuery.mockResolvedValue({
        status: 'permission',
        status_updated_at: PRESENTED,
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('answers a presented raise with a single session read after switchSession', async () => {
      const order: string[] = [];
      const fake = createFakeManager({
        onSwitch: seeds => {
          order.push('switch');
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      const getSession = vi.fn(async () => {
        order.push('read');
        return {
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: PRESENTED,
        };
      });
      let managerOrganizationId: string | undefined = 'unset';
      const createManager = vi.fn((options: { organizationId: string | undefined }) => {
        managerOrganizationId = options.organizationId;
        return fake.manager;
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: { ...fakeManagerDeps(fake, { ack }), getSession, createManager },
      });

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).toHaveBeenCalledWith('perm-1', 'once');
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['switch', 'read']);
      expect(managerOrganizationId).toBeUndefined();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('reports a stale raise on a read-only session as unavailable without sending', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.sessionType, 'read-only');
          seeds.store.set(seeds.isReadOnly, true);
        },
      });
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'idle',
        status_updated_at: '2026-09-18T21:05:00.000Z',
      }));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: { ...fakeManagerDeps(fake, { ack }), getSession },
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });

    it('reaches the fresh gate for a local request before a delayed stale probe settles and ignores its late result', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      const probe = createDeferred<{
        organization_id: string;
        status: string;
        status_updated_at: string;
      }>();
      let readCount = 0;
      const getSession = vi.fn(() => {
        readCount += 1;
        if (readCount === 1) {
          return probe.promise;
        }
        return Promise.resolve({
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: PRESENTED,
        });
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createSteppedClock();
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          missingRaiseSettleMs: POLL_INTERVAL_MS,
        },
      });

      try {
        await flushMicrotasks();
        expect(clock.pendingSleeps()).toBe(1);
        expect(getSession).not.toHaveBeenCalled();

        clock.tick();
        await flushMicrotasks();
        expect(getSession).toHaveBeenCalledTimes(1);
        expect(clock.pendingSleeps()).toBe(1);

        fake.store.set(fake.activePermission, { requestId: 'perm-local' });
        const outcome = await interaction;
        expect(getSession).toHaveBeenCalledTimes(2);
        expect(outcome).toBe('ok');
        expect(fake.respondToPermission).toHaveBeenCalledWith('perm-local', 'once');
        expect(ack).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);

        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await flushMicrotasks();
        expect(ack).toHaveBeenCalledTimes(1);
        expect(fake.respondToPermission).toHaveBeenCalledTimes(1);
      } finally {
        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await interaction;
      }
    });

    it('does not acknowledge when a stale probe settles after the wait timed out', async () => {
      const fake = createFakeManager();
      const probe = createDeferred<{
        organization_id: string;
        status: string;
        status_updated_at: string;
      }>();
      let readCount = 0;
      const getSession = vi.fn(() => {
        readCount += 1;
        if (readCount === 1) {
          return probe.promise;
        }
        return Promise.resolve({
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: PRESENTED,
        });
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createSteppedClock();
      let settledOutcome: string | undefined = undefined;
      const interaction = (async () => {
        const outcome = await runNeedsInputInteraction({
          kiloSessionId: SESSION_ID,
          action: 'approve',
          raiseId: PRESENTED,
          deps: {
            createManager: () => fake.manager,
            store: fake.store,
            getSession,
            ack,
            now: clock.now,
            sleep: clock.sleep,
            waitBudgetMs: WAIT_BUDGET_MS,
            pollIntervalMs: POLL_INTERVAL_MS,
            missingRaiseSettleMs: 0,
          },
        });
        settledOutcome = outcome;
        return outcome;
      })();

      try {
        await flushMicrotasks();
        clock.tick();
        await flushMicrotasks();
        expect(getSession).toHaveBeenCalledTimes(1);
        expect(clock.pendingSleeps()).toBe(1);

        clock.tick();
        await flushMicrotasks();

        expect(settledOutcome).toBe('retryable');
        expect(clock.pendingSleeps()).toBe(0);
        expect(ack).not.toHaveBeenCalled();

        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await flushMicrotasks();
        expect(settledOutcome).toBe('retryable');
        expect(ack).not.toHaveBeenCalled();
      } finally {
        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await interaction;
      }
    });

    it('consumes a stale probe that settles during the settle window after the wait timed out', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      const probe = createDeferred<{
        organization_id: string;
        status: string;
        status_updated_at: string;
      }>();
      const getSession = vi.fn(() => probe.promise);
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createSteppedClock();
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          missingRaiseSettleMs: POLL_INTERVAL_MS,
        },
      });

      try {
        await flushMicrotasks();
        clock.tick();
        await flushMicrotasks();
        expect(getSession).toHaveBeenCalledTimes(1);

        clock.tick();
        await flushMicrotasks();
        expect(clock.pendingSleeps()).toBe(1);
        expect(ack).not.toHaveBeenCalled();

        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await flushMicrotasks();
        clock.tick();
        await flushMicrotasks();

        expect(await interaction).toBe('unavailable');
        expect(getSession).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
      } finally {
        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await interaction;
      }
    });

    it('keeps one stale probe in flight across polls and ends promptly once it reports stale', async () => {
      const fake = createFakeManager();
      const probe = createDeferred<{
        organization_id: string;
        status: string;
        status_updated_at: string;
      }>();
      const getSession = vi.fn(() => probe.promise);
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createSteppedClock();
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          missingRaiseSettleMs: POLL_INTERVAL_MS,
        },
      });

      try {
        await flushMicrotasks();
        clock.tick();
        await flushMicrotasks();
        expect(getSession).toHaveBeenCalledTimes(1);
        expect(clock.pendingSleeps()).toBe(1);

        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await flushMicrotasks();
        const outcome = await interaction;
        expect(outcome).toBe('unavailable');
        expect(getSession).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledTimes(1);
        expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
        expect(clock.pendingSleeps()).toBe(1);
      } finally {
        probe.resolve({
          organization_id: 'org-1',
          status: 'idle',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        });
        await interaction;
      }
    });

    it('returns unavailable for a stale raise at the deferred probe delay instead of spending the wait budget', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
        },
      });
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'idle',
        status_updated_at: '2026-09-18T21:05:00.000Z',
      }));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createTimerClock();

      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          missingRaiseSettleMs: POLL_INTERVAL_MS,
        },
      });

      await flushMicrotasks();
      expect(clock.pendingCount()).toBe(1);
      expect(getSession).not.toHaveBeenCalled();

      clock.advanceNext();
      const outcome = await interaction;

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(clock.now()).toBeLessThan(WAIT_BUDGET_MS);
    });

    it('uses one deferred probe timer for a cold-start raise that arrives before the probe delay', async () => {
      const fake = createFakeManager();
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'permission',
        status_updated_at: PRESENTED,
      }));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createTimerClock();
      const delays: number[] = [];
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: (ms, signal) => {
            delays.push(ms);
            return clock.sleep(ms, signal);
          },
          waitBudgetMs: 8000,
          pollIntervalMs: 100,
        },
      });

      await flushMicrotasks();
      expect(delays).toEqual([1000]);
      expect(clock.pendingCount()).toBe(1);
      expect(getSession).not.toHaveBeenCalled();

      fake.store.set(fake.activePermission, { requestId: 'perm-local' });
      const outcome = await interaction;

      expect(outcome).toBe('ok');
      expect(fake.respondToPermission).toHaveBeenCalledWith('perm-local', 'once');
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
      expect(delays).toEqual([1000]);
      expect(clock.pendingCount()).toBe(0);
    });

    it('schedules only the deadline sleep and no stale probe for a legacy payload', async () => {
      const fake = createFakeManager();
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'permission',
        status_updated_at: PRESENTED,
      }));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createTimerClock();
      const delays: number[] = [];
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: (ms, signal) => {
            delays.push(ms);
            return clock.sleep(ms, signal);
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          missingRaiseSettleMs: 0,
        },
      });

      await flushMicrotasks();
      expect(delays).toEqual([WAIT_BUDGET_MS]);
      expect(clock.pendingCount()).toBe(1);
      expect(getSession).toHaveBeenCalledTimes(1);

      clock.advanceNext();
      const outcome = await interaction;

      expect(outcome).toBe('retryable');
      expect(delays).toEqual([WAIT_BUDGET_MS]);
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(ack).not.toHaveBeenCalled();
    });

    it('ignores updates to the opposite raise atom while waiting', async () => {
      const fake = createFakeManager();
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'permission',
        status_updated_at: PRESENTED,
      }));
      const clock = createTimerClock();
      const delays: number[] = [];
      const subSpy = vi.spyOn(fake.store, 'sub');
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          now: clock.now,
          sleep: (ms, signal) => {
            delays.push(ms);
            return clock.sleep(ms, signal);
          },
          waitBudgetMs: 8000,
          pollIntervalMs: 100,
        },
      });

      try {
        await flushMicrotasks();
        expect(subSpy).toHaveBeenCalledTimes(1);
        expect(subSpy.mock.calls[0]?.[0]).toBe(fake.activePermission);
        expect(clock.pendingCount()).toBe(1);
        expect(delays).toEqual([1000]);

        fake.store.set(fake.activeQuestion, { requestId: 'question-other' });
        await flushMicrotasks();
        expect(clock.pendingCount()).toBe(1);
        expect(delays).toEqual([1000]);
        expect(getSession).not.toHaveBeenCalled();

        fake.store.set(fake.activePermission, { requestId: 'perm-local' });
        const outcome = await interaction;
        expect(outcome).toBe('ok');
        expect(fake.respondToPermission).toHaveBeenCalledWith('perm-local', 'once');
        expect(getSession).toHaveBeenCalledTimes(1);
      } finally {
        subSpy.mockRestore();
      }
    });

    it('aborts immediately on sign-out without ticking a timer', async () => {
      const fake = createFakeManager();
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'permission',
        status_updated_at: PRESENTED,
      }));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createTimerClock();
      const delays: number[] = [];
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: (ms, signal) => {
            delays.push(ms);
            return clock.sleep(ms, signal);
          },
          waitBudgetMs: 8000,
          pollIntervalMs: 100,
        },
      });

      await flushMicrotasks();
      expect(clock.pendingCount()).toBe(1);
      expect(delays).toEqual([1000]);

      setSignOutActive(true);
      const outcome = await interaction;

      expect(outcome).toBe('retryable');
      expect(getSession).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(delays).toEqual([1000]);
      expect(clock.pendingCount()).toBe(0);
    });

    it('resolves a stale tap unavailable at the deferred probe delay instead of the full budget', async () => {
      const fake = createFakeManager();
      const getSession = vi.fn(async () => ({
        organization_id: 'org-1',
        status: 'idle',
        status_updated_at: '2026-09-18T21:05:00.000Z',
      }));
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      const clock = createTimerClock();
      const delays: number[] = [];
      const interaction = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          getSession,
          ack,
          now: clock.now,
          sleep: (ms, signal) => {
            delays.push(ms);
            return clock.sleep(ms, signal);
          },
          waitBudgetMs: 8000,
          pollIntervalMs: 100,
        },
      });

      await flushMicrotasks();
      expect(delays).toEqual([1000]);
      expect(getSession).not.toHaveBeenCalled();

      clock.advanceNext();
      const outcome = await interaction;

      expect(outcome).toBe('unavailable');
      expect(clock.now()).toBe(1000);
      expect(clock.now()).toBeLessThan(8000);
      expect(clock.pendingCount()).toBe(0);
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(delays[0]).toBe(1000);
    });

    it('reports a vanished session on a read-only session as unavailable without sending', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activity, { type: 'idle' });
          seeds.store.set(seeds.sessionType, 'read-only');
          seeds.store.set(seeds.isReadOnly, true);
        },
      });
      const getSession = vi.fn(async () => {
        throw trpcError('NOT_FOUND');
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: { ...fakeManagerDeps(fake, { ack }), getSession },
      });

      expect(outcome).toBe('unavailable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(SESSION_ID, 'permission', PRESENTED);
    });
  });

  describe('auth fencing', () => {
    const PRESENTED = '2026-09-18T21:00:00.000Z';

    it('aborts without reading or acking when sign-out is already active', async () => {
      setSignOutActive(true);
      const getSession = vi.fn(async () => ({ organization_id: 'org-1' }));
      const getUserId = vi.fn(async () => 'user-1');
      const createManager = vi.fn();
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: { getSession, getUserId, createManager, ack },
      });

      expect(outcome).toBe('retryable');
      expect(getSession).not.toHaveBeenCalled();
      expect(getUserId).not.toHaveBeenCalled();
      expect(createManager).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('does not ack a stale row when sign-out starts during the session lookup', async () => {
      const getSession = vi.fn(async () => {
        setSignOutActive(true);
        return {
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        };
      });
      const getUserId = vi.fn(async () => 'user-1');
      const createManager = vi.fn();
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: { getSession, getUserId, createManager, ack },
      });

      expect(outcome).toBe('retryable');
      expect(getUserId).not.toHaveBeenCalled();
      expect(createManager).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the auth epoch bumps',
        () => {
          bumpAuthEpoch();
        },
      ],
      [
        'the authenticated owner changes',
        () => {
          beginAuthenticatedOwner();
        },
      ],
    ])(
      'aborts without reading the user id when %s during the session lookup',
      async (_name, transition) => {
        const getSession = vi.fn(async () => {
          transition();
          return { organization_id: 'org-1' };
        });
        const getUserId = vi.fn(async () => 'user-1');
        const createManager = vi.fn();
        const ack =
          vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

        const outcome = await runNeedsInputInteraction({
          kiloSessionId: SESSION_ID,
          action: 'approve',
          deps: { getSession, getUserId, createManager, ack },
        });

        expect(outcome).toBe('retryable');
        expect(getUserId).not.toHaveBeenCalled();
        expect(createManager).not.toHaveBeenCalled();
        expect(ack).not.toHaveBeenCalled();
      }
    );

    it('still unsubscribes sign-out when owner teardown throws during wait cleanup', async () => {
      const fake = createFakeManager();
      const baseline = _signOutActiveListenerCountForTests();
      contextScopeMock.throwOnOwnerUnsubscribe = true;

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          now: () => 0,
          sleep: async () => {
            throw new Error('timer failed');
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(contextScopeMock.throwOnOwnerUnsubscribe).toBe(false);
      expect(_signOutActiveListenerCountForTests()).toBe(baseline);
    });

    it('aborts the wait and sends nothing when sign-out starts while polling for the raise', async () => {
      const fake = createFakeManager();
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      let slept = false;

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          createManager: () => fake.manager,
          store: fake.store,
          ack,
          now: () => 0,
          sleep: async () => {
            if (slept) {
              return;
            }
            slept = true;
            setSignOutActive(true);
            fake.store.set(fake.activePermission, { requestId: 'perm-late' });
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          missingRaiseSettleMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(slept).toBe(true);
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('does not answer or ack when sign-out starts while the answer is in flight', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
        respondToPermission: async () => {
          setSignOutActive(true);
        },
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: fakeManagerDeps(fake, { ack }),
      });

      expect(outcome).toBe('retryable');
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    });

    it('suppresses the pre-send gate ack when sign-out starts during its session read', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      const getSession = vi.fn(async () => {
        setSignOutActive(true);
        return {
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: '2026-09-18T21:05:00.000Z',
        };
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: { ...fakeManagerDeps(fake, { ack }), getSession },
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    });

    it('keeps a torn-down WebSocket connection unable to mint after sign-out rolls back', async () => {
      const store = createStore();
      const captured: { connection: UserWebConnectionOptions | null } = { connection: null };
      const connectionDestroy = vi.fn();
      const fake = createFakeManager({
        store,
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-9' });
        },
      });
      createUserWebConnectionMock.mockImplementation(options => {
        captured.connection = options;
        const connection = { destroy: connectionDestroy };
        return connection;
      });
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      createWebTicketMutate.mockResolvedValue({ token: 'ticket-9' });
      let reads = 0;
      const getSession = vi.fn(async () => {
        reads += 1;
        if (reads === 1) {
          setSignOutActive(true);
          setSignOutActive(false);
          await expect(captured.connection?.getAuthToken()).rejects.toThrow(
            'Authenticated owner changed'
          );
        }
        return {
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: PRESENTED,
        };
      });
      const clock = createFakeClock();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          store,
          getSession,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(createWebTicketMutate).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
      expect(connectionDestroy).toHaveBeenCalledTimes(1);
    });

    it('fences minting a WebSocket ticket after the ticket request when the auth epoch advances', async () => {
      const store = createStore();
      const captured: { connection: UserWebConnectionOptions | null } = { connection: null };
      const connectionDestroy = vi.fn();
      const fake = createFakeManager({
        store,
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-9' });
        },
      });
      createUserWebConnectionMock.mockImplementation(options => {
        captured.connection = options;
        const connection = { destroy: connectionDestroy };
        return connection;
      });
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      createWebTicketMutate.mockImplementation(async () => {
        bumpAuthEpoch();
        return { token: 'ticket-late' };
      });
      let reads = 0;
      const getSession = vi.fn(async () => {
        reads += 1;
        if (reads === 1) {
          await expect(captured.connection?.getAuthToken()).rejects.toThrow(
            'Authenticated owner changed'
          );
        }
        return {
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: PRESENTED,
        };
      });
      const clock = createFakeClock();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          store,
          getSession,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(createWebTicketMutate).toHaveBeenCalledTimes(1);
    });

    it('aborts when an auth attempt rolls back after the manager was torn down', async () => {
      const store = createStore();
      const connectionDestroy = vi.fn();
      const fake = createFakeManager({
        store,
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      let reads = 0;
      const getSession = vi.fn(async () => {
        reads += 1;
        if (reads > 0) {
          setSignOutActive(true);
          setSignOutActive(false);
        }
        return {
          organization_id: 'org-1',
          status: 'permission',
          status_updated_at: PRESENTED,
        };
      });
      const ack =
        vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
      createUserWebConnectionMock.mockImplementation(() => ({ destroy: connectionDestroy }));
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      const clock = createFakeClock();

      const outcome = await runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        raiseId: PRESENTED,
        deps: {
          store,
          getSession,
          ack,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });

      expect(outcome).toBe('retryable');
      expect(fake.respondToPermission).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(fake.destroy).toHaveBeenCalledTimes(1);
      expect(connectionDestroy).toHaveBeenCalledTimes(1);
    });

    it('tears down the manager and connection once when sign-out starts mid-flight', async () => {
      const store = createStore();
      const connectionDestroy = vi.fn();
      const fake = createFakeManager({ store });
      let markStarted: () => void = () => {
        throw new Error('switchSession did not start');
      };
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      let releaseSwitch: () => void = () => {
        throw new Error('releaseSwitch called before the switch blocked');
      };
      fake.manager.switchSession = vi.fn(async () => {
        markStarted();
        await new Promise<void>(resolve => {
          releaseSwitch = resolve;
        });
      });
      createUserWebConnectionMock.mockImplementation(() => {
        const connection = { destroy: connectionDestroy };
        return connection;
      });
      createMobileAgentSessionManagerMock.mockImplementation(() => fake.manager);
      const clock = createFakeClock();

      const run = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          store,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });
      await started;
      setSignOutActive(true);
      expect(fake.destroy).toHaveBeenCalledTimes(1);
      expect(connectionDestroy).toHaveBeenCalledTimes(1);
      releaseSwitch();

      const outcome = await run;

      expect(outcome).toBe('retryable');
      expect(fake.destroy).toHaveBeenCalledTimes(1);
      expect(connectionDestroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('waitForPendingRequestId cleanup', () => {
    it('cleans up listeners when sleep rejects unexpectedly', async () => {
      const fake = createFakeManager();
      const unsubscribeAbort = vi.fn<() => void>();
      const isCurrent = vi.fn(() => true);

      await expect(
        waitForPendingRequestId({
          store: fake.store,
          manager: fake.manager,
          action: 'approve',
          now: () => 0,
          sleep: async () => {
            throw new Error('timer failed');
          },
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
          isCurrent,
          subscribeAbort: () => unsubscribeAbort,
        })
      ).rejects.toThrow('timer failed');

      expect(unsubscribeAbort).toHaveBeenCalledTimes(1);
      const callsAfterReject = isCurrent.mock.calls.length;
      fake.store.set(fake.activePermission, { requestId: 'perm-late' });
      expect(isCurrent).toHaveBeenCalledTimes(callsAfterReject);
    });

    it('does not start the stale probe when the probe timer lands past the deadline', async () => {
      const fake = createFakeManager();
      let current = 0;
      const checkStale = vi.fn(async () => true);

      const result = await waitForPendingRequestId({
        store: fake.store,
        manager: fake.manager,
        action: 'approve',
        now: () => current,
        sleep: async ms => {
          current += ms + WAIT_BUDGET_MS;
        },
        waitBudgetMs: WAIT_BUDGET_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        staleProbeDelayMs: POLL_INTERVAL_MS,
        isCurrent: () => true,
        checkStale,
      });

      expect(checkStale).not.toHaveBeenCalled();
      expect(result.kind).toBe('timeout');
      if (result.kind === 'timeout') {
        expect(result.staleProbe?.()).toBeUndefined();
      }
    });
  });

  describe('biometric App Lock', () => {
    const preferenceReads: [label: string, readPreference: AppUnlockRead][] = [
      ['enabled', async (): Promise<'enabled'> => 'enabled'],
      ['unreadable', async (): Promise<'unreadable'> => 'unreadable'],
      [
        'rejected',
        async (): Promise<'disabled'> => {
          throw new Error('keychain unavailable');
        },
      ],
    ];
    for (const action of ['approve', 'reply'] as const) {
      const testName = `refuses ${action} when App Lock is %s`;
      it.each(preferenceReads)(testName, async (label, readPreference) => {
        const readAppUnlockPreference = vi.fn(readPreference);
        const fake = createFakeManager({
          onSwitch: seeds => {
            seeds.store.set(action === 'approve' ? seeds.activePermission : seeds.activeQuestion, {
              requestId: action === 'approve' ? 'perm-1' : 'question-1',
            });
          },
        });
        const ack =
          vi.fn<(kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void>();
        const createManager = vi.fn(() => fake.manager);
        const getSession = vi.fn(async () => ({ organization_id: 'org-1' }));
        const getUserId = vi.fn(async () => 'user-1');

        const clock = createFakeClock();
        const outcome = await runNeedsInputInteraction({
          kiloSessionId: SESSION_ID,
          action,
          text: action === 'reply' ? 'ship it' : undefined,
          deps: {
            store: fake.store,
            readAppUnlockPreference,
            createManager,
            getSession,
            getUserId,
            ack,
            now: clock.now,
            sleep: clock.sleep,
            waitBudgetMs: WAIT_BUDGET_MS,
            pollIntervalMs: POLL_INTERVAL_MS,
          },
        });

        expect(outcome, label).toBe(label === 'enabled' ? 'locked' : 'retryable');
        expect(readAppUnlockPreference).toHaveBeenCalledTimes(1);
        expect(getSession).not.toHaveBeenCalled();
        expect(getUserId).not.toHaveBeenCalled();
        expect(createManager).not.toHaveBeenCalled();
        expect(fake.switchSession).not.toHaveBeenCalled();
        expect(fake.respondToPermission).not.toHaveBeenCalled();
        expect(fake.answerQuestion).not.toHaveBeenCalled();
        expect(ack).not.toHaveBeenCalled();
      });
    }

    it('refuses when sign-out starts while the App Lock preference is being read', async () => {
      const fake = createFakeManager({
        onSwitch: seeds => {
          seeds.store.set(seeds.activePermission, { requestId: 'perm-1' });
        },
      });
      const getSession = vi.fn(async () => ({ organization_id: 'org-1' }));
      let resolvePreference: (value: 'disabled') => void = () => {
        throw new Error('preference read did not start');
      };
      const preferenceRead = new Promise<'disabled'>(resolve => {
        resolvePreference = resolve;
      });
      const readAppUnlockPreference = vi.fn<AppUnlockRead>(() => preferenceRead);
      const clock = createFakeClock();

      const run = runNeedsInputInteraction({
        kiloSessionId: SESSION_ID,
        action: 'approve',
        deps: {
          store: fake.store,
          readAppUnlockPreference,
          getSession,
          now: clock.now,
          sleep: clock.sleep,
          waitBudgetMs: WAIT_BUDGET_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        },
      });
      await vi.waitFor(() => {
        expect(readAppUnlockPreference).toHaveBeenCalledTimes(1);
      });
      setSignOutActive(true);
      resolvePreference('disabled');

      await expect(run).resolves.toBe('retryable');
      expect(getSession).not.toHaveBeenCalled();
      expect(fake.respondToPermission).not.toHaveBeenCalled();
    });
  });
});
