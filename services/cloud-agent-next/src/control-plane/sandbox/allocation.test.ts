import { describe, expect, it } from 'vitest';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import {
  CREATE_ATTEMPT_LIMIT,
  STARTUP_FAILURE_ATTEMPT_LIMIT,
  UNCONFIRMED_STOP_RETRY_ATTEMPTS,
  initialAllocationState,
  nextAllocationAlarmAt,
  reduceAllocation,
  type AllocationState,
} from './allocation.js';

const TIMERS = CONTROL_PLANE_TIMERS.sandbox;
const MAX_ATTEMPTS = TIMERS.providerStopLadderMs.length + 1;

/** A socket lost after activity, with the two deadlines pinned for a case. */
function disconnectedState(lastActivityAt: number, lastFrameAt: number): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'disconnected',
    allocationId: 'alloc-1',
    providerRef: 'ref-1',
    lastActivityAt,
    lastFrameAt,
  };
}

/** The last allowed stop attempt; one more retryable result exhausts the ladder. */
function stoppingState(): AllocationState {
  return {
    ...initialAllocationState(),
    kind: 'stopping',
    allocationId: 'alloc-1',
    providerRef: 'ref-1',
    stopAttempt: MAX_ATTEMPTS,
    stopPending: false,
    stopAt: 0,
  };
}

