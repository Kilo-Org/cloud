import {
  STARTUP_FAILURES,
  type StartupFailureCode,
} from '../../sandbox-control/startup-failure.js';
import type { ControlPlaneTimers } from '../../shared/control-plane-timers.js';
import type { ControlPlaneFailureReason } from '../../shared/control-plane-protocol.js';
import type { AgentSandboxProvider } from '../../types.js';
import type { SandboxProviderConfiguration } from '../../sandbox-control/provider.js';
import type { CustomerBillingFailure } from '@kilocode/session-ingest-contracts';

export type SandboxTimers = ControlPlaneTimers['sandbox'] & { requireStopConfirmation?: boolean };

export const ALLOCATION_KINDS = [
  'stopped',
  'creating',
  'starting',
  'connected',
  'disconnected',
  'stopping',
] as const;
export type AllocationKind = (typeof ALLOCATION_KINDS)[number];

/**
 * The bounded retry of fast storage-preflight create failures (spec §6).
 * `until` closes the window even while a ladder step remains, because it is
 * anchored at the first such failure. `retries` is the ladder position, held in
 * the state so a restart cannot reset it. `paused` is true while the alarm waits
 * out the pause before the next create; the tick that starts it clears it.
 */
export type CreateStorageRetry = {
  until: number;
  retries: number;
  paused: boolean;
};

/**
 * The bounded retry of retryable runtime startup failures. Every such failure
 * stops its container and prepares a new allocation, so a fault that every start
 * reproduces would spend one container per failure until the route deadline.
 * `until` is anchored at the first failure of the window, and `attempts` counts
 * the failures the window admitted; a count at the limit means it is spent.
 */
export type StartupFailureRetry = {
  until: number;
  attempts: number;
};

/**
 * One value per allocation (spec §6). The `kind` is the state; the other fields
 * are data the table and the timers need, not side flags that re-encode it.
 *
 * `connectionId` is the identity of the socket that most recently completed
 * `hello` for this allocation, retained across disconnect as the physical
 * binding. Frames and closes apply only while connected and when the socket's
 * attachment carries the same id, so a replaced or rejected socket cannot move
 * a healthy allocation.
 *
 * The provider kind is not here: the persisted provider pin owns it.
 */
export type AllocationState = {
  kind: AllocationKind;
  allocationId: string | null;
  connectionId: string | null;
  providerRef: string | null;
  wrapperId: string | null;
  lastFrameAt: number | null;
  lastActivityAt: number | null;
  createDeadlineAt: number | null;
  firstConnectDeadlineAt: number | null;
  /**
   * Ordinary create attempts this preparing episode has made, 1 from `ensure`.
   * The budget stops a provider that rejects every create, which otherwise
   * retries every pause until the route attempt deadline. A
   * storage-preflight retry is not an ordinary attempt: it must not spend the
   * budget that a provider, billing or timeout failure relies on.
   */
  createAttempt: number;
  /** The bounded storage-preflight retry this episode is in, or null (spec §6). */
  createStorageRetry: CreateStorageRetry | null;
  /** The bounded retryable startup-failure retry this episode is in, or null. */
  startupFailureRetry: StartupFailureRetry | null;
  /** Id of the current stop attempt; results for other ids are ignored. */
  stopAttempt: number;
  /** True when the next attempt is scheduled but its stop call is not issued yet. */
  stopPending: boolean;
  stopAt: number | null;
  /**
   * Evidence kept only on `stopped` when the stop ladder was exhausted without a
   * provider confirmation (spec §9): the container may still run. `providerRef`
   * stays null so a `stopped` state with a live-looking ref is never re-encoded
   * here; deletion reads this field instead of trusting `stopped`.
   */
  unconfirmedProviderRef: string | null;
};

/** Allocation state plus the provider selection owned by the persisted pin. */
export type AllocationView = AllocationState & {
  provider: AgentSandboxProvider;
  configuration: SandboxProviderConfiguration | null;
};

export function initialAllocationState(): AllocationState {
  return {
    kind: 'stopped',
    allocationId: null,
    connectionId: null,
    providerRef: null,
    wrapperId: null,
    lastFrameAt: null,
    lastActivityAt: null,
    createDeadlineAt: null,
    firstConnectDeadlineAt: null,
    createAttempt: 0,
    createStorageRetry: null,
    startupFailureRetry: null,
    stopAttempt: 0,
    stopPending: false,
    stopAt: null,
    unconfirmedProviderRef: null,
  };
}

