import { and, eq, isNull } from 'drizzle-orm';
import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils';

import type { Env } from './env';
import { SessionItemSchema, type SessionDataItem } from './types/session-sync';
import { getItemIdentity } from './util/compaction';
import {
  INGEST_CHUNK_MAX_BYTES,
  INGEST_CHUNK_MAX_ITEMS,
  MAX_INGEST_ITEM_BYTES,
} from './util/ingest-limits';
import { getSessionIngestDO, type IngestResult } from './dos/SessionIngestDO';
import { confirmPersonalDiffUpload, hasDiffOrganizationHint } from './services/session-access';
import { applyMetadataChanges, flushPartialMetadataChanges } from './ingest/metadata';
import { closedTurnsFromItems, recordClosedTurns, type ClosedTurn } from './ingest/closed-turns';
export { createItemExtractor } from './ingest/item-extractor';
import { createItemExtractor } from './ingest/item-extractor';
import { toRpcBody } from './ingest/stage-and-enqueue';
import {
  markStagedUploadProcessed,
  wasStagedUploadProcessed,
} from './ingest/staged-upload-completion';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import type { AttentionSignal } from './dos/session-ingest-attention';
import {
  dispatchRemoteSessionAttentionSignal,
  type ExcerptAttentionSignal,
  isEligibleForRemoteSessionAttention,
} from './remote-session-notifications';
import { resolveAccessibleKiloSession } from './services/session-access';
import {
  decodeIngestQueueMessage,
  isValidStagedIngestKey,
  type IngestQueueMessage,
} from './ingest/queue-message';
import { stripScopedUploadMutations } from './ingest/scoped-upload';
import { parseQueueTraceContext, traceLogFields, type TraceContext } from './trace';

export const QUEUE_RETRY_DELAY_SECONDS = 5 * 60;

export class MalformedIngestPayloadError extends Error {
  constructor(
    readonly r2Key: string,
    readonly parseError: Error,
    readonly replayableDiffs = false
  ) {
    super(`Malformed JSON in staging object ${r2Key}: ${parseError.message}`);
    this.name = 'MalformedIngestPayloadError';
  }
}

// A queue message is an envelope for one POST's R2 payload for one session.
// That payload can contain many session items. Batch those items into chunked
// ingest() RPCs to that session's DO instead of one RPC per item. Prod snapshot
// (2026-06-03): p99 is ~13 items / ~1.7 MiB, so ~99% fit in one chunk; only
// ~0.3% (>4 MiB) split. These caps bound memory and RPC size.
async function processMessage(
  env: Env,
  msg: IngestQueueMessage,
  ctx: ExecutionContext
): Promise<void> {
  if (!isValidStagedIngestKey(msg.kiloUserId, msg.sessionId, msg.r2Key)) {
    console.error(
      'Refusing staged ingest queue message with mismatched R2 key identity',
      traceLogFields(parseQueueTraceContext(msg.trace_context))
    );
    return;
  }
  const object = await env.SESSION_INGEST_R2.get(msg.r2Key);
  if (!object) {
    // The source can expire before a retry lands. Retire the replayable copies it staged
    // whether or not processing completed, then keep a failed upload distinguishable from a
    // successful one by retrying it to the dead-letter queue.
    const processed = await wasStagedUploadProcessed(env, msg);
    await releaseReplayableDiffObjects(env, msg);
    if (!processed) {
      throw new Error('Staged ingest source disappeared before processing completed');
    }
    return;
  }
  const sessionRow = await loadSession(env, msg);
  if (!sessionRow) {
    await object.body.cancel();
    await deleteStagedObject(env, msg, true);
    return;
  }
  const mergedChanges = new Map<string, string | null>();
  const mergedAttentionSignals: AttentionSignal[] = [];
  const mergedClosedTurns = new Map<string, ClosedTurn>();

  let replayableDiffs = false;
  let refusal: ChunkRefusal | undefined;
  try {
    const {
      accepted,
      refusal: refusedAs,
      hasReplayableDiffs,
    } = await ingestStagedSessionItems(
      env,
      msg,
      // R2's binding declares the body generically; staging stores byte streams.
      object.body as ReadableStream<Uint8Array>,
      mergedChanges,
      mergedAttentionSignals,
      mergedClosedTurns
    );
    replayableDiffs = hasReplayableDiffs;
    if (accepted) {
      const args = [env, msg.kiloUserId, msg.sessionId, mergedChanges, ctx] as const;
      if (msg.expectedOrganizationId === undefined) {
        await applyMetadataChanges(...args);
      } else {
        await applyMetadataChanges(...args, undefined, undefined, msg.expectedOrganizationId);
      }
      // Retry the staged upload if this write fails; the replay maps its closes again.
      await recordMergedClosedTurns(env, msg, mergedClosedTurns);
    } else if (msg.expectedOrganizationId !== undefined) {
      refusal = refusedAs ?? 'staging_refused';
    }
  } catch (err) {
    // An earlier chunk may have committed to the DO before a later chunk (or the
    // JSON parse) failed. The DO emits every extracted metadata value on every
    // delivery and Postgres diffs it against the locked row, so replaying the
    // already-committed values is idempotent. Flush what we have now so a partial
    // batch converges promptly. Best-effort: never mask the original error.
    await flushPartialMetadataChanges(env, msg, mergedChanges, ctx);
    // Attention signals are different: a committed local status transition won't
    // re-emit on retry, so dispatch what was collected before the failure.
    scheduleAttentionSignalDispatch(
      env,
      msg,
      sessionRow,
      mergedChanges,
      mergedAttentionSignals,
      ctx
    );
    // A malformed payload is acked without a replay, so closes from chunks the DO already
    // committed are written now, after the same metadata flush. A failed write throws
    // instead, and the retry replays those chunks.
    if (err instanceof MalformedIngestPayloadError) {
      await recordMergedClosedTurns(env, msg, mergedClosedTurns);
    }
    throw err;
  }

  if (refusal !== undefined) {
    // A refused scoped upload is acked without a replay, so closes from chunks the DO
    // committed before the scope changed are written now. The write rechecks the scope under
    // its lock, so a moved session or a revoked membership records nothing. A deleted session or
    // a refused staging records nothing. A failed write retries the upload.
    if (refusal === 'scope_changed') await recordMergedClosedTurns(env, msg, mergedClosedTurns);
    await deleteStagedObject(env, msg, true);
    return;
  }

  scheduleAttentionSignalDispatch(env, msg, sessionRow, mergedChanges, mergedAttentionSignals, ctx);
  await deleteStagedObject(env, msg, replayableDiffs);
}

