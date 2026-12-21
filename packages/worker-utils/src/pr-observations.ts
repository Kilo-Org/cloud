import * as z from 'zod';
import {
  PR_OBSERVATION_LIMIT,
  getPrObservationSummary,
  type prCheckSchema,
  prMergeabilitySchema,
  prObservationSummarySchema,
  prObservationsSchema,
  resolvePrCheckOutcome,
  type PrCheckOutcome,
  type PrMergeability,
  type PrObservationSummary,
  type PrObservations,
} from '@kilocode/app-shared/cloud-agent';

export {
  PR_OBSERVATION_LIMIT,
  getPrObservationSummary,
  prMergeabilitySchema,
  prObservationSummarySchema,
  prObservationsSchema,
  type PrMergeability,
  type PrObservationSummary,
  type PrObservations,
};

const id = z
  .union([z.number().int().nonnegative(), z.string().max(20).regex(/^\d+$/)])
  .transform(String);
const text = z.string().min(1).max(512);
const sha = z
  .string()
  .regex(/^[a-f\d]{40}$/i)
  .transform(value => value.toLowerCase());
const timestamp = z.iso.datetime({ offset: true });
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
    status: z.enum(['queued', 'in_progress', 'completed', 'waiting', 'pending', 'requested']),
    conclusion: z.string().nullish(),
    started_at: timestamp.nullish(),
    completed_at: timestamp.nullish(),
  }),
});
const statusPayloadSchema = envelope.extend({
  id,
  sha,
  context: text,
  state: z.enum(['pending', 'success', 'failure', 'error']),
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
    | { kind: 'check'; sha: string; check: z.infer<typeof prCheckSchema> }
    | {
        kind: 'thread';
        prNumber: number;
        rootId: string | null;
        threadId: string | null;
        state: 'unresolved' | 'resolved' | 'unknown';
        fromComment: boolean;
      }
  );

export function createEmptyPrObservations(): PrObservations {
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

function checkRunOutcome(status: string, conclusion: string | null): PrCheckOutcome {
  if (status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'passed';
  if (conclusion === 'neutral' || conclusion === 'skipped') return 'skipped';
  if (conclusion !== null && FAILED_CONCLUSIONS.has(conclusion)) return 'failed';
  return 'unknown';
}

function commitStatusOutcome(state: 'pending' | 'success' | 'failure' | 'error') {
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

export function reducePrObservations(
  raw: unknown,
  currentHeadSha: string | null,
  events: readonly PrObservationEvent[]
): PrObservations | null {
  const parsed = prObservationsSchema.safeParse(raw);
  if (events.length === 0) return parsed.success ? parsed.data : null;
  let state: PrObservations | null = parsed.success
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
      const current = state as PrObservations;
      if (current.headSha !== event.sha) {
        current.headSha = event.sha;
        current.checks = [];
        current.checksTruncated = false;
        current.checksObserved = false;
        current.checksComplete = false;
        if (current.mergeability?.headSha !== event.sha) current.mergeability = undefined;
        checkIndexByKey.clear();
      }
      const index = checkIndexByKey.get(event.check.key);
      const old = index === undefined ? undefined : current.checks[index];
      const next = { ...event.check };
      next.outcome ??= resolvePrCheckOutcome(next);
      next.failed = next.outcome === 'failed';
      if (old && index !== undefined) {
        const nextId = BigInt(next.id);
        const oldId = BigInt(old.id);
        if (nextId < oldId || (nextId === oldId && next.attempt < old.attempt)) {
          stateIsValid = true;
          continue;
        }
        if (nextId === oldId && next.attempt === old.attempt) {
          if (old.at && (!next.at || Date.parse(next.at) < Date.parse(old.at))) {
            stateIsValid = true;
            continue;
          }
          if (next.at === old.at && next.phase < old.phase) {
            stateIsValid = true;
            continue;
          }
          if (next.at === old.at && next.phase === old.phase) {
            next.failed ||= old.failed;
            if (old.failed || old.outcome === 'failed') {
              next.failed = true;
              next.outcome = 'failed';
            }
          }
        }
        current.checks[index] = next;
      } else if (current.checks.length < PR_OBSERVATION_LIMIT) {
        checkIndexByKey.set(event.check.key, current.checks.length);
        current.checks.push(next);
      } else current.checksTruncated = true;
      stateIsValid = true;
      continue;
    }

    resetIfNull();
    const current = state as PrObservations;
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
    const old = oldIndex === undefined ? undefined : current.threads[oldIndex];
    if (!event.rootId && !old) {
      current.threadsUnknown = true;
      stateIsValid = true;
      continue;
    }
    if (old && oldIndex !== undefined) {
      if (event.fromComment) {
        if (event.state === 'unknown') {
          old.state = 'unknown';
          current.threadsTruncated = true;
        }
        stateIsValid = true;
        continue;
      }
      if (event.threadId && old.threadId !== event.threadId) {
        if (old.threadId !== null) removeThreadId(old.threadId, oldIndex);
        old.threadId = event.threadId;
        addThreadId(event.threadId, oldIndex);
      }
      // GitHub supplies no resolution revision; this cache reflects the last received action.
      old.state = event.state;
    } else if (event.rootId) {
      if (current.threads.length < PR_OBSERVATION_LIMIT) {
        const newIndex = current.threads.length;
        current.threads.push({
          rootId: event.rootId,
          threadId: event.threadId,
          state: event.state,
        });
        if (!rootIndex.has(event.rootId)) rootIndex.set(event.rootId, newIndex);
        if (event.threadId !== null) addThreadId(event.threadId, newIndex);
      } else current.threadsTruncated = true;
    }
    stateIsValid = true;
  }
  return state;
}

export function reducePrObservation(
  raw: unknown,
  currentHeadSha: string | null,
  event: PrObservationEvent
): PrObservations | null {
  const parsed = prObservationsSchema.safeParse(raw);
  const state: PrObservations = parsed.success
    ? parsed.data
    : {
        ...createEmptyPrObservations(),
        threadsUnknown: raw != null,
        checksTruncated: raw != null,
        threadsTruncated: raw != null,
      };
  if (event.kind === 'check') {
    if (event.sha !== currentHeadSha?.toLowerCase()) return parsed.success ? state : null;
    if (state.headSha !== event.sha) {
      state.headSha = event.sha;
      state.checks = [];
      state.checksTruncated = false;
      state.checksObserved = false;
      state.checksComplete = false;
      if (state.mergeability?.headSha !== event.sha) state.mergeability = undefined;
    }
    const index = state.checks.findIndex(check => check.key === event.check.key);
    const old = state.checks[index];
    const next = { ...event.check };
    next.outcome ??= resolvePrCheckOutcome(next);
    next.failed = next.outcome === 'failed';
    if (old) {
      const nextId = BigInt(next.id);
      const oldId = BigInt(old.id);
      if (nextId < oldId || (nextId === oldId && next.attempt < old.attempt)) return state;
      if (nextId === oldId && next.attempt === old.attempt) {
        if (old.at && (!next.at || Date.parse(next.at) < Date.parse(old.at))) return state;
        if (next.at === old.at && next.phase < old.phase) return state;
        if (next.at === old.at && next.phase === old.phase) {
          next.failed ||= old.failed;
          if (old.failed || old.outcome === 'failed') {
            next.failed = true;
            next.outcome = 'failed';
          }
        }
      }
      state.checks[index] = next;
    } else if (state.checks.length < PR_OBSERVATION_LIMIT) state.checks.push(next);
    else state.checksTruncated = true;
    return state;
  }
  state.threadsObserved = true;
  const old = state.threads.find(
    thread =>
      thread.rootId === event.rootId ||
      (event.threadId !== null && thread.threadId === event.threadId)
  );
  if (!event.rootId && !old) {
    state.threadsUnknown = true;
    return state;
  }
  if (old) {
    if (event.fromComment) {
      if (event.state === 'unknown') {
        old.state = 'unknown';
        state.threadsTruncated = true;
      }
      return state;
    }
    if (event.threadId) old.threadId = event.threadId;
    // GitHub supplies no resolution revision; this cache reflects the last received action.
    old.state = event.state;
  } else if (event.rootId) {
    if (state.threads.length < PR_OBSERVATION_LIMIT)
      state.threads.push({ rootId: event.rootId, threadId: event.threadId, state: event.state });
    else state.threadsTruncated = true;
  }
  return state;
}
