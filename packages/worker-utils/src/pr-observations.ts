import * as z from 'zod';
import * as shared from '@kilocode/app-shared/cloud-agent';

export {
  PR_OBSERVATION_LIMIT,
  getPrObservationSummary,
  normalizePrCacheReview,
  normalizePrCacheTimestamp,
  normalizePrHeadSha,
  summarizePrCacheObservations,
  prObservationStoredSummarySchema,
  prCheckRunStatusSchema,
  prCommitStatusStateSchema,
  prMergeabilitySchema,
  prObservationIdSchema,
  prObservationShaSchema,
  prObservationTextSchema,
  prObservationSummarySchema,
  prObservationTimestampSchema,
  prObservationsSchema,
  prThreadStateSchema,
  prUnavailableReasonSchema,
  summarizePrObservations,
  withPrObservationSummary,
  type PrMergeability,
  type PrObservationSummary,
  type PrObservationStoredSummary,
  type PrObservations,
  type PrUnavailableReason,
} from '@kilocode/app-shared/cloud-agent';

const id = shared.prObservationIdSchema;
const text = shared.prObservationTextSchema;
const sha = shared.prObservationShaSchema;
const timestamp = shared.prObservationTimestampSchema;
const envelope = z.object({
  installation: z.object({ id }),
  repository: z.object({ id, full_name: text }),
});
const commentSchema = z.object({ id, in_reply_to_id: id.nullish() });
const checkPayloadSchema = envelope.extend({
  check_run: z.object({
    id,
    app: z.object({ id }),
    name: text,
    head_sha: sha,
    run_attempt: z.number().int().positive().optional(),
    status: shared.prCheckRunStatusSchema,
    conclusion: z.string().nullish(),
    started_at: timestamp.nullish(),
    completed_at: timestamp.nullish(),
  }),
});
const statusPayloadSchema = envelope.extend({
  id,
  sha,
  context: text,
  state: shared.prCommitStatusStateSchema,
  updated_at: timestamp,
});
const commentPayloadSchema = envelope.extend({
  action: z.enum(['created', 'edited', 'deleted']),
  pull_request: z.object({ number: z.number().int().positive() }),
  comment: commentSchema,
});
const threadPayloadSchema = envelope.extend({
  action: z.enum(['resolved', 'unresolved']),
  pull_request: z.object({ number: z.number().int().positive() }),
  thread: z.object({ node_id: text, comments: z.array(commentSchema) }),
});
const FAILED_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]);
type EventIdentity = { installationId: string; repositoryId: string; repository: string };
export type PrObservationEvent = EventIdentity &
  (
    | { kind: 'check'; sha: string; check: z.infer<typeof shared.prCheckSchema> }
    | {
        kind: 'thread';
        prNumber: number;
        rootId: string | null;
        threadId: string | null;
        state: z.infer<typeof shared.prThreadStateSchema>;
        fromComment: boolean;
      }
  );

export function createEmptyPrObservations(): shared.PrObservations {
  return {
    version: 1,
    headSha: null,
    checks: [],
    threads: [],
    threadsObserved: false,
    threadsUnknown: false,
    checksTruncated: false,
    threadsTruncated: false,
    checksObserved: false,
    checksComplete: false,
    threadsComplete: false,
    unavailable: [],
  };
}

