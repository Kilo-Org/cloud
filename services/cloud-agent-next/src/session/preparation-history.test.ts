import { describe, expect, it } from 'vitest';
import {
  cloudStatusForPreparingEvent,
  finalizeOtherRunningAttemptsForMessage,
  finalizePreparationAttempt,
  getPreparationSnapshots,
  listPreparationAttempts,
  materializePreparationEvent,
  readPreparationAttempt,
  reconcileStalePreparationAttempts,
} from './preparation-history.js';
import { readPreparationSteps } from './preparation-history.js';
import {
  createMemoryEventQueries,
  readAttempt,
  readStep,
  seedRunningAttempt,
  storedEvent,
} from './preparation-test-helpers.js';

const MINUTE_MS = 60 * 1000;

describe('workspace reset notice', () => {
  it('keeps the reset step and its copy after the attempt completes', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    const detail =
      'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.';
    const stepId = 'phase:workspace_reset';
    materializePreparationEvent(eventQueries, storedEvent(2000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 2000,
      step: 'workspace_reset',
      message: detail,
      action: 'step_started',
      stepId,
      kind: 'phase',
      label: 'workspace reset',
    });
    materializePreparationEvent(eventQueries, storedEvent(2100), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 4,
      timestamp: 2100,
      step: 'workspace_reset',
      message: detail,
      action: 'step_progress',
      stepId,
      detail,
    });
    materializePreparationEvent(eventQueries, storedEvent(3000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 5,
      timestamp: 3000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_completed',
    });

    const steps = readPreparationSteps(eventQueries, attemptId);
    expect(steps.find(step => step.key === 'workspace_reset')).toMatchObject({
      status: 'completed',
      latestDetail: detail,
    });
    expect(readAttempt(eventQueries, attemptId).status).toBe('completed');
  });
});

