import { and, eq } from 'drizzle-orm';
import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';

import {
  isDurableObjectRetryDeadline,
  isTransientDurableObjectFailure,
  isTransientR2Failure,
} from '@kilocode/worker-utils';
import { getSessionIngestDO, type IngestResult } from '../dos/SessionIngestDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import type { AttentionSignal } from '../dos/session-ingest-attention';
import type { Env } from '../env';
import {
  dispatchRemoteSessionAttentionSignal,
  type ExcerptAttentionSignal,
  isEligibleForRemoteSessionAttention,
} from '../remote-session-notifications';
import { dbFailureFields } from '../util/db-failure';
import {
  INGEST_CHUNK_MAX_BYTES,
  INGEST_CHUNK_MAX_ITEMS,
  MAX_INGEST_ITEM_BYTES,
  STAGING_MAX_BYTES,
} from '../util/ingest-limits';
import { readBoundedStream } from './bounded-stream-reader';
import { parseDirectIngestConfig } from './direct-ingest-rollout';
import { applyMetadataChanges } from './metadata';
import { closedTurnsFromItems, recordClosedTurns } from './closed-turns';
import { stripScopedUploadMutations } from './scoped-upload';
import {
  StageAndEnqueueError,
  stageAndEnqueue,
  StagingOverflowError,
  type StageAndEnqueueFailureStage,
} from './stage-and-enqueue';
import { validateAndParseIngestPayload } from './validate';
import { provePersonalDiffUpload } from '../services/session-access';
import { toQueueTraceCarrier, traceLogFields, type TraceContext } from '../trace';

type DirectIngestContext = { waitUntil(promise: Promise<unknown>): void };

export type DirectIngestRequest = {
  env: Env;
  body: ReadableStream<Uint8Array>;
  contentLength: string | undefined;
  kiloUserId: string;
  sessionId: string;
  expectedOrganizationId?: string | null;
  ingestVersion: number;
  ingestedAt: number;
  ingestRequestId: string;
  executionContext?: DirectIngestContext;
  traceContext?: TraceContext;
};

export type DirectIngestResponse = { headers?: Record<string, string> } & (
  | { status: 200; body: { success: true } }
  | { status: 400; body: { success: false; error: 'malformed_json' } }
  | { status: 404; body: { success: false; error: 'session_not_found' } }
  | { status: 413; body: { success: false; error: 'payload_too_large' } }
  | { status: 503; body: { success: false; error: 'Service temporarily unavailable' } }
);

type LegacyReason =
  | 'gate_config'
  | 'no_content_length'
  | 'invalid_content_length'
  | 'empty_body'
  | 'oversized_body'
  | 'oversized_item'
  | 'multi_chunk';

type DirectNoopReason = 'missing_data' | 'wrong_type_data' | 'empty_data' | 'no_valid_items';

type DirectIngestMetrics = {
  declaredBytes: number | null;
  actualBytes: number | null;
  items: number | null;
};

type LegacyOptions = {
  reason: LegacyReason;
  metrics: DirectIngestMetrics;
  startedAt: number;
  stagingMaxBytes?: number;
};

type DirectIngestResult =
  | IngestResult
  | { accepted?: undefined; changes: IngestResult['changes']; attentionSignals?: undefined };

type CommonEvent = {
  ingestRequestId: string;
  sessionId: string;
  ingestVersion: number;
  declaredBytes: number | null;
  actualBytes: number | null;
  durationMs: number;
  items: number | null;
  traceId?: string;
};

const contentLengthPattern = /^(0|[1-9]\d*)$/;