function checkRunOutcome(status: string, conclusion: string | null): shared.PrCheckOutcome {
  if (status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'passed';
  if (conclusion === 'neutral' || conclusion === 'skipped') return 'skipped';
  if (conclusion !== null && FAILED_CONCLUSIONS.has(conclusion)) return 'failed';
  return 'unknown';
}

function commitStatusOutcome(state: z.infer<typeof shared.prCommitStatusStateSchema>) {
  if (state === 'success') return 'passed';
  if (state === 'pending') return 'pending';
  if (state === 'failure' || state === 'error') return 'failed';
  return 'unknown';
}

function eventIdentity(payload: z.infer<typeof envelope>): EventIdentity {
  return {
    installationId: payload.installation.id,
    repositoryId: payload.repository.id,
    repository: payload.repository.full_name,
  };
}

export function normalizePrObservationEvent(
  eventType: string,
  payload: unknown
): PrObservationEvent | null {
  if (eventType === 'check_run') {
    const parsed = checkPayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    const run = parsed.data.check_run;
    const outcome = checkRunOutcome(run.status, run.conclusion ?? null);
    return {
      ...eventIdentity(parsed.data),
      kind: 'check',
      sha: run.head_sha,
      check: {
        key: `check:${run.app.id}:${run.name}`,
        id: run.id,
        attempt: run.run_attempt ?? 1,
        at: run.completed_at ?? run.started_at ?? null,
        phase: run.status === 'completed' ? 2 : run.status === 'in_progress' ? 1 : 0,
        failed: outcome === 'failed',
        outcome,
      },
    };
  }
  if (eventType === 'status') {
    const parsed = statusPayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    const status = parsed.data;
    const outcome = commitStatusOutcome(status.state);
    return {
      ...eventIdentity(status),
      kind: 'check',
      sha: status.sha,
      check: {
        key: `status:${status.context}`,
        id: status.id,
        attempt: 1,
        at: status.updated_at,
        phase: status.state === 'pending' ? 0 : 2,
        failed: outcome === 'failed',
        outcome,
      },
    };
  }
  if (eventType === 'pull_request_review_comment') {
    const parsed = commentPayloadSchema.safeParse(payload);
    if (
      !parsed.success ||
      parsed.data.action === 'edited' ||
      parsed.data.comment.in_reply_to_id != null
    )
      return null;
    return {
      ...eventIdentity(parsed.data),
      kind: 'thread',
      prNumber: parsed.data.pull_request.number,
      rootId: parsed.data.comment.id,
      threadId: null,
      state: parsed.data.action === 'deleted' ? 'unknown' : 'unresolved',
      fromComment: true,
    };
  }
  if (eventType === 'pull_request_review_thread') {
    const parsed = threadPayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    const rootIds = new Set(
      parsed.data.thread.comments.map(comment => comment.in_reply_to_id ?? comment.id)
    );
    return {
      ...eventIdentity(parsed.data),
      kind: 'thread',
      prNumber: parsed.data.pull_request.number,
      rootId: rootIds.size === 1 ? [...rootIds][0] : null,
      threadId: parsed.data.thread.node_id,
      state: parsed.data.action,
      fromComment: false,
    };
  }
  return null;
}

type PrObservationCheck = z.infer<typeof shared.prCheckSchema>;
type PrObservationThreadEvent = EventIdentity & {
  kind: 'thread';
  prNumber: number;
  rootId: string | null;
  threadId: string | null;
  state: z.infer<typeof shared.prThreadStateSchema>;
  fromComment: boolean;
};

function resetChecksForHead(state: shared.PrObservations, sha: string) {
  if (state.headSha === sha) return;
  state.headSha = sha;
  state.checks = [];
  state.checksTruncated = false;
  state.checksObserved = false;
  state.checksComplete = false;
  if (state.mergeability?.headSha !== sha) state.mergeability = undefined;
}

function applyCheckTransition(
  state: shared.PrObservations,
  check: PrObservationCheck,
  index: number | undefined
): { index: number | undefined; stale: boolean } {
  const old = index === undefined ? undefined : state.checks[index];
  const next = { ...check };
  next.outcome ??= shared.resolvePrCheckOutcome(next);
  next.failed = next.outcome === 'failed';
  if (old && index !== undefined) {
    const nextId = BigInt(next.id);
    const oldId = BigInt(old.id);
    if (nextId < oldId || (nextId === oldId && next.attempt < old.attempt)) {
      return { index, stale: true };
    }
    if (nextId === oldId && next.attempt === old.attempt) {
      if (old.at && (!next.at || Date.parse(next.at) < Date.parse(old.at))) {
        return { index, stale: true };
      }
      if (next.at === old.at && next.phase < old.phase) return { index, stale: true };
      if (next.at === old.at && next.phase === old.phase) {
        next.failed ||= old.failed;
        if (old.failed || old.outcome === 'failed') {
          next.failed = true;
          next.outcome = 'failed';
        }
      }
    }
    state.checks[index] = next;
    return { index, stale: false };
  }
  if (state.checks.length < shared.PR_OBSERVATION_LIMIT) {
    const nextIndex = state.checks.length;
    state.checks.push(next);
    return { index: nextIndex, stale: false };
  }
  state.checksTruncated = true;
  return { index: undefined, stale: false };
}

type ThreadTransition =
  | { type: 'unknown' }
  | { type: 'unchanged' }
  | { type: 'updated'; index: number; previousThreadId: string | null }
  | { type: 'added'; index: number }
  | { type: 'truncated' };

function applyThreadTransition(
  state: shared.PrObservations,
  event: PrObservationThreadEvent,
  oldIndex: number | undefined
): ThreadTransition {
  const old = oldIndex === undefined ? undefined : state.threads[oldIndex];
  if (!event.rootId && !old) {
    state.threadsUnknown = true;
    return { type: 'unknown' };
  }
  if (old && oldIndex !== undefined) {
    if (event.fromComment) {
      if (event.state === 'unknown') {
        old.state = 'unknown';
        state.threadsTruncated = true;
      }
      return { type: 'unchanged' };
    }
    const previousThreadId = old.threadId;
    if (event.threadId) old.threadId = event.threadId;
    // GitHub supplies no resolution revision; this cache reflects the last received action.
    old.state = event.state;
    return { type: 'updated', index: oldIndex, previousThreadId };
  }
  if (event.rootId) {
    if (state.threads.length < shared.PR_OBSERVATION_LIMIT) {
      const index = state.threads.length;
      state.threads.push({ rootId: event.rootId, threadId: event.threadId, state: event.state });
      return { type: 'added', index };
    }
    state.threadsTruncated = true;
    return { type: 'truncated' };
  }
  return { type: 'unchanged' };
}

export function reducePrObservations(
  raw: unknown,
  currentHeadSha: string | null,
  events: readonly PrObservationEvent[]
): shared.PrObservations | null {
  const parsed = shared.prObservationsSchema.safeParse(raw);
  if (events.length === 0) return parsed.success ? parsed.data : null;
  let state: shared.PrObservations | null = parsed.success
    ? parsed.data
    : {
        ...createEmptyPrObservations(),
        threadsUnknown: raw != null,
        checksTruncated: raw != null,
        threadsTruncated: raw != null,
      };
  let stateIsValid = parsed.success;

  const checkIndexByKey = new Map<string, number>();
  const rootIndex = new Map<string, number>();
  const threadIndexById = new Map<string, number[]>();

  const indexState = () => {
    checkIndexByKey.clear();
    rootIndex.clear();
    threadIndexById.clear();
    if (!state) return;
    state.checks.forEach((check, index) => {
      if (!checkIndexByKey.has(check.key)) checkIndexByKey.set(check.key, index);
    });
    state.threads.forEach((thread, index) => {
      if (!rootIndex.has(thread.rootId)) rootIndex.set(thread.rootId, index);
      if (thread.threadId !== null) {
        const bucket = threadIndexById.get(thread.threadId);
        if (bucket) bucket.push(index);
        else threadIndexById.set(thread.threadId, [index]);
      }
    });
  };
  indexState();

  const resetIfNull = () => {
    if (state !== null) return;
    state = createEmptyPrObservations();
    stateIsValid = true;
    indexState();
  };

  const addThreadId = (threadId: string, index: number) => {
    const bucket = threadIndexById.get(threadId);
    if (bucket) bucket.push(index);
    else threadIndexById.set(threadId, [index]);
  };

  const removeThreadId = (threadId: string, index: number) => {
    const bucket = threadIndexById.get(threadId);
    if (!bucket) return;
    const position = bucket.indexOf(index);
    if (position !== -1) bucket.splice(position, 1);
    if (bucket.length === 0) threadIndexById.delete(threadId);
  };

  for (const event of events) {
    if (event.kind === 'check') {
      if (event.sha !== currentHeadSha?.toLowerCase()) {
        if (!stateIsValid) state = null;
        continue;
      }
      resetIfNull();
      const current = state as shared.PrObservations;
      if (current.headSha !== event.sha) checkIndexByKey.clear();
      resetChecksForHead(current, event.sha);
      const existingIndex = checkIndexByKey.get(event.check.key);
      const result = applyCheckTransition(current, event.check, existingIndex);
      if (!result.stale && existingIndex === undefined && result.index !== undefined) {
        checkIndexByKey.set(event.check.key, result.index);
      }
      stateIsValid = true;
      continue;
    }

    resetIfNull();
    const current = state as shared.PrObservations;
    current.threadsObserved = true;
    let oldIndex: number | undefined;
    if (event.rootId !== null) oldIndex = rootIndex.get(event.rootId);
    if (event.threadId !== null) {
      const bucket = threadIndexById.get(event.threadId);
      if (bucket) {
        for (const index of bucket) {
          if (
            current.threads[index]?.threadId === event.threadId &&
            (oldIndex === undefined || index < oldIndex)
          ) {
            oldIndex = index;
          }
        }
      }
    }
    const result = applyThreadTransition(current, event, oldIndex);
    if (result.type === 'updated') {
      if (event.threadId && result.previousThreadId !== event.threadId) {
        if (result.previousThreadId !== null) removeThreadId(result.previousThreadId, result.index);
        addThreadId(event.threadId, result.index);
      }
    } else if (result.type === 'added') {
      if (event.rootId !== null && !rootIndex.has(event.rootId)) {
        rootIndex.set(event.rootId, result.index);
      }
      if (event.threadId !== null) addThreadId(event.threadId, result.index);
    }
    stateIsValid = true;
  }
  return state === null ? null : shared.withPrObservationSummary(state);
}

export function reducePrObservation(
  raw: unknown,
  currentHeadSha: string | null,
  event: PrObservationEvent
): shared.PrObservations | null {
  const parsed = shared.prObservationsSchema.safeParse(raw);
  const state: shared.PrObservations = parsed.success
    ? parsed.data
    : {
        ...createEmptyPrObservations(),
        threadsUnknown: raw != null,
        checksTruncated: raw != null,
        threadsTruncated: raw != null,
      };
  const finish = () => shared.withPrObservationSummary(state);
  if (event.kind === 'check') {
    if (event.sha !== currentHeadSha?.toLowerCase()) return parsed.success ? finish() : null;
    resetChecksForHead(state, event.sha);
    const index = state.checks.findIndex(check => check.key === event.check.key);
    applyCheckTransition(state, event.check, index === -1 ? undefined : index);
    return finish();
  }
  state.threadsObserved = true;
  const found = state.threads.findIndex(
    thread =>
      thread.rootId === event.rootId ||
      (event.threadId !== null && thread.threadId === event.threadId)
  );
  applyThreadTransition(state, event, found === -1 ? undefined : found);
  return finish();
}