describe('materializePreparationEvent', () => {
  it('rejects a preparing event whose attemptId exceeds the id length bound', () => {
    const eventQueries = createMemoryEventQueries();
    // An oversized attemptId would become part of an entity_id key and, via
    // findByEntityPrefix, a query bound. Reject it before storage so it can
    // never poison the session (previously it crashed the prefix scan on
    // every reconnect).
    const oversizedAttemptId = 'a'.repeat(1024);

    const applied = materializePreparationEvent(eventQueries, storedEvent(1000), {
      version: 2,
      attemptId: oversizedAttemptId,
      triggerMessageId: 'msg-1',
      revision: 1,
      timestamp: 1000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    expect(applied).toBe(false);
    expect(getPreparationSnapshots(eventQueries)).toEqual([]);
  });

  it('rejects a preparing event whose attemptId contains non-ASCII characters', () => {
    const eventQueries = createMemoryEventQueries();
    // A non-ASCII id would put non-ASCII bytes in the entity_id key, breaking
    // the assumption that findByEntityPrefix's range bound (a JS-side UTF-16
    // increment) agrees with SQLite's UTF-8 byte-order comparison.
    const applied = materializePreparationEvent(eventQueries, storedEvent(1000), {
      version: 2,
      attemptId: 'attempt-\u{1f600}',
      triggerMessageId: 'msg-1',
      revision: 1,
      timestamp: 1000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    expect(applied).toBe(false);
    expect(getPreparationSnapshots(eventQueries)).toEqual([]);
  });

  it('preserves startedAt when attempt_started re-announces a running attempt', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries, { startedAt: 1000 });

    const applied = materializePreparationEvent(eventQueries, storedEvent(60_000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 50_000,
      timestamp: 60_000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    expect(applied).toBe(true);
    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.startedAt).toBe(1000);
    expect(attempt.revision).toBe(50_000);
  });

  it("settles the previous emitter's running steps when the wrapper takes over", () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });

    materializePreparationEvent(eventQueries, storedEvent(lastEventAt + 1000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 50_000,
      timestamp: lastEventAt + 1000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('completed');
    expect(step.completedAt).toBe(lastEventAt + 1000);
  });

  it('settles dangling running steps when the attempt fails', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });

    materializePreparationEvent(eventQueries, storedEvent(lastEventAt + 1000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 50_000,
      timestamp: lastEventAt + 1000,
      step: 'failed',
      message: 'Setup command failed',
      action: 'attempt_failed',
      safeError: 'Setup command failed',
    });

    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('failed');
    expect(step.safeError).toBe('Setup command failed');
  });

  it.each([
    { outcome: { status: 'completed' as const }, expected: { status: 'completed' } },
    {
      outcome: { status: 'failed' as const, safeError: 'boom' },
      expected: { status: 'failed', safeError: 'boom' },
    },
  ])('does not restart a $expected.status attempt', ({ outcome, expected }) => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries, { startedAt: 1000 });
    finalizePreparationAttempt(eventQueries, attemptId, { ...outcome, timestamp: lastEventAt });
    const terminalAttempt = readAttempt(eventQueries, attemptId);

    const applied = materializePreparationEvent(eventQueries, storedEvent(90_000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: terminalAttempt.revision + 1,
      timestamp: 90_000,
      step: 'workspace_setup',
      message: 'Preparing environment',
      action: 'attempt_started',
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(applied).toBe(false);
    expect(attempt).toEqual({ ...terminalAttempt, ...expected });
  });

  it('retains late step history without reopening a terminal attempt', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);
    finalizePreparationAttempt(eventQueries, attemptId, {
      status: 'completed',
      timestamp: lastEventAt,
    });
    const terminalAttempt = readAttempt(eventQueries, attemptId);

    const applied = materializePreparationEvent(eventQueries, storedEvent(90_000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: terminalAttempt.revision + 1,
      timestamp: 90_000,
      step: 'setup_commands',
      message: 'Installing dependencies',
      action: 'step_started',
      stepId: 'command:install',
      kind: 'setup_command',
      label: 'Install dependencies',
    });

    expect(applied).toBe(true);
    expect(readAttempt(eventQueries, attemptId)).toMatchObject({
      status: 'completed',
      revision: terminalAttempt.revision + 1,
    });
    expect(readStep(eventQueries, attemptId, 'command:install')).toMatchObject({
      status: 'running',
      label: 'Install dependencies',
    });
  });
});

describe('finalizePreparationAttempt', () => {
  it('completes a running attempt and its running steps and returns the events', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);

    const events = finalizePreparationAttempt(eventQueries, attemptId, {
      status: 'completed',
      timestamp: 9000,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.status).toBe('completed');
    expect(attempt.completedAt).toBe(9000);
    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('completed');
    expect(step.completedAt).toBe(9000);
    expect(events.map(event => (JSON.parse(event.payload) as { action: string }).action)).toEqual([
      'step_completed',
      'attempt_completed',
    ]);
  });

  it('fails a running attempt with the given safe error', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);

    const events = finalizePreparationAttempt(eventQueries, attemptId, {
      status: 'failed',
      safeError: 'Environment preparation failed',
      timestamp: 9000,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.status).toBe('failed');
    expect(attempt.safeError).toBe('Environment preparation failed');
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').status).toBe('failed');
    expect(events).toHaveLength(2);
  });

  it('is a no-op for terminal and unknown attempts', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId } = seedRunningAttempt(eventQueries);
    finalizePreparationAttempt(eventQueries, attemptId, { status: 'completed', timestamp: 9000 });
    const before = readAttempt(eventQueries, attemptId);

    expect(
      finalizePreparationAttempt(eventQueries, attemptId, { status: 'completed', timestamp: 9999 })
    ).toEqual([]);
    expect(
      finalizePreparationAttempt(eventQueries, 'missing', { status: 'completed', timestamp: 9999 })
    ).toEqual([]);
    expect(readAttempt(eventQueries, attemptId)).toEqual(before);
  });
});