export async function handleDirectIngestRequest(
  request: DirectIngestRequest
): Promise<DirectIngestResponse> {
  const startedAt = performance.now();
  const r2Key = `ingest/${request.kiloUserId}/${request.sessionId}/${request.ingestRequestId}`;
  const configResult = parseDirectIngestConfig(request.env);
  // Bodies entering staging are measured against a staging ceiling. When the
  // rollout config is unreadable, the same ceiling applies. Declared lengths
  // above the direct cap still stage, measured against this ceiling, and the
  // queue consumer splits them into chunks and skips any single oversized item.
  // The whole-body ceiling is independent of the per-item cap; bodies are
  // counted during bounded multipart storage, keeping memory flat as the request
  // is staged.
  const stagingCeiling = STAGING_MAX_BYTES;
  const stagingBudget = configResult.ok ? configResult.config.maxBytes : stagingCeiling;

  const tooLarge = (declaredBytes: number | null): DirectIngestResponse => {
    logEvent('warn', {
      event: 'direct_ingest_reject',
      ...eventBase(request, startedAt, {
        declaredBytes,
        actualBytes: null,
        items: null,
      }),
      reason: 'staging_budget_exceeded',
    });
    return { status: 413, body: { success: false, error: 'payload_too_large' } };
  };

  const emptyBody = (reason: LegacyReason): DirectIngestResponse => {
    logEvent('info', {
      event: 'direct_ingest_noop',
      ...eventBase(request, startedAt, { declaredBytes: 0, actualBytes: 0, items: 0 }),
      reason,
    });
    return { status: 200, body: { success: true } };
  };

  const malformedBody = (
    metrics: DirectIngestMetrics,
    reason?: LegacyReason
  ): DirectIngestResponse => {
    logEvent('warn', {
      event: 'direct_ingest_parse_reject',
      ...eventBase(request, startedAt, metrics),
      ...(reason === undefined ? {} : { reason }),
    });
    return { status: 400, body: { success: false, error: 'malformed_json' } };
  };

  const legacyWithBoundedBody = async (
    reason: LegacyReason,
    metrics: DirectIngestMetrics
  ): Promise<DirectIngestResponse> => {
    const declared = parseContentLength(request.contentLength);
    if (typeof declared === 'number' && declared > stagingCeiling) {
      return tooLarge(declared);
    }
    if (declared === 'empty') {
      return emptyBody('empty_body');
    }
    if (typeof declared === 'number' && declared <= INGEST_CHUNK_MAX_BYTES) {
      const buffered = await readBoundedStream(request.body, declared);
      if (!buffered.ok) return tooLarge(declared);
      const validation = validateAndParseIngestPayload(buffered.bytes);
      if (!validation.ok) {
        return malformedBody(
          { declaredBytes: declared, actualBytes: buffered.bytes.byteLength, items: null },
          reason
        );
      }
      return legacy(request, r2Key, buffered.bytes, {
        reason,
        metrics,
        startedAt,
        stagingMaxBytes: stagingCeiling,
      });
    }
    try {
      return await legacy(request, r2Key, request.body, {
        reason,
        metrics,
        startedAt,
        stagingMaxBytes: stagingCeiling,
      });
    } catch (error) {
      if (error instanceof StagingOverflowError) {
        return tooLarge(typeof declared === 'number' ? declared : null);
      }
      throw error;
    }
  };

  if (!configResult.ok) {
    console.error({ event: 'direct_ingest_config_error', reason: configResult.reason });
    return legacyWithBoundedBody('gate_config', unknownMetrics());
  }

  const contentLength = parseContentLength(request.contentLength);
  if (contentLength === 'missing') {
    return legacyWithBoundedBody('no_content_length', unknownMetrics());
  }
  if (contentLength === 'invalid') {
    return legacyWithBoundedBody('invalid_content_length', unknownMetrics());
  }
  if (contentLength === 'empty') {
    return emptyBody('empty_body');
  }
  if (contentLength > stagingCeiling) {
    logEvent('warn', {
      event: 'direct_ingest_reject',
      ...eventBase(request, startedAt, {
        declaredBytes: contentLength,
        actualBytes: null,
        items: null,
      }),
      reason: 'staging_budget_exceeded',
    });
    return { status: 413, body: { success: false, error: 'payload_too_large' } };
  }
  if (contentLength > stagingBudget) {
    return legacyWithBoundedBody('oversized_body', {
      declaredBytes: contentLength,
      actualBytes: null,
      items: null,
    });
  }

  let buffered: Awaited<ReturnType<typeof readBoundedStream>>;
  try {
    buffered = await readBoundedStream(request.body, contentLength);
  } catch (error) {
    logEvent('warn', {
      event: 'direct_ingest_error',
      ...eventBase(request, startedAt, {
        declaredBytes: contentLength,
        actualBytes: null,
        items: null,
      }),
      stage: 'body_read',
      error: errorMessage(error),
    });
    throw error;
  }
  if (!buffered.ok) {
    logEvent('warn', {
      event: 'direct_ingest_reject',
      ...eventBase(request, startedAt, {
        declaredBytes: contentLength,
        actualBytes: null,
        items: null,
      }),
      reason: 'declared_bytes_exceeded',
    });
    return { status: 413, body: { success: false, error: 'payload_too_large' } };
  }

  const actualBytes = buffered.bytes.byteLength;
  const validation = validateAndParseIngestPayload(buffered.bytes);
  if (!validation.ok) {
    return malformedBody({ declaredBytes: contentLength, actualBytes, items: null });
  }

  if (validation.skippedItemCount > 0) {
    console.warn({
      event: 'direct_ingest_items_skipped',
      ingestRequestId: request.ingestRequestId,
      sessionId: request.sessionId,
      skippedItems: validation.skippedItemCount,
      skippedTypes: validation.skippedItemTypes,
      skippedReasons: validation.skippedItemReasons,
      ...traceLogFields(request.traceContext),
    });
  }

  if (validation.dataArray !== 'present' || validation.validItemCount === 0) {
    logEvent('info', {
      event: 'direct_ingest_noop',
      ...eventBase(request, startedAt, { declaredBytes: contentLength, actualBytes, items: 0 }),
      reason: directNoopReason(validation),
    });
    return { status: 200, body: { success: true } };
  }

  if (validation.maxValidItemBytes > MAX_INGEST_ITEM_BYTES) {
    return legacy(request, r2Key, buffered.bytes, {
      reason: 'oversized_item',
      metrics: { declaredBytes: contentLength, actualBytes, items: validation.validItemCount },
      startedAt,
    });
  }
  if (
    validation.validItemCount > INGEST_CHUNK_MAX_ITEMS ||
    // The byte check is defensive while the HTTP body cap equals the RPC byte budget,
    // but keeps direct eligibility tied to the shared chunk policy if either limit moves.
    validation.totalValidItemBytes > INGEST_CHUNK_MAX_BYTES
  ) {
    return legacy(request, r2Key, buffered.bytes, {
      reason: 'multi_chunk',
      metrics: { declaredBytes: contentLength, actualBytes, items: validation.validItemCount },
      startedAt,
    });
  }

  if (request.expectedOrganizationId !== undefined) {
    for (const item of validation.items) {
      stripScopedUploadMutations(item);
    }
  }

  let ingestResult: DirectIngestResult;
  try {
    const { env, kiloUserId, sessionId, ingestVersion, ingestedAt } = request;
    const personalUpload =
      validation.uniqueDataArray && validation.skippedItemCount === 0
        ? request.expectedOrganizationId === undefined
          ? await provePersonalDiffUpload(env, kiloUserId, sessionId, validation.items)
          : request.expectedOrganizationId === null &&
              validation.items.some(item => item.type === 'session_diff')
            ? true
            : undefined
        : undefined;
    const stub = getSessionIngestDO(env, { kiloUserId, sessionId });
    // Ingest writes, so no native retry can redeliver it: one attempt.
    ingestResult =
      request.expectedOrganizationId === undefined
        ? personalUpload
          ? await stub.ingest(
              validation.items,
              kiloUserId,
              sessionId,
              ingestVersion,
              ingestedAt,
              undefined,
              personalUpload
            )
          : await stub.ingest(validation.items, kiloUserId, sessionId, ingestVersion, ingestedAt)
        : await stub.ingestScoped(
            validation.items,
            kiloUserId,
            sessionId,
            ingestVersion,
            ingestedAt,
            request.expectedOrganizationId,
            undefined,
            personalUpload
          );
  } catch (error) {
    return fallbackAfterDirectFailure(
      request,
      r2Key,
      buffered.bytes,
      { declaredBytes: contentLength, actualBytes, items: validation.validItemCount },
      startedAt,
      error
    );
  }

  // `accepted === false` is intentionally exact for gradual deploy compatibility:
  // older DO code returns `{ changes }` without an accepted flag and must remain success.
  if (ingestResult.accepted === false) {
    logEvent('info', {
      event: 'direct_ingest_tombstone',
      ...eventBase(request, startedAt, {
        declaredBytes: contentLength,
        actualBytes,
        items: validation.validItemCount,
      }),
    });
    return { status: 404, body: { success: false, error: 'session_not_found' } };
  }

  // A close is the only record of its turn, and a later close replaces the DO's close row, so
  // the closed-turn write cannot be best-effort. It runs before the response, after the
  // metadata it reads the organization from. The metadata projection stays best-effort, as on
  // every direct ingest: the DO emits extracted metadata on every delivery and Postgres diffs
  // it against the locked row, so a fallback replay can still converge a failed projection.
  // Attention signals are not re-emitted for a committed local status transition, so they
  // dispatch now. If the turn insert fails, the post-commit tasks still run and the batch then
  // goes to the queue, whose consumer retries the write; the key records each turn once.
  const closedTurns = closedTurnsFromItems(validation.items, request.ingestedAt);
  let closedTurnFailure: { error: unknown } | undefined;
  if (closedTurns.length > 0) {
    await runMetadataProjection(request, ingestResult.changes);
    closedTurnFailure = await recordClosedTurns(
      request.env.HYPERDRIVE.connectionString,
      request.kiloUserId,
      request.sessionId,
      closedTurns,
      request.expectedOrganizationId
    ).then(
      () => undefined,
      (error: unknown) => ({ error })
    );
  }

  // §4.10: the agent_notification branch of runDirectPostCommitTasks intentionally
  // re-throws RPC/transport errors so the dispatch marker stays `pending`. Wrap the
  // whole post-commit promise so `waitUntil` (or an awaited caller) only sees a logged
  // failure — ingest itself never fails because of a dispatch error.
  const postCommitPromise = runDirectPostCommitTasks(
    request,
    closedTurns.length > 0 ? [] : ingestResult.changes,
    ingestResult.attentionSignals ?? []
  ).catch(error => {
    console.error({
      event: 'direct_ingest_post_commit_error',
      ingestRequestId: request.ingestRequestId,
      sessionId: request.sessionId,
      error: errorMessage(error),
      ...traceLogFields(request.traceContext),
    });
  });
  // Before a fallback the tasks finish first: the queue replay re-emits a signal whose marker
  // is still pending, so a concurrent dispatch could send it twice.
  if (request.executionContext && !closedTurnFailure) {
    request.executionContext.waitUntil(postCommitPromise);
  } else {
    await postCommitPromise;
  }
  if (closedTurnFailure) {
    return fallbackAfterDirectFailure(
      request,
      r2Key,
      buffered.bytes,
      { declaredBytes: contentLength, actualBytes, items: validation.validItemCount },
      startedAt,
      closedTurnFailure.error,
      'closed_turn_write'
    );
  }
  logEvent('info', {
    event: 'direct_ingest_ok',
    ...eventBase(request, startedAt, {
      declaredBytes: contentLength,
      actualBytes,
      items: validation.validItemCount,
    }),
    metadataChanges: ingestResult.changes.length,
  });
  return { status: 200, body: { success: true } };
}