export type AllocationEvent =
  /** A session needs an allocation; `prepare` asks for it. */
  | { type: 'ensure'; at: number; allocationId: string }
  /**
   * The provider ref is known. Committed before `launch`, so an accepted
   * `hello` never observes a null ref.
   */
  | { type: 'provider-ref'; at: number; allocationId: string; providerRef: string }
  | { type: 'startup-failed'; at: number; allocationId: string; code: StartupFailureCode }
  | { type: 'snapshot-cleanup'; at: number; allocationId: string }
  | { type: 'created'; at: number; allocationId: string; providerRef: string }
  /**
   * A snapshot launch retry starts with its own attempt bound. The create
   * deadline moves to that bound, so the alarm does not expire the retry.
   */
  | { type: 'snapshot-retry'; at: number; allocationId: string; createDeadlineAt: number }
  | {
      type: 'create-failed';
      at: number;
      allocationId: string;
      nextAllocationId: string;
      /** Whether a live route or workspace preparation is still waiting. */
      retryAllowed: boolean;
      retryDeadlineAt?: number;
      retryBudgetExpired?: true;
      fenceBeforeRetry?: true;
      launchFailure?: 'native_startup_probe_timeout' | 'launch_deadline';
      /**
       * The create failed in the runtime-release storage preflight, before any
       * provider work. Only this cause uses the bounded fast-retry window.
       */
      transientStorage?: boolean;
    }
  | {
      type: 'hello-accepted';
      at: number;
      allocationId: string;
      connectionId: string;
      wrapperId: string;
    }
  | { type: 'heartbeat'; at: number; allocationId: string; connectionId: string; active: boolean }
  /**
   * `origin` distinguishes the two producers of an identical close: the wrapper
   * or its transport closed the socket (`peer`), or the owner closed it after the
   * heartbeat deadline (`heartbeat_timeout`). Diagnostic-only; the reducer does
   * not read it.
   */
  | {
      type: 'socket-closed';
      at: number;
      allocationId: string;
      connectionId: string;
      origin: 'peer' | 'heartbeat_timeout';
    }
  | { type: 'provider-gone'; at: number }
  /** A permanent provider failure must settle pending work before cleanup. */
  | { type: 'provider-failed'; at: number; reason: ControlPlaneFailureReason }
  /** `reason` is why the caller stops the sandbox; every stop must name one. */
  | {
      type: 'stop-requested';
      at: number;
      reason: ControlPlaneFailureReason;
      billingFailure?: CustomerBillingFailure;
      /** Distinguishes idle expiry from a caller-requested stop with the same reason. */
      trigger?: 'idle-heartbeat';
    }
  | { type: 'resume-verified-stop'; at: number; allocationId: string; providerRef: string }
  | {
      type: 'stop-result';
      at: number;
      allocationId: string | null;
      stopAttempt: number;
      confirmed: boolean;
      providerFenced?: true;
      retryCreate?: Extract<AllocationEvent, { type: 'create-failed' }>;
    }
  | {
      type: 'tick';
      at: number;
      nextAllocationId: string;
      /** Whether the routes table still has a pending attempt deadline. */
      retryAllowed: boolean;
    };

export type AllocationEffect =
  | { type: 'create'; allocationId: string }
  | { type: 'stop'; stopAttempt: number }
  | { type: 'close-socket' }
  | { type: 'lease' };

/**
 * Create attempts one preparation attempt may make: the first plus the one
 * retry the attempt budget reserves for a transient create failure
 * (`CONTROL_PLANE_TIMERS` test, "A transient create failure creates again
 * inside the same attempt").
 */
export const CREATE_ATTEMPT_LIMIT = 2;
export const FACTORY_CREATE_RETRY = 'factory-create-retry-after-stop';

/**
 * Slow stop attempts after the fast ladder is exhausted without confirmation.
 * The sandbox may still run with no provider-side lease, so each retry waits
 * `providerStopRetryMs`; this bound caps the recovery window at about an hour.
 */
export const UNCONFIRMED_STOP_RETRY_ATTEMPTS = 12;

/**
 * Retryable runtime startup failures one preparation attempt may spend inside
 * the startup-failure window. The first two leave the routes preparing for a new
 * allocation; the third fails them with `runtime_startup_failed`.
 */