function recordMergedClosedTurns(
  env: Env,
  msg: IngestQueueMessage,
  mergedClosedTurns: Map<string, ClosedTurn>
): Promise<number> {
  return recordClosedTurns(
    env.HYPERDRIVE.connectionString,
    msg.kiloUserId,
    msg.sessionId,
    [...mergedClosedTurns.values()],
    msg.expectedOrganizationId
  );
}

/** Why the DO refused a chunk, or that it refused to stage an offloaded item. */
type ChunkRefusal = Extract<IngestResult, { accepted: false }>['reason'] | 'staging_refused';

type IngestSessionRow = {
  session_id: string;
  parent_session_id: string | null;
  created_on_platform: string | null;
  organization_id: string | null;
};

/**
 * The parent column feeds the attention-push eligibility check later in processing.
 */
async function loadSession(env: Env, msg: IngestQueueMessage): Promise<IngestSessionRow | null> {
  const { kiloUserId, sessionId, expectedOrganizationId } = msg;
  if (
    expectedOrganizationId !== undefined &&
    !(await resolveAccessibleKiloSession(env, {
      kiloUserId,
      kiloSessionId: sessionId,
      expectedOrganizationId,
    }))
  )
    return null;

  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const sessionRows = await db
    .select({
      session_id: cli_sessions_v2.session_id,
      parent_session_id: cli_sessions_v2.parent_session_id,
      created_on_platform: cli_sessions_v2.created_on_platform,
      organization_id: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, sessionId),
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        expectedOrganizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : expectedOrganizationId !== undefined
            ? eq(cli_sessions_v2.organization_id, expectedOrganizationId)
            : undefined
      )
    )
    .limit(1);

  const sessionRow = sessionRows[0] ?? null;
  if (!sessionRow) return null;
  if (
    expectedOrganizationId === undefined &&
    typeof sessionRow.organization_id === 'string' &&
    !(await hasEffectiveOrganizationAccess(db, {
      kiloUserId,
      organizationId: sessionRow.organization_id,
    }))
  ) {
    return null;
  }
  return sessionRow;
}

async function ingestStagedSessionItems(
  env: Env,
  msg: IngestQueueMessage,
  body: ReadableStream<Uint8Array>,
  mergedChanges: Map<string, string | null>,
  mergedAttentionSignals: AttentionSignal[],
  mergedClosedTurns: Map<string, ClosedTurn>
): Promise<{ accepted: boolean; refusal?: ChunkRefusal; hasReplayableDiffs: boolean }> {
  const chunker = createIngestChunker(
    env,
    msg,
    mergedChanges,
    mergedAttentionSignals,
    mergedClosedTurns
  );
  const { parseError, complete } = await streamSessionItems(
    msg.r2Key,
    body,
    rawItem => chunker.stage(rawItem),
    msg.trace_context
  );

  await chunker.retainOrganizationFence();
  if (parseError) {
    throw new MalformedIngestPayloadError(msg.r2Key, parseError, chunker.hasReplayableDiffs());
  }

  await chunker.stageFinalDiff();
  // Handle any remaining items not flushed yet.
  await chunker.flushChunkToSessionDO();
  await chunker.publishPersonalDiff(complete);
  return {
    accepted: chunker.wasAccepted(),
    refusal: chunker.refusal(),
    hasReplayableDiffs: chunker.hasReplayableDiffs(),
  };
}