async function legacy(
  request: DirectIngestRequest,
  r2Key: string,
  body: ReadableStream<Uint8Array> | Uint8Array,
  options: LegacyOptions
): Promise<DirectIngestResponse> {
  try {
    if (
      !(await stageAndEnqueue(
        request.env,
        legacyQueueParams(request, r2Key),
        body,
        declaredBodyBytes(request),
        options.stagingMaxBytes
      ))
    ) {
      return { status: 404, body: { success: false, error: 'session_not_found' } };
    }
  } catch (error) {
    if (error instanceof StagingOverflowError) {
      logEvent('warn', {
        event: 'direct_ingest_reject',
        ...eventBase(request, options.startedAt, options.metrics),
        reason: 'staging_budget_exceeded',
      });
      return { status: 413, body: { success: false, error: 'payload_too_large' } };
    }
    const failureStage = error instanceof StageAndEnqueueError ? error.stage : 'staging_upload';
    const outcome = transientFailureOutcome(error);
    if (outcome !== null) {
      console.warn({
        event: 'direct_ingest_unavailable',
        stage: failureStage,
        outcome,
        ...traceLogFields(request.traceContext),
      });
      return {
        status: 503,
        body: { success: false, error: 'Service temporarily unavailable' },
        headers: { 'cache-control': 'no-store', 'retry-after': '5' },
      };
    }
    logEvent('warn', {
      event: 'direct_ingest_legacy',
      ...eventBase(request, options.startedAt, options.metrics),
      reason: options.reason,
      failureStage,
      error: errorMessage(error),
    });
    throw error;
  }
  logEvent('info', {
    event: 'direct_ingest_legacy',
    ...eventBase(request, options.startedAt, options.metrics),
    reason: options.reason,
  });
  return { status: 200, body: { success: true } };
}