describe('allocation stop-ladder exhaustion', () => {
  it('keeps the provider ref when a retryable result exhausts the ladder', () => {
    const state = stoppingState();
    const { state: next } = reduceAllocation(
      state,
      {
        type: 'stop-result',
        at: 0,
        allocationId: 'alloc-1',
        stopAttempt: MAX_ATTEMPTS,
        confirmed: false,
      },
      TIMERS
    );
    expect(next.kind).toBe('stopped');
    expect(next.providerRef).toBeNull();
    expect(next.unconfirmedProviderRef).toBe('ref-1');
  });

  it('keeps the provider ref when the backstop supersedes the last attempt', () => {
    const state = stoppingState();
    const { state: next } = reduceAllocation(
      state,
      { type: 'tick', at: 1, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(next.kind).toBe('stopped');
    expect(next.providerRef).toBeNull();
    expect(next.unconfirmedProviderRef).toBe('ref-1');
  });

  it('does not keep the ref for a confirmed stop', () => {
    const state = stoppingState();
    const { state: next } = reduceAllocation(
      state,
      {
        type: 'stop-result',
        at: 0,
        allocationId: 'alloc-1',
        stopAttempt: MAX_ATTEMPTS,
        confirmed: true,
      },
      TIMERS
    );
    expect(next).toEqual(initialAllocationState());
    expect(next.unconfirmedProviderRef).toBeNull();
  });

  it('clears the preserved ref once the provider reports gone', () => {
    const stopped: AllocationState = {
      ...initialAllocationState(),
      unconfirmedProviderRef: 'ref-1',
    };
    const { state: next } = reduceAllocation(stopped, { type: 'provider-gone', at: 0 }, TIMERS);
    expect(next.kind).toBe('stopped');
    expect(next.unconfirmedProviderRef).toBeNull();
  });

  it('schedules a slow retry instead of dropping the alarm after the stop ladder is exhausted', () => {
    const exhaustedAt = 1_000;
    const stopped = reduceAllocation(
      stoppingState(),
      {
        type: 'stop-result',
        at: exhaustedAt,
        allocationId: 'alloc-1',
        stopAttempt: MAX_ATTEMPTS,
        confirmed: false,
      },
      TIMERS
    ).state;
    expect(stopped.kind).toBe('stopped');
    expect(stopped.unconfirmedProviderRef).toBe('ref-1');
    const retryAt = exhaustedAt + TIMERS.providerStopRetryMs;
    expect(stopped.stopAt).toBe(retryAt);
    expect(nextAllocationAlarmAt(stopped, TIMERS)).toBe(retryAt);

    const early = reduceAllocation(
      stopped,
      { type: 'tick', at: retryAt - 1, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(early.state).toBe(stopped);
    expect(early.effects).toEqual([]);

    const due = reduceAllocation(
      stopped,
      { type: 'tick', at: retryAt, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(due.state.kind).toBe('stopping');
    expect(due.state.providerRef).toBe('ref-1');
    expect(due.state.unconfirmedProviderRef).toBeNull();
    expect(due.state.stopAttempt).toBe(MAX_ATTEMPTS + 1);
    expect(due.effects).toEqual([{ type: 'stop', stopAttempt: MAX_ATTEMPTS + 1 }]);
  });

  it('bounds the slow retries and keeps the unconfirmed ref after the budget is spent', () => {
    const exhaustedAt = 1_000;
    let state = reduceAllocation(
      stoppingState(),
      {
        type: 'stop-result',
        at: exhaustedAt,
        allocationId: 'alloc-1',
        stopAttempt: MAX_ATTEMPTS,
        confirmed: false,
      },
      TIMERS
    ).state;
    let retryAt = exhaustedAt + TIMERS.providerStopRetryMs;
    for (let retry = 1; retry <= UNCONFIRMED_STOP_RETRY_ATTEMPTS; retry += 1) {
      expect(nextAllocationAlarmAt(state, TIMERS)).toBe(retryAt);
      const started = reduceAllocation(
        state,
        { type: 'tick', at: retryAt, nextAllocationId: 'alloc-2', retryAllowed: false },
        TIMERS
      );
      const attempt = MAX_ATTEMPTS + retry;
      expect(started.effects).toEqual([{ type: 'stop', stopAttempt: attempt }]);
      const failedAt = retryAt + TIMERS.providerStopAttemptMs;
      state = reduceAllocation(
        started.state,
        {
          type: 'stop-result',
          at: failedAt,
          allocationId: null,
          stopAttempt: attempt,
          confirmed: false,
        },
        TIMERS
      ).state;
      expect(state.kind).toBe('stopped');
      expect(state.unconfirmedProviderRef).toBe('ref-1');
      retryAt = failedAt + TIMERS.providerStopRetryMs;
      if (retry < UNCONFIRMED_STOP_RETRY_ATTEMPTS) {
        expect(state.stopAt).toBe(retryAt);
        expect(nextAllocationAlarmAt(state, TIMERS)).toBe(retryAt);
      } else {
        expect(state.stopAt).toBeNull();
        expect(nextAllocationAlarmAt(state, TIMERS)).toBeNull();
      }
    }
  });

  it('resumes the slow retry loop for a persisted unconfirmed stop with no deadline', () => {
    const stopped: AllocationState = {
      ...initialAllocationState(),
      unconfirmedProviderRef: 'ref-1',
      stopAt: null,
    };
    expect(nextAllocationAlarmAt(stopped, TIMERS, 1_000)).toBe(1_000 + TIMERS.providerStopRetryMs);
    const due = reduceAllocation(
      stopped,
      { type: 'tick', at: 1_000, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(due.state.kind).toBe('stopping');
    expect(due.state.providerRef).toBe('ref-1');
    expect(due.state.unconfirmedProviderRef).toBeNull();
    expect(due.state.stopAttempt).toBe(MAX_ATTEMPTS + 1);
    expect(due.effects).toEqual([{ type: 'stop', stopAttempt: MAX_ATTEMPTS + 1 }]);
  });

  it('clears the preserved ref when a slow retry confirms the stop', () => {
    const exhaustedAt = 1_000;
    const stopped = reduceAllocation(
      stoppingState(),
      {
        type: 'stop-result',
        at: exhaustedAt,
        allocationId: 'alloc-1',
        stopAttempt: MAX_ATTEMPTS,
        confirmed: false,
      },
      TIMERS
    ).state;
    const retryAt = exhaustedAt + TIMERS.providerStopRetryMs;
    const started = reduceAllocation(
      stopped,
      { type: 'tick', at: retryAt, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    ).state;
    const confirmed = reduceAllocation(
      started,
      {
        type: 'stop-result',
        at: retryAt + TIMERS.providerStopAttemptMs,
        allocationId: null,
        stopAttempt: started.stopAttempt,
        confirmed: true,
      },
      TIMERS
    );
    expect(confirmed.state).toEqual(initialAllocationState());
    expect(nextAllocationAlarmAt(confirmed.state, TIMERS)).toBeNull();
  });
});

describe('allocation startup-failure retry budget', () => {
  /** Drive the loop a failing start produces: ensure, fail, confirmed stop, ensure. */
  function allocationsUntilFailure() {
    let state: AllocationState = initialAllocationState();
    let at = 1_000;
    // The loop may launch only as many allocations as the budget allows; a
    // regression that keeps retrying fails here instead of looping forever.
    for (let launched = 1; launched <= STARTUP_FAILURE_ATTEMPT_LIMIT; launched += 1) {
      const allocationId = `alloc-${launched}`;
      const ensured = reduceAllocation(state, { type: 'ensure', at, allocationId }, TIMERS);
      expect(ensured.state.kind).toBe('creating');
      const failed = reduceAllocation(
        ensured.state,
        { type: 'startup-failed', at: at + 4_000, allocationId, code: 'install_interrupted' },
        TIMERS
      );
      expect(failed.state.kind).toBe('stopping');
      if (failed.routeFailure !== undefined) {
        expect(launched).toBe(STARTUP_FAILURE_ATTEMPT_LIMIT);
        return { launched, routeFailure: failed.routeFailure, state: failed.state };
      }
      expect(failed.routeFailure).toBeUndefined();
      expect(launched).toBeLessThan(STARTUP_FAILURE_ATTEMPT_LIMIT);
      const stopped = reduceAllocation(
        failed.state,
        { type: 'stop-result', at: at + 5_000, allocationId, stopAttempt: 1, confirmed: true },
        TIMERS
      );
      expect(stopped.state.kind).toBe('stopped');
      state = stopped.state;
      at += 10_000;
    }
    throw new Error('the startup-failure budget did not stop the allocation loop');
  }

  it('stops allocating after the bound and fails the routes with a typed reason', () => {
    const { launched, routeFailure, state } = allocationsUntilFailure();
    expect(launched).toBe(STARTUP_FAILURE_ATTEMPT_LIMIT);
    expect(routeFailure).toBe('runtime_startup_failed');
    // The spent window survives the stop, so a retry inside it fails at once.
    expect(state.startupFailureRetry?.attempts).toBe(STARTUP_FAILURE_ATTEMPT_LIMIT);
  });

  it('starts a fresh budget once the window closed', () => {
    expect(allocationsUntilFailure().launched).toBeGreaterThan(1);
    // A failure after the window closed is a new episode, not another retry.
    const isolated = reduceAllocation(
      {
        ...initialAllocationState(),
        kind: 'creating',
        allocationId: 'alloc-isolated',
        startupFailureRetry: { until: 1_000, attempts: STARTUP_FAILURE_ATTEMPT_LIMIT - 1 },
      },
      {
        type: 'startup-failed',
        at: 2_000,
        allocationId: 'alloc-isolated',
        code: 'install_interrupted',
      },
      TIMERS
    );
    expect(isolated.routeFailure).toBeUndefined();
    expect(isolated.state.startupFailureRetry).toEqual({
      attempts: 1,
      until: 2_000 + TIMERS.startupFailureRetryWindowMs,
    });
  });

  it('clears the window once the wrapper connects', () => {
    const creating: AllocationState = {
      ...initialAllocationState(),
      kind: 'starting',
      allocationId: 'alloc-1',
      startupFailureRetry: { until: 100_000, attempts: 2 },
    };
    const { state } = reduceAllocation(
      creating,
      {
        type: 'hello-accepted',
        at: 2_000,
        allocationId: 'alloc-1',
        connectionId: 'conn',
        wrapperId: 'w',
      },
      TIMERS
    );
    expect(state.startupFailureRetry).toBeNull();
  });
});

describe('allocation snapshot launch retry', () => {
  const creating: AllocationState = {
    ...initialAllocationState(),
    kind: 'creating',
    allocationId: 'alloc-1',
    providerRef: 'ref-1',
    createDeadlineAt: 300_000,
    createAttempt: 1,
  };

  it('moves the create deadline to the retry bound', () => {
    const reduction = reduceAllocation(
      creating,
      { type: 'snapshot-retry', at: 310_000, allocationId: 'alloc-1', createDeadlineAt: 610_000 },
      TIMERS
    );
    expect(reduction.state).toEqual({ ...creating, createDeadlineAt: 610_000 });
    expect(reduction.effects).toEqual([]);
  });

  it('keeps the retry from expiring at the first attempt deadline', () => {
    const { state } = reduceAllocation(
      creating,
      { type: 'snapshot-retry', at: 310_000, allocationId: 'alloc-1', createDeadlineAt: 610_000 },
      TIMERS
    );
    const tick = reduceAllocation(
      state,
      { type: 'tick', at: 320_000, nextAllocationId: 'alloc-2', retryAllowed: true },
      TIMERS
    );
    expect(tick.state).toBe(state);
    expect(tick.effects).toEqual([]);
    expect(nextAllocationAlarmAt(state, TIMERS)).toBe(610_000);
  });

  it.each([
    ['another allocation', { ...creating, allocationId: 'alloc-2' }],
    ['a connected allocation', { ...creating, kind: 'connected' as const }],
  ])('ignores a retry for %s', (_name, state) => {
    const reduction = reduceAllocation(
      state,
      { type: 'snapshot-retry', at: 310_000, allocationId: 'alloc-1', createDeadlineAt: 610_000 },
      TIMERS
    );
    expect(reduction.state).toBe(state);
  });
});

describe('allocation idle deadline while disconnected', () => {
  it('stops on the idle deadline when it is the earlier deadline', () => {
    // Activity at 0, so the idle deadline is 10 min. The socket closed at 9 min
    // (1 min before it), so the reconnect wait would not end until 14 min. The
    // idle deadline governs.
    const state = disconnectedState(0, TIMERS.idleMs - 60_000);
    const reduction = reduceAllocation(
      state,
      { type: 'tick', at: TIMERS.idleMs, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(reduction.state.kind).toBe('stopping');
    expect(reduction.stopReason).toBe('sandbox_stopped');
    expect(reduction.effects).toEqual([{ type: 'stop', stopAttempt: 1 }]);
  });

  it('waits for the reconnect deadline when it is the earlier deadline', () => {
    // Activity at 0, socket closed at 0, reconnect at 90 s, idle at 10 min.
    const state = disconnectedState(0, 0);
    const early = reduceAllocation(
      state,
      {
        type: 'tick',
        at: TIMERS.reconnectMs - 1,
        nextAllocationId: 'alloc-2',
        retryAllowed: false,
      },
      TIMERS
    );
    expect(early.state.kind).toBe('disconnected');
    const due = reduceAllocation(
      state,
      {
        type: 'tick',
        at: TIMERS.reconnectMs,
        nextAllocationId: 'alloc-2',
        retryAllowed: false,
      },
      TIMERS
    );
    expect(due.state.kind).toBe('stopping');
    expect(due.stopReason).toBe('connection_lost');
  });

  it('arms the alarm at the earlier of the idle and reconnect deadlines', () => {
    // Socket closed at 9 min: idle (10 min) is earlier than reconnect (10.5 min).
    expect(nextAllocationAlarmAt(disconnectedState(0, TIMERS.idleMs - 60_000), TIMERS)).toBe(
      TIMERS.idleMs
    );
    // Socket closed at 0: reconnect (90 s) is earlier than idle (10 min).
    expect(nextAllocationAlarmAt(disconnectedState(0, 0), TIMERS)).toBe(TIMERS.reconnectMs);
  });
});

describe('allocation recovery after delivery', () => {
  it('keeps the reconnect window when delivery advances activity past the last frame', () => {
    const state = disconnectedState(1_000, 0);
    expect(nextAllocationAlarmAt(state, TIMERS)).toBe(TIMERS.reconnectMs);
    const early = reduceAllocation(
      state,
      { type: 'tick', at: 61_000, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(early.state.kind).toBe('disconnected');
    const due = reduceAllocation(
      state,
      { type: 'tick', at: TIMERS.reconnectMs, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(due.stopReason).toBe('connection_lost');
  });

  it('preserves the activity clock and heartbeat deadline after a late reconnect', () => {
    const reconnectAt = 70_000;
    const connected = reduceAllocation(
      disconnectedState(1_000, 0),
      {
        type: 'hello-accepted',
        at: reconnectAt,
        allocationId: 'alloc-1',
        connectionId: 'conn-2',
        wrapperId: 'wr-2',
      },
      TIMERS
    ).state;
    expect(connected.kind).toBe('connected');
    expect(connected.lastActivityAt).toBe(1_000);
    expect(nextAllocationAlarmAt(connected, TIMERS)).toBe(reconnectAt + TIMERS.heartbeatMs);
    const reduction = reduceAllocation(
      connected,
      { type: 'tick', at: reconnectAt, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(reduction.state.kind).toBe('connected');
  });

  it.each(['wr-1', 'wr-2'])(
    'does not reset activity or extend the idle window when %s reconnects',
    wrapperId => {
      const lastActivityAt = 1_000;
      const idleDeadlineAt = lastActivityAt + TIMERS.idleMs;
      const reconnectAt = idleDeadlineAt - 10_000;
      const reconnected = reduceAllocation(
        {
          ...disconnectedState(lastActivityAt, reconnectAt - 5_000),
          connectionId: 'conn-1',
          wrapperId: 'wr-1',
        },
        {
          type: 'hello-accepted',
          at: reconnectAt,
          allocationId: 'alloc-1',
          connectionId: 'conn-2',
          wrapperId,
        },
        TIMERS
      );
      expect(reconnected.state.kind).toBe('connected');
      expect(reconnected.state.lastFrameAt).toBe(reconnectAt);
      expect(reconnected.state.lastActivityAt).toBe(lastActivityAt);
      expect(reconnected.effects).toEqual([]);
      expect(nextAllocationAlarmAt(reconnected.state, TIMERS)).toBe(idleDeadlineAt);

      const heartbeat = reduceAllocation(
        reconnected.state,
        {
          type: 'heartbeat',
          at: idleDeadlineAt - 1,
          allocationId: 'alloc-1',
          connectionId: 'conn-2',
          active: false,
        },
        TIMERS
      );
      expect(heartbeat.state.lastFrameAt).toBe(idleDeadlineAt - 1);
      expect(heartbeat.state.lastActivityAt).toBe(lastActivityAt);
      expect(heartbeat.effects).toEqual([]);
      expect(nextAllocationAlarmAt(heartbeat.state, TIMERS)).toBe(idleDeadlineAt);

      const early = reduceAllocation(
        heartbeat.state,
        {
          type: 'tick',
          at: idleDeadlineAt - 1,
          nextAllocationId: 'alloc-2',
          retryAllowed: false,
        },
        TIMERS
      );
      expect(early.state.kind).toBe('connected');
      expect(early.effects).toEqual([]);

      const due = reduceAllocation(
        heartbeat.state,
        { type: 'tick', at: idleDeadlineAt, nextAllocationId: 'alloc-2', retryAllowed: false },
        TIMERS
      );
      expect(due.state.kind).toBe('stopping');
      expect(due.stopReason).toBe('sandbox_stopped');
      expect(due.effects).toEqual([{ type: 'stop', stopAttempt: 1 }]);
    }
  );
});

describe('allocation create retry', () => {
  const CREATE_FAILED_AT = TIMERS.providerCreateMs;

  function creatingState(): AllocationState {
    return {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: 'alloc-1',
      createDeadlineAt: CREATE_FAILED_AT,
      createAttempt: 1,
    };
  }

  function failCreate(retryAllowed: boolean) {
    return reduceAllocation(
      creatingState(),
      {
        type: 'create-failed',
        at: CREATE_FAILED_AT,
        allocationId: 'alloc-1',
        nextAllocationId: 'alloc-2',
        retryAllowed,
      },
      TIMERS
    );
  }

  it('retries a failed create after the short pause, not a full create deadline', () => {
    const { state: waiting, effects } = failCreate(true);
    expect(effects).toEqual([]);
    expect(waiting.kind).toBe('creating');
    expect(waiting.allocationId).toBe('alloc-2');
    expect(waiting.providerRef).toBeNull();
    const retryAt = CREATE_FAILED_AT + TIMERS.providerCreateRetryMs;
    expect(nextAllocationAlarmAt(waiting, TIMERS)).toBe(retryAt);

    const early = reduceAllocation(
      waiting,
      { type: 'tick', at: retryAt - 1, nextAllocationId: 'alloc-3', retryAllowed: true },
      TIMERS
    );
    expect(early.state).toEqual(waiting);
    expect(early.effects).toEqual([]);

    const due = reduceAllocation(
      waiting,
      { type: 'tick', at: retryAt, nextAllocationId: 'alloc-3', retryAllowed: true },
      TIMERS
    );
    expect(due.effects).toEqual([{ type: 'create', allocationId: 'alloc-3' }]);
    expect(due.state.createDeadlineAt).toBe(retryAt + TIMERS.providerCreateMs);
  });

  it('does not wait beyond an admission deadline during the create retry pause', () => {
    const retryDeadlineAt = CREATE_FAILED_AT + 5_000;
    const { state } = reduceAllocation(
      creatingState(),
      {
        type: 'create-failed',
        at: CREATE_FAILED_AT,
        allocationId: 'alloc-1',
        nextAllocationId: 'alloc-2',
        retryAllowed: true,
        retryDeadlineAt,
      },
      TIMERS
    );
    expect(nextAllocationAlarmAt(state, TIMERS)).toBe(retryDeadlineAt);
  });

  it('stops instead of retrying when no route attempt time remains', () => {
    const { state, effects } = failCreate(false);
    expect(state).toEqual(initialAllocationState());
    expect(effects).toEqual([]);
  });

  it('retries exactly once inside the attempt budget', () => {
    // Attempt 1 fails: the budget allows the one retry.
    const first = failCreate(true);
    expect(first.state.createAttempt).toBe(1);
    expect(first.routeFailure).toBeUndefined();

    // The retry (attempt 2) fails: the budget is spent, so the routes are told
    // now instead of waiting out the attempt deadline.
    const retrying: AllocationState = {
      ...first.state,
      allocationId: 'alloc-2',
      createAttempt: 2,
      createDeadlineAt: CREATE_FAILED_AT + TIMERS.providerCreateRetryMs,
    };
    const second = reduceAllocation(
      retrying,
      {
        type: 'create-failed',
        at: CREATE_FAILED_AT + TIMERS.providerCreateRetryMs,
        allocationId: 'alloc-2',
        nextAllocationId: 'alloc-3',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(second.state).toEqual(initialAllocationState());
    expect(second.routeFailure).toBe('sandbox_create_failed');

    // A deadline tick after the budget is spent does not start a third create
    // either, even before the failed create is dispatched.
    const third = reduceAllocation(
      retrying,
      {
        type: 'tick',
        at: CREATE_FAILED_AT + TIMERS.providerCreateRetryMs,
        nextAllocationId: 'alloc-3',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(third.state).toEqual(initialAllocationState());
    expect(third.routeFailure).toBe('sandbox_create_failed');
  });

  it('reports the route failure only while the routes still had attempt time', () => {
    const state = { ...creatingState(), createAttempt: CREATE_ATTEMPT_LIMIT };
    const expired = reduceAllocation(
      state,
      {
        type: 'create-failed',
        at: CREATE_FAILED_AT,
        allocationId: 'alloc-1',
        nextAllocationId: 'alloc-2',
        retryAllowed: false,
      },
      TIMERS
    );
    expect(expired.state).toEqual(initialAllocationState());
    expect(expired.routeFailure).toBeUndefined();

    const tickExpired = reduceAllocation(
      state,
      { type: 'tick', at: CREATE_FAILED_AT, nextAllocationId: 'alloc-2', retryAllowed: false },
      TIMERS
    );
    expect(tickExpired.state).toEqual(initialAllocationState());
    expect(tickExpired.routeFailure).toBeUndefined();
  });

  it('denies a third create even before its result could arrive', () => {
    // The budget's second create is in flight (attempt 2, retry pause over).
    const retrying: AllocationState = {
      ...creatingState(),
      allocationId: 'alloc-2',
      createAttempt: 2,
      createDeadlineAt: CREATE_FAILED_AT + TIMERS.providerCreateRetryMs,
    };
    // The budget denies the third create and ends the episode without waiting
    // for the in-flight result.
    const due = reduceAllocation(
      retrying,
      {
        type: 'tick',
        at: CREATE_FAILED_AT + TIMERS.providerCreateRetryMs,
        nextAllocationId: 'alloc-3',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(due.effects).toEqual([]);
    expect(due.state.kind).toBe('stopped');
    expect(due.routeFailure).toBe('sandbox_create_failed');
  });
});

describe('allocation storage-preflight create retry window', () => {
  const FIRST_FAILURE_AT = 1_000_000;

  function creatingState(overrides: Partial<AllocationState> = {}): AllocationState {
    return {
      ...initialAllocationState(),
      kind: 'creating',
      allocationId: 'alloc-1',
      createDeadlineAt: FIRST_FAILURE_AT,
      createAttempt: 1,
      ...overrides,
    };
  }

  function failStorage(state: AllocationState, at: number, retryAllowed = true) {
    return reduceAllocation(
      state,
      {
        type: 'create-failed',
        at,
        allocationId: state.allocationId ?? 'alloc-1',
        nextAllocationId: crypto.randomUUID(),
        retryAllowed,
        transientStorage: true,
      },
      TIMERS
    );
  }

  function retry(state: AllocationState, at: number, retryAllowed = true) {
    return reduceAllocation(
      state,
      { type: 'tick', at, nextAllocationId: crypto.randomUUID(), retryAllowed },
      TIMERS
    );
  }

  it('retries a fast storage failure at 10, 30, 90 and 210 s after the first one', () => {
    const offsets: number[] = [];
    let total = 0;
    for (const pause of TIMERS.createStorageRetryPausesMs) {
      total += pause;
      offsets.push(total);
    }
    expect(offsets).toEqual([10_000, 30_000, 90_000, 210_000]);
    expect(offsets.at(-1)).toBeLessThan(TIMERS.createStorageRetryWindowMs);

    let state = creatingState();
    let at = FIRST_FAILURE_AT;
    for (const [index, offset] of offsets.entries()) {
      const paused = failStorage(state, at);
      expect(paused.routeFailure).toBeUndefined();
      expect(paused.state.createStorageRetry).toEqual({
        until: FIRST_FAILURE_AT + TIMERS.createStorageRetryWindowMs,
        retries: index + 1,
        paused: true,
      });
      expect(nextAllocationAlarmAt(paused.state, TIMERS)).toBe(FIRST_FAILURE_AT + offset);

      const started = retry(paused.state, FIRST_FAILURE_AT + offset);
      expect(started.effects).toHaveLength(1);
      // A storage retry is not an ordinary create attempt.
      expect(started.state.createAttempt).toBe(1);
      expect(started.state.createStorageRetry).toMatchObject({ retries: index + 1, paused: false });
      // A started retry keeps a full create bound of its own.
      expect(started.state.createDeadlineAt).toBe(
        FIRST_FAILURE_AT + offset + TIMERS.providerCreateMs
      );
      state = started.state;
      at = FIRST_FAILURE_AT + offset;
    }

    // The fifth attempt fails: the ladder is spent, so the routes learn now.
    const exhausted = failStorage(state, at);
    expect(exhausted.state).toEqual(initialAllocationState());
    expect(exhausted.routeFailure).toBe('sandbox_create_failed');
  });

  it('fails at the window boundary instead of pausing past it', () => {
    const paused = failStorage(creatingState(), FIRST_FAILURE_AT);
    const started = retry(paused.state, FIRST_FAILURE_AT + 10_000).state;
    // The next 20 s pause would end after the window closes, so it is not made.
    const late = FIRST_FAILURE_AT + TIMERS.createStorageRetryWindowMs - 10_000;
    const stopped = failStorage(started, late);
    expect(stopped.state).toEqual(initialAllocationState());
    expect(stopped.routeFailure).toBe('sandbox_create_failed');
  });

  it('never starts a retry after the route attempt deadline', () => {
    const noRouteTime = failStorage(creatingState(), FIRST_FAILURE_AT, false);
    expect(noRouteTime.state).toEqual(initialAllocationState());
    // The routes' own deadline owns a failure with no attempt time left.
    expect(noRouteTime.routeFailure).toBeUndefined();

    const paused = failStorage(creatingState(), FIRST_FAILURE_AT);
    const deadlinePassed = retry(paused.state, nextAllocationAlarmAt(paused.state, TIMERS)!, false);
    expect(deadlinePassed.effects).toEqual([]);
    expect(deadlinePassed.state).toEqual(initialAllocationState());
    expect(deadlinePassed.routeFailure).toBeUndefined();
  });

  it('stops instead of retrying when the user stops during the pause', () => {
    const paused = failStorage(creatingState(), FIRST_FAILURE_AT);
    const stopped = reduceAllocation(
      paused.state,
      { type: 'stop-requested', at: FIRST_FAILURE_AT + 1_000, reason: 'preparation_cancelled' },
      TIMERS
    );
    expect(stopped.state.kind).toBe('stopping');
    // The instant that would have started the retry only serves the stop ladder.
    const tick = reduceAllocation(
      stopped.state,
      {
        type: 'tick',
        at: nextAllocationAlarmAt(paused.state, TIMERS)!,
        nextAllocationId: 'alloc-x',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(tick.effects).toEqual([]);
    expect(tick.state.kind).toBe('stopping');
  });

  it('caps the pause at the route attempt deadline', () => {
    const retryDeadlineAt = FIRST_FAILURE_AT + 4_000;
    const { state } = reduceAllocation(
      creatingState(),
      {
        type: 'create-failed',
        at: FIRST_FAILURE_AT,
        allocationId: 'alloc-1',
        nextAllocationId: 'alloc-2',
        retryAllowed: true,
        retryDeadlineAt,
        transientStorage: true,
      },
      TIMERS
    );
    expect(nextAllocationAlarmAt(state, TIMERS)).toBe(retryDeadlineAt);
  });

  it('keeps the one-retry budget for every other create failure', () => {
    const first = reduceAllocation(
      creatingState(),
      {
        type: 'create-failed',
        at: FIRST_FAILURE_AT,
        allocationId: 'alloc-1',
        nextAllocationId: 'alloc-2',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(first.state.createStorageRetry).toBeNull();
    expect(nextAllocationAlarmAt(first.state, TIMERS)).toBe(
      FIRST_FAILURE_AT + TIMERS.providerCreateRetryMs
    );

    // A provider failure after a storage retry still gets its one budget retry,
    // because the storage retries did not spend it.
    const afterStorage = retry(
      failStorage(creatingState(), FIRST_FAILURE_AT).state,
      FIRST_FAILURE_AT + 10_000
    ).state;
    const retried = reduceAllocation(
      afterStorage,
      {
        type: 'create-failed',
        at: FIRST_FAILURE_AT + 20_000,
        allocationId: afterStorage.allocationId ?? 'alloc-1',
        nextAllocationId: 'alloc-budget',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(retried.state.createAttempt).toBe(1);
    expect(nextAllocationAlarmAt(retried.state, TIMERS)).toBe(
      FIRST_FAILURE_AT + 20_000 + TIMERS.providerCreateRetryMs
    );
    // The budget retry keeps the open window, so a later storage failure in the
    // same episode cannot start a second one.
    expect(retried.state.createStorageRetry).toMatchObject({ retries: 1 });

    const spent = retry(
      retried.state,
      FIRST_FAILURE_AT + 20_000 + TIMERS.providerCreateRetryMs
    ).state;
    expect(spent.createAttempt).toBe(2);
    const exhausted = reduceAllocation(
      spent,
      {
        type: 'create-failed',
        at: FIRST_FAILURE_AT + 30_000,
        allocationId: spent.allocationId ?? 'alloc-budget',
        nextAllocationId: 'alloc-3',
        retryAllowed: true,
      },
      TIMERS
    );
    expect(exhausted.state).toEqual(initialAllocationState());
    expect(exhausted.routeFailure).toBe('sandbox_create_failed');
  });

  it('keeps the timeout recovery and billing budget after storage retries', () => {
    // A create deadline reached without a failure keeps the one ordinary retry.
    const lostAfterStorage = retry(
      failStorage(creatingState(), FIRST_FAILURE_AT).state,
      FIRST_FAILURE_AT + 10_000
    ).state;
    // The billing exhaustion check reads the same counter, so a meter failure
    // after a storage retry still gets the base budget.
    expect(lostAfterStorage.createAttempt).toBe(1);
    const recovered = retry(lostAfterStorage, FIRST_FAILURE_AT + 10_000 + TIMERS.providerCreateMs);
    expect(recovered.effects).toHaveLength(1);
    expect(recovered.state.createAttempt).toBe(2);
  });

  it('does not start a create from an alarm that wakes after the window closed', () => {
    // A restored pause whose window has closed must fail instead of creating.
    const restored: AllocationState = {
      ...creatingState(),
      createDeadlineAt: FIRST_FAILURE_AT + 10_000,
      createStorageRetry: {
        until: FIRST_FAILURE_AT + TIMERS.createStorageRetryWindowMs,
        retries: 1,
        paused: true,
      },
    };
    const overdue = retry(restored, FIRST_FAILURE_AT + TIMERS.createStorageRetryWindowMs);
    expect(overdue.effects).toEqual([]);
    expect(overdue.state).toEqual(initialAllocationState());
    expect(overdue.routeFailure).toBe('sandbox_create_failed');

    // The same restored pause inside the window still starts its retry.
    const onTime = retry(restored, FIRST_FAILURE_AT + 10_000);
    expect(onTime.effects).toHaveLength(1);
  });
});

describe('allocation socket close origin', () => {
  function connectedState(): AllocationState {
    return {
      ...initialAllocationState(),
      kind: 'connected',
      allocationId: 'alloc-1',
      connectionId: 'conn-1',
      providerRef: 'ref-1',
      wrapperId: 'wr-1',
      lastFrameAt: 0,
    };
  }

  it.each(['peer', 'heartbeat_timeout'] as const)(
    'reduces a %s close to the same disconnected state without storing the origin',
    origin => {
      const { state, effects } = reduceAllocation(
        connectedState(),
        {
          type: 'socket-closed',
          at: 123,
          allocationId: 'alloc-1',
          connectionId: 'conn-1',
          origin,
        },
        TIMERS
      );
      expect(state).toEqual({ ...connectedState(), kind: 'disconnected' });
      expect(effects).toEqual([]);
      expect('origin' in state).toBe(false);
      for (const event of [
        {
          type: 'heartbeat',
          at: 124,
          allocationId: 'alloc-1',
          connectionId: 'conn-1',
          active: true,
        },
        {
          type: 'socket-closed',
          at: 124,
          allocationId: 'alloc-1',
          connectionId: 'conn-1',
          origin,
        },
      ] as const) {
        expect(reduceAllocation(state, event, TIMERS)).toEqual({ state, effects: [] });
      }
    }
  );

  it('ignores a close from a superseded connection regardless of origin', () => {
    const state = connectedState();
    const { state: next, effects } = reduceAllocation(
      state,
      {
        type: 'socket-closed',
        at: 123,
        allocationId: 'alloc-1',
        connectionId: 'conn-other',
        origin: 'peer',
      },
      TIMERS
    );
    expect(next).toBe(state);
    expect(effects).toEqual([]);
  });
});