describe('finalizeOtherRunningAttemptsForMessage', () => {
  it('completes same-message extras and keeps the selected attempt running', () => {
    const eventQueries = createMemoryEventQueries();
    const seed = (attemptId: string, triggerMessageId: string) => {
      materializePreparationEvent(eventQueries, storedEvent(1000), {
        version: 2,
        attemptId,
        triggerMessageId,
        revision: 1,
        timestamp: 1000,
        step: 'workspace_setup',
        message: 'Preparing environment',
        action: 'attempt_started',
      });
    };
    seed('extra', 'message-1');
    seed('kept', 'message-1');
    seed('different', 'message-2');

    const events = finalizeOtherRunningAttemptsForMessage(eventQueries, 'message-1', 'kept', 9000);

    expect(readAttempt(eventQueries, 'extra').status).toBe('completed');
    expect(readAttempt(eventQueries, 'kept').status).toBe('running');
    expect(readAttempt(eventQueries, 'different').status).toBe('running');
    expect(events).toHaveLength(1);
  });
});

describe('readPreparationAttempt', () => {
  it('returns the materialized attempt snapshot or null', () => {
    const eventQueries = createMemoryEventQueries();
    expect(readPreparationAttempt(eventQueries, 'attempt-1')).toBeNull();
    const { attemptId } = seedRunningAttempt(eventQueries);
    expect(readPreparationAttempt(eventQueries, attemptId)?.status).toBe('running');
  });
});

describe('listPreparationAttempts', () => {
  it('returns each attempt with its steps but no step output, ordered as a replaying client orders them', () => {
    const eventQueries = createMemoryEventQueries();
    seedRunningAttempt(eventQueries, { attemptId: 'attempt-late', startedAt: 9000 });
    seedRunningAttempt(eventQueries, { attemptId: 'attempt-early', startedAt: 1000 });
    materializePreparationEvent(eventQueries, storedEvent(7000), {
      version: 2,
      attemptId: 'attempt-early',
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: 7000,
      step: 'kilo_server',
      message: 'Starting Kilo',
      action: 'step_output',
      stepId: 'phase:kilo_server',
      output: 'listening on 4096',
    });
    finalizePreparationAttempt(eventQueries, 'attempt-late', {
      status: 'completed',
      timestamp: 20_000,
    });

    const attempts = listPreparationAttempts(eventQueries);

    expect(attempts.map(attempt => [attempt.id, attempt.status])).toEqual([
      ['attempt-early', 'running'],
      ['attempt-late', 'completed'],
    ]);
    const {
      outputTail,
      outputTruncated: _outputTruncated,
      ...stepWithoutOutput
    } = readStep(eventQueries, 'attempt-early', 'phase:kilo_server');
    expect(outputTail).toBe('listening on 4096');
    expect(attempts[0]?.steps).toEqual([stepWithoutOutput]);
    expect(attempts[1]?.steps.map(step => step.status)).toEqual(['completed']);
  });
});