async function fallbackAfterDirectFailure(
  request: DirectIngestRequest,
  r2Key: string,
  bytes: Uint8Array,
  metrics: DirectIngestMetrics,
  startedAt: number,
  directError: unknown,
  directStage: DirectFailureStage = 'do_rpc'
): Promise<DirectIngestResponse> {
  try {
    if (!(await stageAndEnqueue(request.env, directFallbackQueueParams(request, r2Key), bytes))) {
      return { status: 404, body: { success: false, error: 'session_not_found' } };
    }
  } catch (error) {
    const failureStage = error instanceof StageAndEnqueueError ? error.stage : 'staging_upload';
    const outcome = transientFailureOutcome(error);
    if (outcome !== null) {
      console.warn({
        event: 'direct_ingest_unavailable',
        stage: failureStage,
        outcome,
        ...traceLogFields(request.traceContext),
      });
      return {
        status: 503,
        body: { success: false, error: 'Service temporarily unavailable' },
        headers: { 'cache-control': 'no-store', 'retry-after': '5' },
      };
    }
    logFallback(request, metrics, startedAt, error, undefined, directError);
    throw error;
  }
  logFallback(request, metrics, startedAt, directError, directStage);
  return { status: 200, body: { success: true } };
}

async function runMetadataProjection(
  request: DirectIngestRequest,
  changes: Array<{ name: string; value: string | null }>
): Promise<void> {
  if (changes.length === 0) return;
  const args = [
    request.env,
    request.kiloUserId,
    request.sessionId,
    new Map<string, string | null>(changes.map(change => [change.name, change.value])),
    request.executionContext,
  ] as const;
  const projection =
    request.expectedOrganizationId === undefined
      ? applyMetadataChanges(...args)
      : applyMetadataChanges(...args, undefined, undefined, request.expectedOrganizationId);
  await projection.catch(error => {
    console.error({
      event: 'direct_ingest_metadata_error',
      ingestRequestId: request.ingestRequestId,
      sessionId: request.sessionId,
      ...dbFailureFields('metadata_projection_write', error),
      ...traceLogFields(request.traceContext),
    });
  });
}