async function streamSessionItems(
  r2Key: string,
  body: ReadableStream<Uint8Array>,
  onItem: (rawItem: Record<string, unknown>) => Promise<boolean>,
  trace_context?: unknown
): Promise<{ parseError: Error | null; complete: boolean }> {
  const extractor = createItemExtractor(r2Key, { observeStructure: true });
  const { tokenizer, pending } = extractor;
  const reader = body.getReader();
  let completed = false;

  try {
    while (true) {
      const result: ReadableStreamReadResult<Uint8Array> = await reader.read();
      if (result.done) {
        tokenizer.end();
        completed = true;
      } else {
        tokenizer.write(result.value);
      }

      while (pending.length > 0) {
        const rawItem = pending.shift();
        if (!rawItem) break;
        if (!(await onItem(rawItem))) return { parseError: null, complete: false };
      }

      if (extractor.getParseError()) break;
      if (result.done) break;
    }

    return {
      parseError: extractor.getParseError(),
      complete:
        extractor.isComplete() &&
        extractor.hasUniqueDataArray() &&
        extractor.getSkippedItemCount() === 0,
    };
  } finally {
    if (!completed) {
      await reader.cancel().catch(err => {
        console.warn('Failed to cancel queue consumer R2 stream', {
          r2Key,
          error: err instanceof Error ? err.message : String(err),
          ...traceLogFields(parseQueueTraceContext(trace_context)),
        });
      });
    }
    reader.releaseLock();
  }
}

// An offloaded item crosses RPC as this projection: its storage identity plus the
// metadata the DO folds into Postgres. Identity segments are ≤256 bytes and the
// metadata fields are schema-bounded, so a projection is a few KiB at most; the
// measured cap turns that into an invariant, including for `session`, whose loose item
// data is not otherwise bounded by the schema.
const MAX_PROJECTED_ITEM_BYTES = 8 * 1024;

const projectionEncoder = new TextEncoder();

function projectItemForRpc(item: SessionDataItem): SessionDataItem | null {
  switch (item.type) {
    case 'message':
      return { type: 'message', data: { id: item.data.id } };
    case 'part':
      return {
        type: 'part',
        data: {
          id: item.data.id,
          messageID: item.data.messageID,
          ...(typeof item.data.type === 'string' && {
            type: item.data.type === 'text' ? 'text' : 'other',
          }),
        },
      };
    case 'agent_notification': {
      // Bounded by its schema (id ≤64, message ≤500). The DO needs `message` to
      // re-emit the signal on replay, so the projection carries it.
      const { id, message } = item.data;
      return { type: 'agent_notification', data: { id, message } };
    }
    case 'session': {
      // `title` and `parentID` are what the DO folds into Postgres. Both are
      // unbounded in the loose item schema, so the measured budget in
      // `slimItemForR2Reference` decides whether a projection can carry them.
      const data: Record<string, unknown> = {};
      if ('title' in item.data) data.title = item.data.title;
      if ('parentID' in item.data) data.parentID = item.data.parentID;
      return { type: 'session', data };
    }
    case 'session_diff':
      return {
        type: 'session_diff',
        data: [],
        ...(item.orgId === undefined ? {} : { orgId: item.orgId }),
      };
    case 'model':
      return { type: 'model', data: [] };
    case 'session_open':
      return { type: 'session_open', data: {} };
    case 'session_close': {
      return { type: 'session_close', data: item.data };
    }
    case 'session_status': {
      const { status, scheduledAt, occurredAt, previousStatus, transitionId } = item.data;
      return {
        type: 'session_status',
        data: { status, scheduledAt, occurredAt, previousStatus, transitionId },
      };
    }
    case 'kilo_meta': {
      const { platform, orgId, gitUrl, gitBranch } = item.data;
      return { type: 'kilo_meta', data: { platform, orgId, gitUrl, gitBranch } };
    }
    case 'session_pr_link': {
      const { platform, prUrl, prNumber, headRef, headSha } = item.data;
      return { type: 'session_pr_link', data: { platform, prUrl, prNumber, headRef, headSha } };
    }
    default: {
      // A union member this build does not know. Fail closed instead of handing its
      // unbounded data to the DO; the compiler proves this branch is unreachable for
      // the members above, so it only guards a future schema addition.
      const unhandled: never = item;
      void unhandled;
      return null;
    }
  }
}

/**
 * The payload sent in place of an offloaded item. Returns null when the projection
 * cannot be bounded, and the caller skips that item instead of overrunning one ingest
 * RPC.
 */