export const STARTUP_FAILURE_ATTEMPT_LIMIT = 3;

export type AllocationReduction = {
  state: AllocationState;
  effects: AllocationEffect[];
  /**
   * Set only when this event enters `stopping`: why the sandbox is stopping, so
   * the caller notifies ready routes without re-deriving the cause.
   */
  stopReason?: ControlPlaneFailureReason;
  /**
   * Set when the create attempt budget, not the route deadline, ends the
   * episode: why the preparing routes failed, so the caller fails them at once
   * instead of leaving them to wait out a deadline that no longer means
   * progress.
   */
  routeFailure?: ControlPlaneFailureReason;
};

const NO_EFFECTS: AllocationEffect[] = [];

function maxStopAttempts(timers: SandboxTimers): number {
  return timers.providerStopLadderMs.length + 1;
}

function maxStopAttemptsWithRetries(timers: SandboxTimers): number {
  return maxStopAttempts(timers) + UNCONFIRMED_STOP_RETRY_ATTEMPTS;
}

/**
 * The startup-failure window this failure joins. A window that already closed
 * starts a fresh one, so isolated failures hours apart never accumulate.
 */
function startupFailureRetry(
  state: AllocationState,
  at: number,
  timers: SandboxTimers
): StartupFailureRetry {
  const previous = state.startupFailureRetry;
  const open = previous !== null && at < previous.until;
  return {
    until: open ? previous.until : at + timers.startupFailureRetryWindowMs,
    attempts: (open ? previous.attempts : 0) + 1,
  };
}

function enterStopping(
  state: AllocationState,
  at: number,
  timers: SandboxTimers,
  reason: ControlPlaneFailureReason | undefined
): AllocationReduction {
  if (reason === undefined) {
    throw new Error('Entering stopping without a stop reason');
  }
  return {
    // A future backstop keeps the alarm non-null and gives the in-flight
    // attempt one id; a stale result for another id is ignored.
    state: {
      ...state,
      kind: 'stopping',
      stopAttempt: 1,
      stopPending: false,
      stopAt: at + timers.providerStopAttemptMs,
    },
    effects: [{ type: 'stop', stopAttempt: 1 }],
    stopReason: reason,
  };
}

/**
 * The stop ladder ran out of attempts without a provider confirmation (spec §9).
 * The state is `stopped` for routing, but the provider ref is kept as the only
 * evidence the physical sandbox may still run. Deletion must not read `stopped`
 * as a confirmed stop while this ref is present. The state keeps a slow bounded
 * retry deadline so a transient provider stop failure does not strand the
 * running instance without a provider-side lease.
 */
function stoppedAfterUnconfirmedStop(
  state: AllocationState,
  at: number,
  timers: SandboxTimers
): AllocationState {
  const retriesSpent = state.stopAttempt >= maxStopAttemptsWithRetries(timers);
  return {
    ...initialAllocationState(),
    unconfirmedProviderRef: state.providerRef,
    stopAttempt: state.stopAttempt,
    stopAt: retriesSpent ? null : at + timers.providerStopRetryMs,
  };
}

/** Supersede a hung attempt with a new id, so its late result cannot apply. */
function supersedeStopAttempt(
  state: AllocationState,
  at: number,
  timers: SandboxTimers
): AllocationReduction {
  const attempt = state.stopAttempt + 1;
  if (attempt > maxStopAttempts(timers)) {
    if (timers.requireStopConfirmation) return scheduleStopAttempt(state, at, timers);
    return { state: stoppedAfterUnconfirmedStop(state, at, timers), effects: NO_EFFECTS };
  }
  return {
    state: {
      ...state,
      stopAttempt: attempt,
      stopPending: false,
      stopAt: at + timers.providerStopAttemptMs,
    },
    effects: [{ type: 'stop', stopAttempt: attempt }],
  };
}

/** Schedule the next attempt after a retryable result, honouring the ladder. */
function scheduleStopAttempt(
  state: AllocationState,
  at: number,
  timers: SandboxTimers
): AllocationReduction {
  const attempt = state.stopAttempt + 1;
  if (attempt > maxStopAttempts(timers) && !timers.requireStopConfirmation) {
    return { state: stoppedAfterUnconfirmedStop(state, at, timers), effects: NO_EFFECTS };
  }
  const delay =
    timers.providerStopLadderMs[
      Math.min(state.stopAttempt, timers.providerStopLadderMs.length) - 1
    ] ?? timers.providerStopAttemptMs;
  return {
    state: { ...state, stopAttempt: attempt, stopPending: true, stopAt: at + delay },
    effects: NO_EFFECTS,
  };
}