async function runDirectPostCommitTasks(
  request: DirectIngestRequest,
  changes: Array<{ name: string; value: string | null }>,
  attentionSignals: AttentionSignal[]
): Promise<void> {
  await runMetadataProjection(request, changes);
  if (attentionSignals.length === 0) return;

  // §4.10: reacquire the DO stub at the post-commit dispatch boundary — the ingest-time
  // stub is no longer in scope. Every agent_notification identity whose dispatch
  // decision is local (ineligibility, missing session, or RPC returned any result) is
  // marked here so it does not re-emit on a future replay.
  const sessionDO = getSessionIngestDO(request.env, {
    kiloUserId: request.kiloUserId,
    sessionId: request.sessionId,
  });
  const markAgentNotificationDispatched = async (notificationId: string) => {
    try {
      await sessionDO.markAgentNotificationDispatched(notificationId);
    } catch (error) {
      console.error({
        event: 'direct_ingest_agent_notification_mark_error',
        ingestRequestId: request.ingestRequestId,
        sessionId: request.sessionId,
        notificationId,
        error: errorMessage(error),
        ...traceLogFields(request.traceContext),
      });
    }
  };

  // Separate the agent_notification flow so its thrown RPC/transport errors can
  // propagate to the outer `waitUntil` boundary (the legacy per-signal catch below
  // would otherwise mask them and leave the marker logically stale).
  const agentNotificationSignals = attentionSignals.filter(
    (s): s is Extract<AttentionSignal, { kind: 'agent_notification' }> =>
      s.kind === 'agent_notification'
  );
  const legacySignals = attentionSignals.filter(
    (s): s is ExcerptAttentionSignal => s.kind !== 'agent_notification'
  );

  // Dispatch legacy signals first, independently of agent_notification. The legacy
  // per-signal catches keep needs_input/completed dispatch best-effort. A thrown
  // agent_notification RPC must not skip legacy dispatch nor mark the agent identity
  // dispatched (§4.10).
  if (legacySignals.length > 0) {
    try {
      const db = getWorkerDb(request.env.HYPERDRIVE.connectionString);
      const [session] = await db
        .select({
          parentSessionId: cli_sessions_v2.parent_session_id,
          createdOnPlatform: cli_sessions_v2.created_on_platform,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.session_id, request.sessionId),
            eq(cli_sessions_v2.kilo_user_id, request.kiloUserId)
          )
        )
        .limit(1);
      if (session && isEligibleForRemoteSessionAttention(session)) {
        const userConnection = getUserConnectionDO(request.env, { kiloUserId: request.kiloUserId });
        for (const signal of legacySignals) {
          try {
            await dispatchRemoteSessionAttentionSignal(
              {
                kiloUserId: request.kiloUserId,
                sessionId: request.sessionId,
                createdOnPlatform: session.createdOnPlatform,
                signal,
              },
              {
                hasActiveCliSession: () => userConnection.hasActiveCliSession(request.sessionId),
                sendPush: pushParams =>
                  request.env.NOTIFICATIONS.sendCloudAgentSessionNotification(pushParams),
              }
            );
          } catch (error) {
            console.error({
              event: 'direct_ingest_attention_error',
              ingestRequestId: request.ingestRequestId,
              sessionId: request.sessionId,
              signalId: signal.signalId,
              error: errorMessage(error),
              ...traceLogFields(request.traceContext),
            });
          }
        }
      }
    } catch (error) {
      console.error({
        event: 'direct_ingest_attention_error',
        ingestRequestId: request.ingestRequestId,
        sessionId: request.sessionId,
        error: errorMessage(error),
        ...traceLogFields(request.traceContext),
      });
    }
  }

  if (agentNotificationSignals.length > 0) {
    await dispatchAgentNotificationSignals(
      request,
      agentNotificationSignals,
      markAgentNotificationDispatched
    );
  }
}