function slimItemForR2Reference(item: SessionDataItem): SessionDataItem | null {
  const projection = projectItemForRpc(item);
  if (projection === null) return null;
  return projectionEncoder.encode(JSON.stringify(projection)).byteLength <= MAX_PROJECTED_ITEM_BYTES
    ? projection
    : null;
}

// The `[` and `]` a chunk's item array adds around the per-item counts.
const CHUNK_ARRAY_FRAMING_BYTES = 2;

function createIngestChunker(
  env: Env,
  msg: IngestQueueMessage,
  mergedChanges: Map<string, string | null>,
  mergedAttentionSignals: AttentionSignal[],
  mergedClosedTurns: Map<string, ClosedTurn>
) {
  const { r2Key, kiloUserId, sessionId, ingestVersion, ingestedAt } = msg;
  const traceFields = traceLogFields(parseQueueTraceContext(msg.trace_context));
  const encoder = new TextEncoder();
  const chunk: SessionDataItem[] = [];
  const chunkItemIds = new Set<string>();
  let chunkR2References: Record<string, string> = {};
  let chunkBytes = 0;
  let accepted = true;
  let refusal: ChunkRefusal | undefined;
  let eligible = true;
  let candidate: { receipt: string; version: string } | undefined;
  type PendingFinalDiff = {
    item: SessionDataItem;
    item_id: string;
    itemRpcBytes: number;
    preStagedR2Key?: string;
  };
  let itemIndex = 0;
  let finalDiff: PendingFinalDiff | undefined;
  let supersededOrganizationDiff = false;
  let replayableDiffs = false;

  const flushChunkToSessionDO = async (): Promise<void> => {
    if (chunk.length === 0) return;
    const items = chunk.splice(0);
    const r2References = Object.keys(chunkR2References).length > 0 ? chunkR2References : undefined;
    chunkItemIds.clear();
    chunkR2References = {};
    chunkBytes = 0;
    const diff = eligible ? items.find(item => item.type === 'session_diff') : undefined;

    const ingestStub = getSessionIngestDO(env, { kiloUserId, sessionId });
    // Ingest writes, so no native retry can redeliver it: one attempt.
    const ingestResult: IngestResult =
      msg.expectedOrganizationId === undefined
        ? await ingestStub.ingest(
            items,
            kiloUserId,
            sessionId,
            ingestVersion,
            ingestedAt,
            r2References,
            diff?.orgId === null ? { uploadKey: r2Key } : undefined
          )
        : await ingestStub.ingestScoped(
            items,
            kiloUserId,
            sessionId,
            ingestVersion,
            ingestedAt,
            msg.expectedOrganizationId,
            r2References,
            diff && msg.expectedOrganizationId === null ? { uploadKey: r2Key } : undefined
          );
    if (ingestResult.accepted === false) {
      accepted = false;
      refusal = ingestResult.reason;
      return;
    }
    if (diff) candidate = ingestResult.personalDiff;
    for (const change of ingestResult.changes) {
      mergedChanges.set(change.name, change.value);
    }
    mergedAttentionSignals.push(...(ingestResult.attentionSignals ?? []));
    for (const turn of closedTurnsFromItems(items, ingestedAt)) {
      if (!mergedClosedTurns.has(turn.turnMessageId)) {
        mergedClosedTurns.set(turn.turnMessageId, turn);
      }
    }
  };

  const itemRpcByteLength = (
    type: SessionDataItem['type'],
    itemForRpcDataBytes: number,
    item_id: string
  ): number =>
    // What the item adds to an ingest call: its `{"type":…,"data":…}` envelope, the
    // data, its storage identity (also sent as an r2References key) and the array
    // separator. Per-call framing is covered by the conservative budget.
    itemForRpcDataBytes +
    encoder.encode(`{"type":"${type}","data":}`).byteLength +
    encoder.encode(item_id).byteLength +
    1;

  const stageItemBytesToR2 = async (
    item: SessionDataItem,
    item_id: string,
    index: number,
    itemBytes: Uint8Array
  ): Promise<string | null> => {
    const digest =
      item.type === 'session_diff' ? await crypto.subtle.digest('SHA-256', itemBytes) : undefined;
    const retrySuffix = msg.expectedOrganizationId === undefined ? '' : `/${crypto.randomUUID()}`;
    const version = digest
      ? `${ingestedAt}-${r2Key.slice(r2Key.lastIndexOf('/') + 1)}-${index}-${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`
      : `${ingestedAt}${retrySuffix}`;
    const itemR2Key = `items/${kiloUserId}/${sessionId}/${item_id}/${digest ? 'replayable/' : ''}${version}`;
    if (digest) replayableDiffs = true;
    const staged = await getSessionIngestDO(env, { kiloUserId, sessionId }).stageR2Object(
      {
        kiloUserId,
        sessionId,
        key: itemR2Key,
        ...(digest && { replayableFrom: r2Key }),
      },
      await toRpcBody(itemBytes, itemBytes.byteLength)
    );
    if (!staged) {
      accepted = false;
      refusal = 'staging_refused';
      return null;
    }
    return itemR2Key;
  };

  const prepareFinalDiff = async (
    item: Extract<SessionDataItem, { type: 'session_diff' }>,
    index: number
  ): Promise<
    { status: 'ready'; diff: PendingFinalDiff } | { status: 'skipped' } | { status: 'refused' }
  > => {
    const { item_id } = getItemIdentity(item);
    const itemDataJson = JSON.stringify(item.data);
    const itemBytes = encoder.encode(itemDataJson);
    const itemDataBytes = itemBytes.byteLength;

    // Offload a large diff body before the stream moves on to the next item, so the
    // final-diff deferral holds only its bounded RPC projection across later items.
    const offloadToR2 = itemDataBytes > MAX_INGEST_ITEM_BYTES;
    const itemForRpc = offloadToR2 ? slimItemForR2Reference(item) : item;
    if (itemForRpc === null) {
      eligible = false;
      // Fail closed: the item has no projection within MAX_PROJECTED_ITEM_BYTES, so
      // skipping it is the only way to keep the RPC bounded. Log the kind only.
      console.warn('Skipping item without a bounded RPC projection', {
        r2Key,
        type: item.type,
        ...traceFields,
      });
      return { status: 'skipped' };
    }
    const itemForRpcDataBytes = offloadToR2
      ? encoder.encode(JSON.stringify(itemForRpc.data)).byteLength
      : itemDataBytes;
    const itemRpcBytes = itemRpcByteLength(item.type, itemForRpcDataBytes, item_id);

    // A single item that cannot fit one chunk would overrun the RPC budget on its own.
    // Never send it; the other items in the payload still ingest.
    if (itemRpcBytes + CHUNK_ARRAY_FRAMING_BYTES > INGEST_CHUNK_MAX_BYTES) {
      eligible = false;
      console.warn('Skipping item larger than one ingest RPC', {
        r2Key,
        type: item.type,
        ...traceFields,
      });
      return { status: 'skipped' };
    }

    let preStagedR2Key: string | undefined;
    if (offloadToR2) {
      const stagedKey = await stageItemBytesToR2(item, item_id, index, itemBytes);
      if (stagedKey === null) return { status: 'refused' };
      preStagedR2Key = stagedKey;
    }
    return {
      status: 'ready',
      diff: { item: itemForRpc, item_id, itemRpcBytes, preStagedR2Key },
    };
  };

  const stage = async (rawItem: Record<string, unknown>): Promise<boolean> => {
    if (!accepted) return false;
    const index = itemIndex++;
    const parsed = SessionItemSchema.safeParse(rawItem);
    if (!parsed.success) {
      eligible = false;
      console.warn('Skipping invalid item in queue consumer', {
        r2Key,
        type: rawItem['type'],
        errors: parsed.error.issues.map(i => i.message),
        ...traceFields,
      });
      return true;
    }

    const item = parsed.data;
    if (msg.expectedOrganizationId === undefined) {
      if (eligible && hasDiffOrganizationHint(item)) eligible = false;
    } else {
      stripScopedUploadMutations(item);
    }
    if (item.type === 'session_diff') {
      if (finalDiff !== undefined) {
        if (finalDiff.item.type === 'session_diff' && finalDiff.item.orgId != null) {
          supersededOrganizationDiff = true;
        }
        if (finalDiff.preStagedR2Key !== undefined) {
          try {
            await env.SESSION_INGEST_R2.delete(finalDiff.preStagedR2Key);
          } catch (error) {
            console.warn('Failed to delete superseded session diff staging object', {
              r2Key,
              error: error instanceof Error ? error.message : String(error),
              ...traceFields,
            });
          }
        }
        finalDiff = undefined;
      }
      const prepared = await prepareFinalDiff(item, index);
      if (prepared.status === 'refused') return false;
      if (prepared.status === 'ready') finalDiff = prepared.diff;
      return true;
    }
    return stageItem(item, index);
  };

  const enqueuePreparedItem = async (pending: PendingFinalDiff): Promise<void> => {
    const { item, item_id, itemRpcBytes, preStagedR2Key } = pending;
    if (chunkItemIds.has(item_id)) {
      await flushChunkToSessionDO();
      if (!accepted) return;
    }
    // Flush before adding, so a chunk never exceeds the byte budget: splitting is still
    // possible here, and nothing over-budget ever reaches the DO.
    if (
      chunk.length > 0 &&
      chunkBytes + itemRpcBytes + CHUNK_ARRAY_FRAMING_BYTES > INGEST_CHUNK_MAX_BYTES
    ) {
      await flushChunkToSessionDO();
      if (!accepted) return;
    }
    if (preStagedR2Key !== undefined) chunkR2References[item_id] = preStagedR2Key;
    chunk.push(item);
    chunkItemIds.add(item_id);
    chunkBytes += itemRpcBytes;
    // Byte budget is enforced before an item is added, so only the item count can
    // still cap a chunk here.
    if (chunk.length >= INGEST_CHUNK_MAX_ITEMS) {
      await flushChunkToSessionDO();
    }
  };

  const stageItem = async (item: SessionDataItem, index: number): Promise<boolean> => {
    const { item_id } = getItemIdentity(item);

    const itemDataJson = JSON.stringify(item.data);
    const itemBytes = encoder.encode(itemDataJson);
    const itemDataBytes = itemBytes.byteLength;

    if (chunkItemIds.has(item_id)) {
      await flushChunkToSessionDO();
      if (!accepted) return false;
    }

    // Offload data above the DO SQLite row limit to R2. Send only a bounded projection over RPC
    // so a single item, whatever its kind, cannot exceed the RPC payload budget.
    const offloadToR2 = itemDataBytes > MAX_INGEST_ITEM_BYTES;
    const itemForRpc = offloadToR2 ? slimItemForR2Reference(item) : item;
    if (itemForRpc === null) {
      eligible = false;
      // Fail closed: the item has no projection within MAX_PROJECTED_ITEM_BYTES, so
      // skipping it is the only way to keep the RPC bounded. Log the kind only.
      console.warn('Skipping item without a bounded RPC projection', {
        r2Key,
        type: item.type,
        ...traceFields,
      });
      return true;
    }
    const itemForRpcDataBytes = offloadToR2
      ? encoder.encode(JSON.stringify(itemForRpc.data)).byteLength
      : itemDataBytes;
    const itemRpcBytes = itemRpcByteLength(item.type, itemForRpcDataBytes, item_id);

    // A single item that cannot fit one chunk would overrun the RPC budget on its own.
    // Never send it; the other items in the payload still ingest.
    if (itemRpcBytes + CHUNK_ARRAY_FRAMING_BYTES > INGEST_CHUNK_MAX_BYTES) {
      eligible = false;
      console.warn('Skipping item larger than one ingest RPC', {
        r2Key,
        type: item.type,
        ...traceFields,
      });
      return true;
    }
    // Flush before adding, so a chunk never exceeds the byte budget: splitting is still
    // possible here, and nothing over-budget ever reaches the DO.
    if (
      chunk.length > 0 &&
      chunkBytes + itemRpcBytes + CHUNK_ARRAY_FRAMING_BYTES > INGEST_CHUNK_MAX_BYTES
    ) {
      await flushChunkToSessionDO();
      if (!accepted) return false;
    }

    if (offloadToR2) {
      const itemR2Key = await stageItemBytesToR2(item, item_id, index, itemBytes);
      if (itemR2Key === null) return false;
      chunkR2References[item_id] = itemR2Key;
    }

    chunk.push(itemForRpc);
    chunkItemIds.add(item_id);
    chunkBytes += itemRpcBytes;
    // Byte budget is enforced before an item is added, so only the item count can
    // still cap a chunk here.
    if (chunk.length >= INGEST_CHUNK_MAX_ITEMS) {
      await flushChunkToSessionDO();
    }
    return accepted;
  };

  const publishPersonalDiff = async (complete: boolean) => {
    const stored = candidate;
    if (!stored) return;
    const authorized =
      complete &&
      accepted &&
      eligible &&
      (await confirmPersonalDiffUpload(env, kiloUserId, sessionId));
    await getSessionIngestDO(env, { kiloUserId, sessionId }).publishPersonalDiff(
      stored.receipt,
      authorized ? stored.version : null
    );
  };

  return {
    stage,
    retainOrganizationFence: async () => {
      if (!accepted || !supersededOrganizationDiff) return;
      await getSessionIngestDO(env, {
        kiloUserId,
        sessionId,
      }).fencePersonalDiffForOrganization();
    },
    stageFinalDiff: async () => {
      if (accepted && finalDiff) {
        const pending = finalDiff;
        finalDiff = undefined;
        await enqueuePreparedItem(pending);
      }
    },
    flushChunkToSessionDO,
    publishPersonalDiff,
    wasAccepted: () => accepted,
    refusal: () => refusal,
    hasReplayableDiffs: () => replayableDiffs,
  };
}

