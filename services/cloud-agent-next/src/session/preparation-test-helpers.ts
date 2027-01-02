import { materializePreparationEvent } from './preparation-history.js';
import type { PreparationAttempt, PreparationStepSnapshot } from '../shared/protocol.js';
import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import type { StoredEvent } from '../websocket/types.js';

/** Entity-keyed in-memory stand-in for the preparation slice of SessionEventQueries. */
function stripInlineStepOutput(payload: string): string {
  try {
    const data = JSON.parse(payload) as {
      action?: unknown;
      stepSnapshot?: Record<string, unknown>;
    };
    if (
      data.action === 'step_snapshot' &&
      typeof data.stepSnapshot === 'object' &&
      data.stepSnapshot !== null
    ) {
      delete data.stepSnapshot.outputTail;
      delete data.stepSnapshot.outputTruncated;
      return JSON.stringify(data);
    }
  } catch {
    // Keep malformed payloads verbatim; stored snapshot payloads are valid JSON.
  }
  return payload;
}

export function createMemoryEventQueries(): SessionEventQueries {
  const rows = new Map<string, StoredEvent>();
  let nextId = 1;
  let nextCursor = 1;
  const upsertRow = (params: {
    executionId: string;
    sessionId: string;
    streamEventType: string;
    payload: string;
    timestamp: number;
    entityId: string;
  }): { id: number; cursor: number } => {
    const existing = rows.get(params.entityId);
    const id = existing?.id ?? nextId++;
    const cursor = nextCursor++;
    rows.set(params.entityId, {
      id,
      execution_id: params.executionId,
      session_id: params.sessionId,
      stream_event_type: params.streamEventType,
      payload: params.payload,
      timestamp: params.timestamp,
      mutation_cursor: cursor,
    });
    return { id, cursor };
  };
  return {
    upsert: (params: Parameters<SessionEventQueries['upsert']>[0]) => upsertRow(params).id,
    upsertMany: (paramsList: Parameters<SessionEventQueries['upsertMany']>[0]) =>
      paramsList.map(params => upsertRow(params).id),
    upsertManyWithCursor: (batch: Parameters<SessionEventQueries['upsertManyWithCursor']>[0]) =>
      batch.map(params => upsertRow(params)),
    findByEntityId: (entityId: string) => rows.get(entityId) ?? null,
    findByEntityPrefix: (prefix: string) =>
      [...rows.entries()]
        .filter(([entityId]) => entityId.startsWith(prefix))
        .map(([, row]) => row)
        .sort((a, b) => a.timestamp - b.timestamp || a.id - b.id),
    findPreparationSnapshotSummaries: (limit: number) =>
      [...rows.entries()]
        .filter(
          ([entityId, row]) =>
            entityId.startsWith('preparation/attempt/') && row.stream_event_type === 'preparing'
        )
        .sort(([, a], [, b]) => (b.mutation_cursor ?? 0) - (a.mutation_cursor ?? 0) || b.id - a.id)
        .slice(0, Math.max(0, limit))
        .map(([, row]) => ({ payload: stripInlineStepOutput(row.payload) })),
  } as unknown as SessionEventQueries;
}

export function storedEvent(
  timestamp: number
): Pick<StoredEvent, 'execution_id' | 'session_id' | 'timestamp'> {
  return { execution_id: 'exec-1', session_id: 'sess-1', timestamp };
}

/** Materialize a running attempt with one running kilo_server step. */
export function seedRunningAttempt(
  eventQueries: SessionEventQueries,
  options: { attemptId?: string; startedAt?: number } = {}
): { attemptId: string; lastEventAt: number } {
  const attemptId = options.attemptId ?? 'attempt-1';
  const startedAt = options.startedAt ?? 1000;
  materializePreparationEvent(eventQueries, storedEvent(startedAt), {
    version: 2,
    attemptId,
    triggerMessageId: 'msg-1',
    revision: 1,
    timestamp: startedAt,
    step: 'workspace_setup',
    message: 'Preparing environment',
    action: 'attempt_started',
  });
  const lastEventAt = startedAt + 5000;
  materializePreparationEvent(eventQueries, storedEvent(lastEventAt), {
    version: 2,
    attemptId,
    triggerMessageId: 'msg-1',
    revision: 2,
    timestamp: lastEventAt,
    step: 'kilo_server',
    message: 'Starting Kilo',
    action: 'step_started',
    stepId: 'phase:kilo_server',
    kind: 'phase',
    label: 'kilo server',
  });
  return { attemptId, lastEventAt };
}

export function readAttempt(
  eventQueries: SessionEventQueries,
  attemptId: string
): Omit<PreparationAttempt, 'steps'> {
  const row = eventQueries.findByEntityId(`preparation/attempt/${attemptId}`);
  if (!row) throw new Error('Expected attempt snapshot row');
  return (JSON.parse(row.payload) as { attempt: Omit<PreparationAttempt, 'steps'> }).attempt;
}

export function readStep(
  eventQueries: SessionEventQueries,
  attemptId: string,
  stepId: string
): PreparationStepSnapshot {
  const row = eventQueries.findByEntityId(`preparation/attempt/${attemptId}/step/${stepId}`);
  if (!row) throw new Error('Expected step snapshot row');
  const step = (JSON.parse(row.payload) as { stepSnapshot: PreparationStepSnapshot }).stepSnapshot;
  const outputRow = eventQueries.findByEntityId(`preparation/output/${attemptId}/step/${stepId}`);
  if (!outputRow) return step;
  const output = JSON.parse(outputRow.payload) as {
    action?: string;
    outputSnapshot?: {
      outputTail?: string;
      outputTruncated?: boolean;
      revision?: number;
    };
  };
  if (output.action !== 'step_output_snapshot' || output.outputSnapshot === undefined) return step;
  return {
    ...step,
    outputTail: output.outputSnapshot.outputTail,
    outputTruncated: output.outputSnapshot.outputTruncated,
    revision: Math.max(step.revision, output.outputSnapshot.revision ?? 0),
  };
}