describe('reconcileStalePreparationAttempts', () => {
  it('completes a stale running attempt and its running steps on a prepared session', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);

    reconcileStalePreparationAttempts(eventQueries, {
      now: lastEventAt + 16 * MINUTE_MS,
      sessionPrepared: true,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.status).toBe('completed');
    expect(attempt.completedAt).toBe(lastEventAt);
    expect(attempt.safeError).toBeUndefined();
    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.status).toBe('completed');
    expect(step.completedAt).toBe(lastEventAt);
  });

  it('fails a stale running attempt when the session never became prepared', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);

    reconcileStalePreparationAttempts(eventQueries, {
      now: lastEventAt + 16 * MINUTE_MS,
      sessionPrepared: false,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.status).toBe('failed');
    expect(attempt.safeError).toBe('Preparation did not complete');
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').status).toBe('failed');
  });

  it('leaves a recently updated running attempt untouched', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);

    reconcileStalePreparationAttempts(eventQueries, {
      now: lastEventAt + 5 * MINUTE_MS,
      sessionPrepared: true,
    });

    expect(readAttempt(eventQueries, attemptId).status).toBe('running');
    expect(readStep(eventQueries, attemptId, 'phase:kilo_server').status).toBe('running');
  });

  it('leaves terminal attempts untouched', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);
    materializePreparationEvent(eventQueries, storedEvent(lastEventAt + 1000), {
      version: 2,
      attemptId,
      triggerMessageId: 'msg-1',
      revision: 3,
      timestamp: lastEventAt + 1000,
      step: 'ready',
      message: 'Preparation complete',
      action: 'attempt_completed',
    });
    const before = readAttempt(eventQueries, attemptId);

    reconcileStalePreparationAttempts(eventQueries, {
      now: lastEventAt + 60 * MINUTE_MS,
      sessionPrepared: true,
    });

    expect(readAttempt(eventQueries, attemptId)).toEqual(before);
  });

  it('bumps revisions above the stale snapshots so clients apply the repair', () => {
    const eventQueries = createMemoryEventQueries();
    const { attemptId, lastEventAt } = seedRunningAttempt(eventQueries);
    const staleRevision = readAttempt(eventQueries, attemptId).revision;

    reconcileStalePreparationAttempts(eventQueries, {
      now: lastEventAt + 16 * MINUTE_MS,
      sessionPrepared: true,
    });

    const attempt = readAttempt(eventQueries, attemptId);
    expect(attempt.revision).toBeGreaterThan(staleRevision);
    const step = readStep(eventQueries, attemptId, 'phase:kilo_server');
    expect(step.revision).toBeGreaterThan(staleRevision);
    expect(step.revision).toBeLessThanOrEqual(attempt.revision);
    const snapshots = getPreparationSnapshots(eventQueries);
    expect(snapshots).toHaveLength(2);
  });
});

describe('cloudStatusForPreparingEvent', () => {
  const v2 = {
    version: 2,
    attemptId: 'attempt-1',
    triggerMessageId: 'msg-1',
    revision: 5,
    timestamp: 1000,
  };

  it('never projects v2 events, including applied events with step and message data', () => {
    expect(
      cloudStatusForPreparingEvent(
        { ...v2, step: 'cloning', message: 'Cloning…', action: 'step_progress' },
        true
      )
    ).toBeNull();
    expect(
      cloudStatusForPreparingEvent(
        { ...v2, step: 'ready', message: 'Preparation complete', action: 'attempt_completed' },
        true
      )
    ).toBeNull();
    expect(
      cloudStatusForPreparingEvent(
        { ...v2, step: 'failed', message: 'nope', action: 'attempt_failed', safeError: 'boom' },
        true
      )
    ).toBeNull();
    expect(
      cloudStatusForPreparingEvent(
        { ...v2, step: 'cloning', message: 'Cloning…', action: 'step_progress' },
        false
      )
    ).toBeNull();
    expect(
      cloudStatusForPreparingEvent(
        { ...v2, step: 'ready', message: 'Preparation complete', action: 'attempt_completed' },
        false
      )
    ).toBeNull();
  });

  it('maps legacy v1 events by step', () => {
    expect(cloudStatusForPreparingEvent({ step: 'cloning', message: 'Cloning…' }, false)).toEqual({
      type: 'preparing',
      step: 'cloning',
      message: 'Cloning…',
    });
    expect(cloudStatusForPreparingEvent({ step: 'ready', message: 'Done' }, false)).toEqual({
      type: 'ready',
    });
    expect(cloudStatusForPreparingEvent({ step: 'failed', message: 'nope' }, false)).toEqual({
      type: 'error',
      message: 'nope',
    });
    expect(cloudStatusForPreparingEvent('not-an-object', false)).toBeNull();
  });
});