/**
 * Best-effort mobile push dispatch for remote-session attention signals detected during
 * ingest (completed assistant turn, or waiting for input). Suppressed for sessions without
 * a live CLI owner and for child sessions. Viewing suppression is delegated to notifications.
 * Never throws — a dispatch failure must not block ack'ing (or retrying) the message.
 *
 * §4.10 — agent_notification exception: RPC/transport errors for this kind propagate out of
 * the dispatch loop so the outer `waitUntil` boundary logs AFTER the marker acknowledgement
 * was skipped (i.e. the identity stays `pending` and a later replay can re-emit). Ingest
 * itself never fails due to a dispatch error.
 */
function scheduleAttentionSignalDispatch(
  env: Env,
  msg: IngestQueueMessage,
  sessionRow: IngestSessionRow,
  mergedChanges: Map<string, string | null>,
  signals: AttentionSignal[],
  ctx: ExecutionContext
): void {
  if (signals.length === 0) return;
  const trace = parseQueueTraceContext(msg.trace_context);
  const traceFields = traceLogFields(trace);
  const parentSessionId = mergedChanges.has('parentId')
    ? (mergedChanges.get('parentId') ?? null)
    : sessionRow.parent_session_id;
  if (
    !isEligibleForRemoteSessionAttention({
      parentSessionId,
    })
  ) {
    // §4.10: child sessions never receive attention pushes, but an agent_notification
    // identity that is locally ineligible must still be marked dispatched so a replay
    // does not re-emit it forever.
    const agentNotificationSignals = signals.filter(
      (s): s is Extract<AttentionSignal, { kind: 'agent_notification' }> =>
        s.kind === 'agent_notification'
    );
    if (agentNotificationSignals.length > 0) {
      ctx.waitUntil(
        markIneligibleAgentNotificationsDispatched(env, msg, agentNotificationSignals).catch(
          error => {
            console.error(
              'Failed to mark ineligible agent_notification identities dispatched (non-fatal)',
              {
                sessionId: msg.sessionId,
                kiloUserId: msg.kiloUserId,
                error: error instanceof Error ? error.message : String(error),
                ...traceFields,
              }
            );
          }
        )
      );
    }
    return;
  }

  ctx.waitUntil(
    (async () => {
      try {
        // §4.10: reacquire the DO stub at the post-commit dispatch boundary — the
        // ingest-time stub is no longer in scope. The dispatch function receives the
        // marker callback so each successful (or non-throwing) agent_notification
        // attempt can flip its identity to `dispatched`.
        const sessionDO = getSessionIngestDO(env, {
          kiloUserId: msg.kiloUserId,
          sessionId: msg.sessionId,
        });
        await dispatchRemoteSessionAttentionSignals(
          env,
          msg.kiloUserId,
          msg.sessionId,
          sessionRow.created_on_platform,
          signals,
          {
            markAgentNotificationDispatched: (notificationId: string) =>
              sessionDO.markAgentNotificationDispatched(notificationId),
          },
          trace
        );
      } catch (error) {
        console.error('Failed to dispatch remote session attention signals (non-fatal)', {
          sessionId: msg.sessionId,
          kiloUserId: msg.kiloUserId,
          error: error instanceof Error ? error.message : String(error),
          ...traceFields,
        });
      }
    })()
  );
}