export function connectionMatches(
  state: AllocationState,
  allocationId: string,
  connectionId: string
): boolean {
  return (
    state.kind === 'connected' &&
    state.allocationId !== null &&
    state.allocationId === allocationId &&
    state.connectionId !== null &&
    state.connectionId === connectionId
  );
}

/**
 * The pause a failed create leaves, or null when the episode's create budget is
 * spent. A fast storage-preflight failure retries inside the bounded window
 * (spec §6) while the ladder has a step that still starts inside it; every other
 * failure gets the budget's one pause.
 */
function createRetryPlan(
  state: AllocationState,
  event: Extract<AllocationEvent, { type: 'create-failed' }>,
  timers: SandboxTimers
): { pauseMs: number; storage: CreateStorageRetry | null } | null {
  if (!event.retryAllowed) return null;
  if (event.transientStorage) {
    const until = state.createStorageRetry?.until ?? event.at + timers.createStorageRetryWindowMs;
    const retries = state.createStorageRetry?.retries ?? 0;
    const pauseMs = timers.createStorageRetryPausesMs[retries];
    // A pause that would end past the window is not started: the last attempt
    // fails at the window boundary instead of spending time it cannot use.
    if (pauseMs === undefined || event.at + pauseMs >= until) return null;
    return { pauseMs, storage: { until, retries: retries + 1, paused: true } };
  }
  if (state.createAttempt >= CREATE_ATTEMPT_LIMIT) return null;
  // The budget retry keeps any open storage window: its position and end still
  // bound a storage failure later in the same episode, and it never starts a
  // second window.
  return { pauseMs: timers.providerCreateRetryMs, storage: state.createStorageRetry };
}

