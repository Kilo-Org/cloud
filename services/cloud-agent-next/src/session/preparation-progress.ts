import type {
  PreparationAttemptStatus,
  PreparingEventDataV2,
  PreparingStep,
} from '../shared/protocol.js';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type { StoredEvent } from '../websocket/types.js';
import {
  finalizePreparationAttempt,
  materializePreparationEvent,
  readPreparationAttempt,
  readPreparationSteps,
  type PreparationOutcome,
} from './preparation-history.js';

/**
 * Records the worker-side portion of a preparation attempt: the progress the
 * DO observes before the wrapper is up (sandbox provisioning, disk checks,
 * backup restores) and the guaranteed terminal transition once delivery
 * settles. The wrapper later joins the same attempt (its ready request
 * carries the same attemptId) and continues it with bootstrap steps.
 */
export type PreparationProgressRecorder = {
  readonly attemptId: string;
  /** Translate a legacy (step, message) progress callback into v2 events. */
  onProgress(step: string, message: string, snapshotCapturedAt?: number): boolean;
  /**
   * Records one completed informational step, even on a completed attempt. A
   * branch operation can prepare the runtime before the first user turn, so the
   * notice for that turn arrives after its attempt already completed.
   */
  recordNotice(step: PreparingStep, message: string): void;
  /**
   * Drive the attempt to a terminal state if it is still running. A no-op
   * when no preparation happened or the wrapper already finished the attempt.
   */
  finalize(outcome: PreparationOutcome): void;
};

export function createPreparationProgressRecorder(options: {
  attemptId: string;
  triggerMessageId: string;
  sessionId: string;
  eventQueries: SessionEventQueries;
  broadcast: (event: StoredEvent) => void;
  now?: () => number;
}): PreparationProgressRecorder {
  const { attemptId, triggerMessageId, sessionId, eventQueries, broadcast } = options;
  const now = options.now ?? Date.now;
  let activeStep:
    | { id: string; key: PreparingStep; detail?: string; snapshotCapturedAt?: number }
    | undefined;

  type StagedAttemptState = {
    revision: number;
    status: PreparationAttemptStatus | undefined;
  };

  function emit(
    state: StagedAttemptState,
    step: PreparingStep,
    message: string,
    action:
      | { action: 'attempt_started' }
      | { action: 'step_started'; stepId: string; kind: 'phase'; label: string }
      | { action: 'step_progress'; stepId: string; detail: string; snapshotCapturedAt?: number }
      | { action: 'step_completed'; stepId: string }
  ): void {
    // Revisions ride on the materialized snapshot so they stay monotonic no
    // matter who (DO or wrapper) produced the previous event for this attempt.
    const revision = state.revision + 1;
    const data: PreparingEventDataV2 = {
      version: 2,
      attemptId,
      triggerMessageId,
      revision,
      timestamp: now(),
      step,
      message,
      ...action,
    };
    const stored: StoredEvent = {
      id: 0,
      execution_id: '',
      session_id: sessionId,
      stream_event_type: 'preparing',
      payload: JSON.stringify(data),
      timestamp: data.timestamp,
    };
    if (!materializePreparationEvent(eventQueries, stored, data)) return;
    state.revision = revision;
    if (action.action === 'attempt_started') state.status = 'running';
    broadcast(stored);
  }

  function recordNotice(step: PreparingStep, message: string): void {
    const existing = readPreparationAttempt(eventQueries, attemptId);
    const state: StagedAttemptState = {
      revision: existing?.revision ?? 0,
      status: existing?.status,
    };
    if (existing === null)
      emit(state, 'workspace_setup', 'Preparing environment', { action: 'attempt_started' });
    const stepId = `phase:${step}`;
    emit(state, step, message, {
      action: 'step_started',
      stepId,
      kind: 'phase',
      label: step.replaceAll('_', ' '),
    });
    emit(state, step, message, { action: 'step_progress', stepId, detail: message });
    emit(state, step, message, { action: 'step_completed', stepId });
  }

  function onProgress(step: string, message: string, snapshotCapturedAt?: number): boolean {
    const existing = readPreparationAttempt(eventQueries, attemptId);
    if (existing?.status === 'completed' || existing?.status === 'failed') return false;
    const key = step as PreparingStep;
    if (
      activeStep?.key === key &&
      activeStep.detail === message &&
      (snapshotCapturedAt === undefined || activeStep.snapshotCapturedAt === snapshotCapturedAt)
    ) {
      return existing?.status === 'running';
    }
    const state: StagedAttemptState = {
      revision: existing?.revision ?? 0,
      status: existing?.status,
    };
    if (!existing) {
      emit(state, 'workspace_setup', 'Preparing environment', { action: 'attempt_started' });
    }
    const steps = readPreparationSteps(eventQueries, attemptId);
    if (activeStep === undefined && existing) {
      // A fresh recorder for an open attempt (the DO was evicted mid-step)
      // recovers its step from storage: continue the same step, or close the
      // one it was on so it does not spin forever.
      for (const running of steps) {
        if (running.kind !== 'phase' || running.status !== 'running') continue;
        if (running.key === key) {
          activeStep = {
            id: running.id,
            key,
            detail: running.latestDetail,
            snapshotCapturedAt: running.snapshotCapturedAt,
          };
        } else {
          emit(state, running.key, running.label, {
            action: 'step_completed',
            stepId: running.id,
          });
        }
      }
    }
    if (
      activeStep?.key !== key ||
      steps.find(step => step.id === activeStep?.id)?.status !== 'running'
    ) {
      if (activeStep) {
        emit(state, activeStep.key, message, { action: 'step_completed', stepId: activeStep.id });
      }
      const phaseId = `phase:${key}`;
      const stepId = steps.some(step => step.id === phaseId)
        ? `${phaseId}:${state.revision + 1}`
        : phaseId;
      emit(state, key, message, {
        action: 'step_started',
        stepId,
        kind: 'phase',
        label: key.replaceAll('_', ' '),
      });
      activeStep = { id: stepId, key };
    } else if (
      activeStep.detail === message &&
      (snapshotCapturedAt === undefined || activeStep.snapshotCapturedAt === snapshotCapturedAt)
    ) {
      // A repeated report (a `prepare` reply and its notification) adds nothing.
      return state.status === 'running';
    }
    emit(state, key, message, {
      action: 'step_progress',
      stepId: activeStep.id,
      detail: message,
      ...(snapshotCapturedAt === undefined ? {} : { snapshotCapturedAt }),
    });
    activeStep.detail = message;
    if (snapshotCapturedAt !== undefined) activeStep.snapshotCapturedAt = snapshotCapturedAt;
    return state.status === 'running';
  }

  function finalize(outcome: PreparationOutcome): void {
    activeStep = undefined;
    if (!readPreparationAttempt(eventQueries, attemptId)) return;
    for (const event of finalizePreparationAttempt(eventQueries, attemptId, {
      ...outcome,
      timestamp: now(),
    })) {
      broadcast(event);
    }
  }

  return { attemptId, onProgress, recordNotice, finalize };
}