async function markIneligibleAgentNotificationsDispatched(
  env: Env,
  msg: IngestQueueMessage,
  signals: Array<Extract<AttentionSignal, { kind: 'agent_notification' }>>
): Promise<void> {
  const sessionDO = getSessionIngestDO(env, {
    kiloUserId: msg.kiloUserId,
    sessionId: msg.sessionId,
  });
  const traceFields = traceLogFields(parseQueueTraceContext(msg.trace_context));
  for (const signal of signals) {
    try {
      await sessionDO.markAgentNotificationDispatched(signal.notificationId);
    } catch (error) {
      console.error('Failed to mark ineligible agent_notification dispatched (non-fatal)', {
        sessionId: msg.sessionId,
        kiloUserId: msg.kiloUserId,
        notificationId: signal.notificationId,
        error: error instanceof Error ? error.message : String(error),
        ...traceFields,
      });
    }
  }
}

async function dispatchRemoteSessionAttentionSignals(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  createdOnPlatform: string | null,
  signals: AttentionSignal[],
  deps: {
    markAgentNotificationDispatched: (notificationId: string) => unknown;
  },
  trace?: TraceContext
): Promise<void> {
  const agentNotificationSignals = signals.filter(
    (s): s is Extract<AttentionSignal, { kind: 'agent_notification' }> =>
      s.kind === 'agent_notification'
  );
  const legacySignals = signals.filter(
    (s): s is ExcerptAttentionSignal => s.kind !== 'agent_notification'
  );

  // Dispatch legacy signals first, independently; per-signal errors are logged but do not
  // prevent remaining legacy signals or agent notifications from proceeding.
  for (const signal of legacySignals) {
    try {
      await dispatchRemoteSessionAttentionSignal(
        { kiloUserId, sessionId, createdOnPlatform, signal },
        {
          hasActiveCliSession: async () => {
            const stub = getUserConnectionDO(env, { kiloUserId });
            return stub.hasActiveCliSession(sessionId);
          },
          sendPush: pushParams => env.NOTIFICATIONS.sendCloudAgentSessionNotification(pushParams),
        }
      );
    } catch (error) {
      console.error('Failed to dispatch remote session attention notification (non-fatal)', {
        sessionId,
        kiloUserId,
        signalId: signal.signalId,
        kind: signal.kind,
        error: error instanceof Error ? error.message : String(error),
        ...traceLogFields(trace),
      });
    }
  }

  // Dispatch agent notifications after legacy signals. A thrown RPC/transport error
  // propagates so the marker stays `pending` and a later replay can re-emit.
  for (const signal of agentNotificationSignals) {
    const result = await env.NOTIFICATIONS.sendAgentSessionNotification({
      userId: kiloUserId,
      cliSessionId: sessionId,
      notificationId: signal.notificationId,
      message: signal.message,
    });
    console.log({
      event: 'agent_push_outcome',
      cliSessionId: sessionId,
      notificationId: signal.notificationId,
      outcome: result.dispatched ? 'dispatched' : (result.reason ?? 'failed'),
      ...traceLogFields(trace),
    });
    try {
      await deps.markAgentNotificationDispatched(signal.notificationId);
    } catch (error) {
      // The marker is best-effort: a failed mark leaves the identity `pending` and
      // a future replay could re-emit. Idempotency on the RPC side (1h TTL) dedups
      // within the window; the recorded duplicate edge in §4.10 is accepted.
      console.error('Failed to mark agent_notification dispatched (non-fatal)', {
        sessionId,
        kiloUserId,
        notificationId: signal.notificationId,
        error: error instanceof Error ? error.message : String(error),
        ...traceLogFields(trace),
      });
    }
  }
}