export function reduceAllocation(
  state: AllocationState,
  event: AllocationEvent,
  timers: SandboxTimers
): AllocationReduction {
  switch (event.type) {
    case 'ensure': {
      if (state.kind !== 'stopped') return { state, effects: NO_EFFECTS };
      return {
        state: {
          ...initialAllocationState(),
          // The window survives a confirmed stop so repeated startup failures
          // across allocations share one budget; it expires on its own.
          startupFailureRetry: state.startupFailureRetry,
          kind: 'creating',
          allocationId: event.allocationId,
          createDeadlineAt: event.at + timers.providerCreateMs,
          createAttempt: 1,
        },
        effects: [{ type: 'create', allocationId: event.allocationId }],
      };
    }

    case 'provider-ref': {
      if (state.kind === 'stopped' || state.kind === 'stopping') {
        return { state, effects: NO_EFFECTS };
      }
      if (state.allocationId !== event.allocationId) return { state, effects: NO_EFFECTS };
      return { state: { ...state, providerRef: event.providerRef }, effects: NO_EFFECTS };
    }

    case 'startup-failed': {
      if (
        (state.kind !== 'creating' && state.kind !== 'starting') ||
        state.allocationId !== event.allocationId
      )
        return { state, effects: NO_EFFECTS };
      const reason = STARTUP_FAILURES[event.code].reason;
      if (reason !== null) return enterStopping(state, event.at, timers, reason);
      // A retryable code re-allocates after this stop. Spend its bounded budget
      // here, at the owner of the decision, so a fault every start reproduces
      // fails the routes instead of spending one container per retry.
      const stopping = enterStopping(state, event.at, timers, 'connection_lost');
      const retry = startupFailureRetry(state, event.at, timers);
      const bounded = { ...stopping, state: { ...stopping.state, startupFailureRetry: retry } };
      return retry.attempts >= STARTUP_FAILURE_ATTEMPT_LIMIT
        ? { ...bounded, routeFailure: 'runtime_startup_failed' }
        : bounded;
    }

    case 'snapshot-cleanup': {
      if (
        (state.kind !== 'creating' && state.kind !== 'starting') ||
        state.allocationId !== event.allocationId
      )
        return { state, effects: NO_EFFECTS };
      const { state: stopping, effects } = enterStopping(
        state,
        event.at,
        timers,
        'connection_lost'
      );
      return { state: stopping, effects };
    }

    case 'created': {
      if (state.kind !== 'creating' || state.allocationId !== event.allocationId) {
        return { state, effects: NO_EFFECTS };
      }
      return {
        state: {
          ...state,
          kind: 'starting',
          providerRef: event.providerRef,
          firstConnectDeadlineAt: event.at + timers.wrapperFirstConnectMs,
        },
        effects: NO_EFFECTS,
      };
    }

    case 'snapshot-retry': {
      if (state.kind !== 'creating' || state.allocationId !== event.allocationId) {
        return { state, effects: NO_EFFECTS };
      }
      return { state: { ...state, createDeadlineAt: event.createDeadlineAt }, effects: NO_EFFECTS };
    }

    case 'create-failed': {
      if (state.kind !== 'creating' || state.allocationId !== event.allocationId) {
        return { state, effects: NO_EFFECTS };
      }
      const retry = event.retryBudgetExpired ? null : createRetryPlan(state, event, timers);
      if (event.fenceBeforeRetry) {
        return {
          ...enterStopping(state, event.at, timers, 'sandbox_create_failed'),
          ...(retry === null &&
            event.retryAllowed && { routeFailure: 'sandbox_create_failed' as const }),
        };
      }
      if (retry === null) return exhaustedCreate(event.retryAllowed);
      // Nothing is in flight now, so the deadline is the retry pause; the tick
      // that reaches it starts the next attempt with a full create deadline.
      return {
        state: {
          ...state,
          allocationId: event.nextAllocationId,
          providerRef: null,
          createDeadlineAt: Math.min(event.at + retry.pauseMs, event.retryDeadlineAt ?? Infinity),
          createStorageRetry: retry.storage,
        },
        effects: NO_EFFECTS,
      };
    }

    case 'hello-accepted': {
      if (state.kind === 'stopped' || state.kind === 'stopping') {
        return { state, effects: NO_EFFECTS };
      }
      if (state.allocationId !== event.allocationId) return { state, effects: NO_EFFECTS };
      const next: AllocationState = {
        ...state,
        kind: 'connected',
        connectionId: event.connectionId,
        wrapperId: event.wrapperId,
        lastFrameAt: event.at,
        // The runtime started, so the startup-failure window is spent evidence.
        startupFailureRetry: null,
      };
      // The first connect (creating or starting) starts the idle clock; a
      // reconnect refreshes liveness but must not extend the idle window.
      if (state.kind === 'creating' || state.kind === 'starting') next.lastActivityAt = event.at;
      return { state: next, effects: NO_EFFECTS };
    }

    case 'heartbeat': {
      if (!connectionMatches(state, event.allocationId, event.connectionId)) {
        return { state, effects: NO_EFFECTS };
      }
      const next: AllocationState = { ...state, lastFrameAt: event.at };
      if (!event.active) return { state: next, effects: NO_EFFECTS };
      return {
        state: { ...next, lastActivityAt: event.at },
        effects: [{ type: 'lease' }],
      };
    }

    case 'socket-closed': {
      if (!connectionMatches(state, event.allocationId, event.connectionId)) {
        return { state, effects: NO_EFFECTS };
      }
      return { state: { ...state, kind: 'disconnected' }, effects: NO_EFFECTS };
    }

    case 'provider-gone': {
      // The provider reports the sandbox gone: proof of a physical stop, so a
      // preserved unconfirmed ref and its retry schedule are cleared even when
      // routing was already `stopped` from an exhausted ladder.
      if (state.kind === 'stopped') {
        return {
          state: {
            ...state,
            unconfirmedProviderRef: null,
            stopAttempt: 0,
            stopAt: null,
          },
          effects: NO_EFFECTS,
        };
      }
      return { state: initialAllocationState(), effects: NO_EFFECTS };
    }

    case 'provider-failed': {
      if (state.kind === 'stopped' || state.kind === 'stopping')
        return { state, effects: NO_EFFECTS };
      return {
        ...enterStopping(state, event.at, timers, event.reason),
        routeFailure: event.reason,
      };
    }

    case 'stop-requested': {
      if (state.kind === 'stopped' || state.kind === 'stopping') {
        return { state, effects: NO_EFFECTS };
      }
      return enterStopping(state, event.at, timers, event.reason);
    }

    case 'resume-verified-stop': {
      if (state.kind !== 'stopped' || state.unconfirmedProviderRef !== event.providerRef)
        return { state, effects: NO_EFFECTS };
      return enterStopping(
        {
          ...state,
          allocationId: event.allocationId,
          providerRef: event.providerRef,
          unconfirmedProviderRef: null,
        },
        event.at,
        timers,
        'sandbox_stopped'
      );
    }

    case 'stop-result': {
      if (state.kind !== 'stopping' || state.allocationId !== event.allocationId) {
        return { state, effects: NO_EFFECTS };
      }
      // Ignore a result for an attempt that has been superseded.
      if (event.stopAttempt !== state.stopAttempt || state.stopPending) {
        return { state, effects: NO_EFFECTS };
      }
      if (event.confirmed) {
        if (event.retryCreate) {
          const retryEvent = event.retryCreate;
          const retry = createRetryPlan(state, retryEvent, timers);
          if (
            retry === null ||
            event.at + retry.pauseMs >= (retryEvent.retryDeadlineAt ?? Infinity)
          ) {
            return exhaustedCreate(true);
          }
          return {
            state: {
              ...initialAllocationState(),
              kind: 'creating',
              allocationId: retryEvent.nextAllocationId,
              createAttempt: state.createAttempt,
              createDeadlineAt: event.at + retry.pauseMs,
              createStorageRetry: retry.storage,
              startupFailureRetry: state.startupFailureRetry,
            },
            effects: NO_EFFECTS,
          };
        }
        return {
          state: { ...initialAllocationState(), startupFailureRetry: state.startupFailureRetry },
          effects: NO_EFFECTS,
        };
      }
      return scheduleStopAttempt(state, event.at, timers);
    }

    case 'tick':
      return reduceTick(state, event, timers);

    default:
      return { state, effects: NO_EFFECTS };
  }
}