/**
 * §4.10: the agent_notification path is intentionally NOT wrapped in a try/catch around
 * the RPC call — a thrown RPC/transport error MUST propagate so the caller's dispatch
 * marker stays `pending` and a later replay can re-emit. The outer `waitUntil` boundary
 * in `handleDirectIngestRequest` logs the propagated error (non-fatal ingest semantics).
 *
 * The session lookup is also intentionally unguarded: a THROWN lookup error propagates
 * without marking any identity, leaving the marker `pending` for replay. Only a
 * SUCCESSFUL lookup returning no row or an ineligible (child) session marks the
 * identities `dispatched`.
 */
async function dispatchAgentNotificationSignals(
  request: DirectIngestRequest,
  signals: Array<Extract<AttentionSignal, { kind: 'agent_notification' }>>,
  markAgentNotificationDispatched: (notificationId: string) => Promise<void>
): Promise<void> {
  const db = getWorkerDb(request.env.HYPERDRIVE.connectionString);
  const [session] = await db
    .select({
      parentSessionId: cli_sessions_v2.parent_session_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, request.sessionId),
        eq(cli_sessions_v2.kilo_user_id, request.kiloUserId)
      )
    )
    .limit(1);

  if (!session || !isEligibleForRemoteSessionAttention(session)) {
    // Confirmed missing or ineligible root: mark the identities so a replay does not re-emit.
    for (const signal of signals) {
      await markAgentNotificationDispatched(signal.notificationId);
    }
    return;
  }

  for (const signal of signals) {
    // No try/catch — a thrown RPC/transport error must propagate to the outer boundary.
    const result = await request.env.NOTIFICATIONS.sendAgentSessionNotification({
      userId: request.kiloUserId,
      cliSessionId: request.sessionId,
      notificationId: signal.notificationId,
      message: signal.message,
    });
    console.log({
      event: 'agent_push_outcome',
      cliSessionId: request.sessionId,
      notificationId: signal.notificationId,
      outcome: result.dispatched ? 'dispatched' : (result.reason ?? 'failed'),
      ...traceLogFields(request.traceContext),
    });
    await markAgentNotificationDispatched(signal.notificationId);
  }
}