export async function queue(
  batch: MessageBatch<unknown>,
  env: Env,
  ctx: ExecutionContext
): Promise<void> {
  for (const msg of batch.messages) {
    const message = decodeIngestQueueMessage(msg.body);
    if (message === null) {
      console.error('Invalid session ingest queue message');
      msg.ack();
      continue;
    }
    const trace = parseQueueTraceContext(message.trace_context);
    const traceFields = traceLogFields(trace);
    try {
      await processMessage(env, message, ctx);
      console.log({
        event: 'session_ingest_queue_processed',
        r2Key: message.r2Key,
        sessionId: message.sessionId,
        ...traceFields,
      });
      msg.ack();
    } catch (err) {
      if (err instanceof MalformedIngestPayloadError) {
        console.error('Staged ingest object is not parseable JSON', {
          r2Key: message.r2Key,
          sessionId: message.sessionId,
          error: err.message,
          ...traceFields,
        });
        try {
          await deleteStagedObject(env, message, err.replayableDiffs);
          msg.ack();
        } catch (error) {
          console.error('Failed to clean up malformed staged ingest object, will retry', {
            r2Key: message.r2Key,
            error: error instanceof Error ? error.message : String(error),
            ...traceFields,
          });
          msg.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
        }
        continue;
      }

      // A transient failure keeps the staged object. The queue records only the
      // key, and the client already handed the payload off, so the staged bytes
      // are the whole message for an operator replaying a dead-letter record.
      // The staging bucket's lifecycle policy bounds how long an abandoned
      // object stays.
      console.error('Queue message processing failed, will retry', {
        r2Key: message.r2Key,
        sessionId: message.sessionId,
        attempts: msg.attempts,
        error: err instanceof Error ? err.message : String(err),
        ...traceFields,
      });
      if (msg.attempts >= QUEUE_DELIVERY_ATTEMPTS) await abandonPendingDiffProof(env, message);
      msg.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
    }
  }
}