function reduceTick(
  state: AllocationState,
  event: Extract<AllocationEvent, { type: 'tick' }>,
  timers: SandboxTimers
): AllocationReduction {
  switch (state.kind) {
    case 'creating': {
      if (state.createDeadlineAt === null || event.at < state.createDeadlineAt) {
        return { state, effects: NO_EFFECTS };
      }
      if (state.createStorageRetry?.paused) {
        const storageRetry = state.createStorageRetry;
        // An alarm that wakes after the window closed must not start a create,
        // and with no route attempt time left the routes' own deadline owns the
        // failure, so nothing is failed here for that case.
        if (!event.retryAllowed || event.at >= storageRetry.until) {
          return exhaustedCreate(event.retryAllowed);
        }
        // A storage retry is not an ordinary create attempt, so the provider,
        // billing and timeout budgets keep the base they had before it.
        return {
          state: {
            ...state,
            allocationId: event.nextAllocationId,
            providerRef: null,
            createDeadlineAt: event.at + timers.providerCreateMs,
            createStorageRetry: { ...storageRetry, paused: false },
          },
          effects: [{ type: 'create', allocationId: event.nextAllocationId }],
        };
      }
      if (event.retryAllowed && state.createAttempt < CREATE_ATTEMPT_LIMIT) {
        return {
          state: {
            ...state,
            allocationId: event.nextAllocationId,
            providerRef: null,
            createDeadlineAt: event.at + timers.providerCreateMs,
            createAttempt: state.createAttempt + 1,
          },
          effects: [{ type: 'create', allocationId: event.nextAllocationId }],
        };
      }
      return exhaustedCreate(event.retryAllowed);
    }

    case 'starting': {
      if (state.firstConnectDeadlineAt === null || event.at < state.firstConnectDeadlineAt) {
        return { state, effects: NO_EFFECTS };
      }
      return enterStopping(state, event.at, timers, 'connection_lost');
    }

    case 'connected': {
      if (state.lastFrameAt !== null && event.at >= state.lastFrameAt + timers.heartbeatMs) {
        return { state, effects: [{ type: 'close-socket' }] };
      }
      if (state.lastActivityAt !== null && event.at >= state.lastActivityAt + timers.idleMs) {
        return enterStopping(state, event.at, timers, 'sandbox_stopped');
      }
      return { state, effects: NO_EFFECTS };
    }

    case 'disconnected': {
      // The idle deadline still governs after a socket close: a disconnect must
      // not extend the idle window, or a sandbox that stops itself at the
      // idle boundary would hold its allocation for the whole reconnect wait.
      if (
        state.lastActivityAt !== null &&
        event.at >= state.lastActivityAt + timers.idleMs &&
        (state.lastFrameAt === null ||
          state.lastActivityAt + timers.idleMs <= state.lastFrameAt + timers.reconnectMs)
      ) {
        return enterStopping(state, event.at, timers, 'sandbox_stopped');
      }
      if (state.lastFrameAt === null || event.at < state.lastFrameAt + timers.reconnectMs) {
        return { state, effects: NO_EFFECTS };
      }
      return enterStopping(state, event.at, timers, 'connection_lost');
    }

    case 'stopping': {
      if (state.stopAt === null || event.at < state.stopAt) {
        return { state, effects: NO_EFFECTS };
      }
      if (state.stopPending) {
        // The scheduled attempt is due: issue exactly one stop for it.
        return {
          state: { ...state, stopPending: false, stopAt: event.at + timers.providerStopAttemptMs },
          effects: [{ type: 'stop', stopAttempt: state.stopAttempt }],
        };
      }
      // The in-flight attempt has not produced a result: supersede it.
      return supersedeStopAttempt(state, event.at, timers);
    }

    case 'stopped': {
      if (state.unconfirmedProviderRef === null) return { state, effects: NO_EFFECTS };
      if (state.stopAttempt >= maxStopAttemptsWithRetries(timers)) {
        return state.stopAt === null
          ? { state, effects: NO_EFFECTS }
          : { state: { ...state, stopAt: null }, effects: NO_EFFECTS };
      }
      if (state.stopAt !== null && event.at < state.stopAt) {
        return { state, effects: NO_EFFECTS };
      }
      // Retry an unconfirmed stop once per slow interval. It is a single attempt,
      // not the fast ladder, so a hung provider call costs one timeout at most.
      const attempt = Math.max(state.stopAttempt, maxStopAttempts(timers)) + 1;
      return {
        state: {
          ...state,
          kind: 'stopping',
          providerRef: state.unconfirmedProviderRef,
          unconfirmedProviderRef: null,
          stopAttempt: attempt,
          stopPending: false,
          stopAt: event.at + timers.providerStopAttemptMs,
        },
        effects: [{ type: 'stop', stopAttempt: attempt }],
      };
    }

    default:
      return { state, effects: NO_EFFECTS };
  }
}