function parseContentLength(value: string | undefined): number | 'missing' | 'invalid' | 'empty' {
  if (value === undefined) return 'missing';
  if (!contentLengthPattern.test(value)) return 'invalid';
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return 'invalid';
  return parsed === 0 ? 'empty' : parsed;
}

/**
 * The length `toRpcBody` may treat as measured. `missing` and `invalid` leave the
 * body unmeasured, so it stays a stream rather than counting against the RPC
 * payload limit; `empty` is a measured zero.
 */
function declaredBodyBytes(request: DirectIngestRequest): number | undefined {
  const parsed = parseContentLength(request.contentLength);
  if (parsed === 'missing' || parsed === 'invalid') return undefined;
  return parsed === 'empty' ? 0 : parsed;
}

function legacyQueueParams(request: DirectIngestRequest, r2Key: string) {
  return {
    r2Key,
    kiloUserId: request.kiloUserId,
    sessionId: request.sessionId,
    ingestVersion: request.ingestVersion,
    ...(request.expectedOrganizationId !== undefined && {
      expectedOrganizationId: request.expectedOrganizationId,
    }),
    ...toQueueTraceCarrier(request.traceContext),
  };
}

function directFallbackQueueParams(request: DirectIngestRequest, r2Key: string) {
  return {
    ...legacyQueueParams(request, r2Key),
    ingestedAt: request.ingestedAt,
  };
}

/** The direct step whose failure sent a batch to the queue. */
type DirectFailureStage = 'do_rpc' | 'closed_turn_write';

function logFallback(
  request: DirectIngestRequest,
  metrics: DirectIngestMetrics,
  startedAt: number,
  error: unknown,
  stage?: DirectFailureStage,
  directError?: unknown
) {
  const failureStage: DirectFailureStage | StageAndEnqueueFailureStage =
    stage ?? (error instanceof StageAndEnqueueError ? error.stage : 'staging_upload');
  logEvent('warn', {
    event: 'direct_ingest_fallback',
    ...eventBase(request, startedAt, metrics),
    stage: failureStage,
    error: errorMessage(error),
    ...(directError === undefined ? {} : { directError: errorMessage(directError) }),
  });
}

type TransientFailureOutcome = 'timeout' | 'transient_failure';

function transientFailureOutcome(error: unknown): TransientFailureOutcome | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current === null || typeof current !== 'object') return null;
    if (isDurableObjectRetryDeadline(current)) return 'timeout';
    if (isTransientDurableObjectFailure(current) || isTransientR2Failure(current)) {
      return 'transient_failure';
    }
    if (!('cause' in current)) return null;
    current = current.cause;
  }
  return null;
}

function unknownMetrics(): DirectIngestMetrics {
  return { declaredBytes: null, actualBytes: null, items: null };
}

function directNoopReason(validation: {
  dataArray: 'present' | 'missing' | 'wrong_type';
  skippedItemCount: number;
}): DirectNoopReason {
  if (validation.dataArray === 'missing') return 'missing_data';
  if (validation.dataArray === 'wrong_type') return 'wrong_type_data';
  return validation.skippedItemCount > 0 ? 'no_valid_items' : 'empty_data';
}

function eventBase(
  request: DirectIngestRequest,
  startedAt: number,
  metrics: DirectIngestMetrics
): CommonEvent {
  return {
    ingestRequestId: request.ingestRequestId,
    sessionId: request.sessionId,
    ingestVersion: request.ingestVersion,
    declaredBytes: metrics.declaredBytes,
    actualBytes: metrics.actualBytes,
    durationMs: elapsed(startedAt),
    items: metrics.items,
    ...traceLogFields(request.traceContext),
  };
}

function logEvent(level: 'info' | 'warn', event: CommonEvent & Record<string, unknown>) {
  console[level](event);
}

function elapsed(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