/** `max_retries` 10 means the eleventh delivery is the last one before the dead-letter queue. */
const QUEUE_DELIVERY_ATTEMPTS = 11;

async function abandonPendingDiffProof(env: Env, msg: IngestQueueMessage): Promise<void> {
  await getSessionIngestDO(env, {
    kiloUserId: msg.kiloUserId,
    sessionId: msg.sessionId,
  })
    .abandonPendingPersonalDiff(msg.r2Key)
    .catch((error: unknown) => {
      console.error('Failed to settle an abandoned diff proof', {
        r2Key: msg.r2Key,
        error: error instanceof Error ? error.message : String(error),
        ...traceLogFields(parseQueueTraceContext(msg.trace_context)),
      });
    });
}

async function deleteStagedObject(env: Env, msg: IngestQueueMessage, replayableDiffs: boolean) {
  await markStagedUploadProcessed(env, msg);
  await env.SESSION_INGEST_R2.delete(msg.r2Key);
  if (replayableDiffs) await releaseReplayableDiffObjects(env, msg);
}

function releaseReplayableDiffObjects(env: Env, msg: IngestQueueMessage) {
  return getSessionIngestDO(env, {
    kiloUserId: msg.kiloUserId,
    sessionId: msg.sessionId,
  }).releaseReplayableDiffObjects(msg.r2Key);
}