/**
 * The create call is done for this episode: its attempt budget is spent while
 * the routes still had attempt time, or no route attempt time remains (whose
 * deadline sweep owns the failure). A spent budget fails the routes now, so the
 * reader reaches the failure state instead of waiting out the attempt deadline
 * for a sandbox that never started.
 */
function exhaustedCreate(retryAllowed: boolean): AllocationReduction {
  return {
    state: initialAllocationState(),
    effects: NO_EFFECTS,
    ...(retryAllowed ? { routeFailure: 'sandbox_create_failed' as const } : {}),
  };
}

/**
 * The earliest deadline the allocation owns, or null when it owns none. The DO
 * keeps exactly one alarm set to this instant. `stopping` always owns one.
 */
export function nextAllocationAlarmAt(
  state: AllocationState,
  timers: SandboxTimers,
  now = Date.now()
): number | null {
  switch (state.kind) {
    case 'creating':
      return state.createDeadlineAt;
    case 'starting':
      return state.firstConnectDeadlineAt;
    case 'connected': {
      const candidates: number[] = [];
      if (state.lastFrameAt !== null) candidates.push(state.lastFrameAt + timers.heartbeatMs);
      if (state.lastActivityAt !== null) candidates.push(state.lastActivityAt + timers.idleMs);
      return candidates.length === 0 ? null : Math.min(...candidates);
    }
    case 'disconnected': {
      const candidates: number[] = [];
      if (state.lastActivityAt !== null) candidates.push(state.lastActivityAt + timers.idleMs);
      if (state.lastFrameAt !== null) candidates.push(state.lastFrameAt + timers.reconnectMs);
      return candidates.length === 0 ? null : Math.min(...candidates);
    }
    case 'stopping':
      return state.stopAt;
    case 'stopped': {
      if (state.unconfirmedProviderRef === null) return null;
      if (state.stopAt !== null) return state.stopAt;
      // A row persisted before slow stop retries existed carries no deadline.
      // Arm it on the slow retry interval while its retry budget remains.
      return state.stopAttempt < maxStopAttemptsWithRetries(timers)
        ? now + timers.providerStopRetryMs
        : null;
    }
    default:
      return null;
  }
}
