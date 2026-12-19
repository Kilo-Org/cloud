import { and, desc, eq, gt, gte, isNotNull, lt, or, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import { sha256Hex } from '@kilocode/worker-utils';

import {
  decodeKiloSdkMessagesCursor,
  fitsKiloSdkMessagesCursorId,
  tryEncodeKiloSdkMessagesCursor,
  MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE,
  MAX_SESSION_DIFF_READ_BYTES,
  messageIdSchema,
  sdkPartIdMatchesMessage,
  sdkPartIdSchema,
  sessionDiffFileSchema,
  type KiloSdkMessagesCursor,
  type SessionDiffFile,
  type SessionDiffRead,
} from '@kilocode/session-ingest-contracts';

import { ingestItems } from '../db/sqlite-schema';
import {
  comparePartIngestOrder,
  parsePartItemIdentity,
  streamMessagePartRows,
} from '../util/compaction';

export const MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES = 8 * 1024 * 1024;
export const MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES = 256;
const KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE = 64;
const MAX_BATCHED_INLINE_ITEM_BYTES = 64 * 1024;
// Bound cold positive-limit scans to two SQLite batches before failing unsafe continuation.
export const KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP =
  2 * KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE;

const RESULT_MAX_TEXT_BYTES = 256 * 1024;
const RESULT_MAX_SOURCE_BYTES = 1024 * 1024;
const RESULT_MAX_MESSAGES = 32;
const RESULT_MAX_PARTS = 128;

type LatestAssistantResult =
  | { kind: 'value'; text: string | null }
  | { kind: 'too_large' }
  | { kind: 'unavailable' };

type AssistantResultPartRow = Pick<
  typeof ingestItems.$inferSelect,
  'id' | 'ingested_at' | 'item_id' | 'item_data_r2_key'
> & { item_data: string | null; part_kind: string | null };

type KiloSdkHistoryReadPhase = 'message_scan' | 'page_parts';

type KiloSdkHistoryTooLarge = {
  kind: 'too_large';
  maximumBytes: number;
  phase: KiloSdkHistoryReadPhase;
};

type KiloSdkHistoryRetryableFailure = {
  kind: 'retryable_failure';
  phase: KiloSdkHistoryReadPhase;
};

type KiloSdkInvalidData = { kind: 'invalid_data' };
type KiloSdkIntrinsicallyTooLarge = { kind: 'intrinsically_too_large' };
type KiloSdkHistoryReadFailure =
  | KiloSdkHistoryTooLarge
  | KiloSdkHistoryRetryableFailure
  | KiloSdkInvalidData;

export type KiloSdkSessionSnapshotRead =
  | { kind: 'pending' }
  | { kind: 'value'; info: Record<string, unknown>; byteLength: number }
  | { kind: 'too_large'; maximumBytes: number }
  | { kind: 'retryable_failure' }
  | KiloSdkInvalidData;

type KiloSdkMessagesRead =
  | {
      messages: Array<{ info: Record<string, unknown>; parts: Record<string, unknown>[] }>;
      nextCursor: string | null;
      omittedItemCount: number;
    }
  | KiloSdkHistoryReadFailure
  | null;

type KiloSdkHistoryReadBudget = {
  maximumBytes: number;
  consumedBytes: number;
};

export function createKiloSdkHistoryReadBudget(
  maximumBytes = MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES
): KiloSdkHistoryReadBudget {
  return { maximumBytes, consumedBytes: 0 };
}

type ItemDataRef = Pick<typeof ingestItems.$inferSelect, 'item_data' | 'item_data_r2_key'> & {
  item_data_byte_length?: number;
};

type BatchedItemFields = {
  item_data_r2_key: string | null;
  inline_byte_length: number;
  batched_item_data: string | null;
};

type BatchedItemRow = { id: number } & BatchedItemFields;

function batchedItemColumns(budget: KiloSdkHistoryReadBudget) {
  const remaining = Math.max(0, budget.maximumBytes - budget.consumedBytes);
  const inlineCap = Math.min(MAX_BATCHED_INLINE_ITEM_BYTES, remaining);
  return {
    item_data_r2_key: ingestItems.item_data_r2_key,
    inline_byte_length: sql<number>`length(CAST(${ingestItems.item_data} AS BLOB))`,
    batched_item_data: sql<
      string | null
    >`CASE WHEN length(CAST(${ingestItems.item_data} AS BLOB)) <= ${inlineCap} THEN ${ingestItems.item_data} ELSE NULL END`,
  };
}

type MaterializedKiloSdkMessage = {
  info: Record<string, unknown>;
  identity: KiloSdkMessagesCursor;
};

type PersistedKiloSdkMessageStorageIdentity = {
  itemId: string;
  messageId: string;
};

type KiloSdkMessageInfoEnumeration = {
  pageNewestFirst: MaterializedKiloSdkMessage[];
  nextCursor: string | null;
  omittedItemCount: number;
};

type KiloSdkOversizedItemPolicy = 'skip' | 'fail';

type KiloSdkHistoryCandidateRead =
  | { kind: 'value'; value: Record<string, unknown> }
  | { kind: 'missing' }
  | KiloSdkIntrinsicallyTooLarge
  | KiloSdkHistoryReadFailure;

type KiloSdkHistoryCandidateOutcome =
  | { kind: 'skip' }
  | { kind: 'value'; value: Record<string, unknown> }
  | KiloSdkHistoryReadFailure;

export async function readKiloSdkSessionSnapshot(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket
): Promise<KiloSdkSessionSnapshotRead> {
  const resolveSession = () =>
    db
      .select({
        item_data: ingestItems.item_data,
        item_data_r2_key: ingestItems.item_data_r2_key,
      })
      .from(ingestItems)
      .where(eq(ingestItems.item_type, 'session'))
      .limit(1)
      .get();
  const sessionRow = resolveSession();

  if (!sessionRow) {
    return { kind: 'pending' };
  }

  return readKiloSdkSessionItem(
    sessionRow,
    resolveSession,
    r2,
    MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES
  );
}

export async function readKiloSdkMessages(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  params: { limit?: number; before?: string }
): Promise<KiloSdkMessagesRead> {
  const budget = createKiloSdkHistoryReadBudget();
  const before =
    params.before === undefined ? undefined : decodeKiloSdkMessagesCursor(params.before);
  const requestedLimit = params.limit ?? 0;
  const limit =
    requestedLimit > 0
      ? Math.min(requestedLimit, MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE)
      : requestedLimit;
  if (limit <= 0 && before !== undefined) {
    return { kind: 'invalid_data' };
  }
  const enumerated =
    limit > 0
      ? await enumerateBoundedKiloSdkMessageInfos(db, r2, budget, limit, before)
      : await enumerateUnboundedKiloSdkMessageInfos(db, r2, budget);
  if (isKiloSdkHistoryReadFailure(enumerated)) {
    return enumerated;
  }

  if (enumerated.pageNewestFirst.length === 0) {
    if (enumerated.omittedItemCount > 0 || enumerated.nextCursor) {
      return {
        messages: [],
        nextCursor: enumerated.nextCursor,
        omittedItemCount: enumerated.omittedItemCount,
      };
    }
    const sessionRow = db
      .select({ id: ingestItems.id })
      .from(ingestItems)
      .where(eq(ingestItems.item_type, 'session'))
      .limit(1)
      .get();
    const messageRow = db
      .select({ id: ingestItems.id })
      .from(ingestItems)
      .where(eq(ingestItems.item_type, 'message'))
      .limit(1)
      .get();
    return sessionRow || messageRow
      ? { messages: [], nextCursor: null, omittedItemCount: 0 }
      : null;
  }
  const storedMessagesNewestFirst: Array<{
    info: Record<string, unknown>;
    parts: Record<string, unknown>[];
  }> = [];
  let omittedItemCount = enumerated.omittedItemCount;
  let partHydrationStopped = false;

  for (const message of enumerated.pageNewestFirst) {
    if (partHydrationStopped) {
      const omittedParts = countKiloSdkMessagePartRows(db, message.identity);
      if (omittedParts.kind === 'invalid_data') {
        return omittedParts;
      }
      omittedItemCount += omittedParts.count;
      storedMessagesNewestFirst.push({ info: message.info, parts: [] });
      continue;
    }
    const hydratedParts = await hydrateKiloSdkMessageParts(
      db,
      r2,
      budget,
      message.identity,
      limit > 0 ? 'skip' : 'fail'
    );
    if (isKiloSdkHistoryReadFailure(hydratedParts)) {
      return hydratedParts;
    }
    omittedItemCount += hydratedParts.omittedItemCount;
    partHydrationStopped = hydratedParts.aggregateBudgetExhausted;
    storedMessagesNewestFirst.push({ info: message.info, parts: hydratedParts.parts });
  }

  return {
    messages: storedMessagesNewestFirst.reverse(),
    nextCursor: enumerated.nextCursor,
    omittedItemCount,
  };
}

/** Reads the most recent assistant message with text, without exporting history or the diff. */
export async function readLatestAssistantResult(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket
): Promise<LatestAssistantResult> {
  let remainingBytes = RESULT_MAX_SOURCE_BYTES;
  let remainingParts = RESULT_MAX_PARTS;
  const messages = db
    .select({
      itemId: ingestItems.item_id,
      role: sql<string | null>`json_extract(${ingestItems.item_data}, '$.role')`,
      r2Key: ingestItems.item_data_r2_key,
    })
    .from(ingestItems)
    .where(eq(ingestItems.item_type, 'message'))
    .orderBy(desc(ingestItems.ingested_at), desc(ingestItems.id))
    .limit(RESULT_MAX_MESSAGES + 1)
    .all();

  for (const [index, message] of messages.entries()) {
    if (index === RESULT_MAX_MESSAGES) return { kind: 'too_large' };
    let role = message.role;
    if (message.r2Key) {
      const item = await readBoundedItemData(
        { item_data: '{}', item_data_r2_key: message.r2Key },
        r2,
        remainingBytes
      );
      if (item.kind === 'too_large') return { kind: 'too_large' };
      if (item.kind !== 'value') return { kind: 'unavailable' };
      remainingBytes -= item.byteLength;
      role = typeof item.value.role === 'string' ? item.value.role : null;
    }
    if (role !== 'assistant') continue;

    let textBytes = 0;
    const textParts: Array<{ id: number; ingested_at: number | null; text: string }> = [];
    for (const row of streamMessagePartRows<AssistantResultPartRow>({
      messageId: message.itemId.slice('message/'.length),
      order: 'row-id',
      batchSize: 4,
      fetchPage: (range, after, limit) =>
        db
          .select({
            id: ingestItems.id,
            ingested_at: ingestItems.ingested_at,
            item_id: ingestItems.item_id,
            item_data: sql<
              string | null
            >`CASE WHEN length(CAST(${ingestItems.item_data} AS BLOB)) <= ${remainingBytes} THEN ${ingestItems.item_data} END`,
            item_data_r2_key: ingestItems.item_data_r2_key,
            part_kind: sql<string | null>`json_extract(${ingestItems.item_data}, '$.type')`,
          })
          .from(ingestItems)
          .where(
            and(
              eq(ingestItems.item_type, 'part'),
              gte(ingestItems.item_id, range.start),
              lt(ingestItems.item_id, range.end),
              or(
                sql`json_extract(${ingestItems.item_data}, '$.type') = 'text'`,
                // Historical offloads stored no inline kind. Try them under the read budget;
                // an unclassified oversized blob is not proof that the result text is large.
                and(
                  isNotNull(ingestItems.item_data_r2_key),
                  sql`json_type(${ingestItems.item_data}, '$.type') IS NULL`
                )
              ),
              after ? gt(ingestItems.id, after.id) : undefined
            )
          )
          .orderBy(ingestItems.id)
          .limit(limit)
          .all(),
    })) {
      if (remainingParts-- === 0 || row.item_data === null) return { kind: 'too_large' };
      const item = await readBoundedItemData(
        { item_data: row.item_data, item_data_r2_key: row.item_data_r2_key },
        r2,
        remainingBytes
      );
      if (item.kind === 'too_large') {
        return { kind: row.part_kind === 'text' ? 'too_large' : 'unavailable' };
      }
      if (item.kind !== 'value') return { kind: 'unavailable' };
      remainingBytes -= item.byteLength;
      const text = item.value.text;
      if (item.value.type !== 'text' || typeof text !== 'string' || text.length === 0) continue;
      textBytes += utf8ByteLength(text);
      if (textBytes > RESULT_MAX_TEXT_BYTES) return { kind: 'too_large' };
      textParts.push({ id: row.id, ingested_at: row.ingested_at, text });
    }
    if (textParts.length > 0) {
      textParts.sort(comparePartIngestOrder);
      return { kind: 'value', text: textParts.map(part => part.text).join('') };
    }
  }
  return { kind: 'value', text: null };
}

// Message rows use `message/<id>` item ids. Part rows (`msg_…/prt_…`) and the
// singleton rows (`session`, `session_diff`, …) sort after them, so a
// newest-first scan without an upper bound walks every part row before it
// reaches a message. Under SQLite's BINARY collation '/' sorts just before '0'.
const MESSAGE_ITEM_ID_RANGE = { start: 'message/', end: 'message0' };

function messageItemId(messageId: string): string {
  return `${MESSAGE_ITEM_ID_RANGE.start}${messageId}`;
}

function parsePersistedKiloSdkMessageStorageIdentity(
  itemId: string
): PersistedKiloSdkMessageStorageIdentity | null {
  const prefix = MESSAGE_ITEM_ID_RANGE.start;
  if (!itemId.startsWith(prefix)) return null;
  const parsed = messageIdSchema.safeParse(itemId.slice(prefix.length));
  return parsed.success && !parsed.data.includes('/') ? { itemId, messageId: parsed.data } : null;
}

function readItemReference(db: DrizzleSqliteDODatabase, rowId: number): ItemDataRef | undefined {
  return db
    .select({ item_data: ingestItems.item_data, item_data_r2_key: ingestItems.item_data_r2_key })
    .from(ingestItems)
    .where(eq(ingestItems.id, rowId))
    .get();
}

async function readBatchedKiloSdkHistoryCandidate(
  db: DrizzleSqliteDODatabase,
  row: BatchedItemRow,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase
): Promise<KiloSdkHistoryCandidateRead> {
  if (budget.consumedBytes + KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES > budget.maximumBytes) {
    return { kind: 'too_large', maximumBytes: budget.maximumBytes, phase };
  }
  budget.consumedBytes += KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES;

  const inlineByteLength = Number(row.inline_byte_length);
  let ref: ItemDataRef;
  if (row.item_data_r2_key) {
    ref = {
      item_data: row.batched_item_data ?? '',
      item_data_r2_key: row.item_data_r2_key,
    };
  } else if (row.batched_item_data !== null) {
    ref = {
      item_data: row.batched_item_data,
      item_data_r2_key: null,
      item_data_byte_length: inlineByteLength,
    };
  } else {
    if (inlineByteLength > budget.maximumBytes) {
      return { kind: 'intrinsically_too_large' };
    }
    if (inlineByteLength > budget.maximumBytes - budget.consumedBytes) {
      return { kind: 'too_large', maximumBytes: budget.maximumBytes, phase };
    }
    const resolved = readItemReference(db, row.id);
    if (!resolved) {
      return { kind: 'missing' };
    }
    ref = resolved;
  }

  const materialized = await readKiloSdkHistoryItem(ref, r2, budget, phase);
  if (materialized.kind !== 'retryable_failure') {
    return materialized;
  }

  const current = readItemReference(db, row.id);
  if (!current || isSameItemReference(ref, current)) {
    return materialized;
  }
  return readKiloSdkHistoryItem(current, r2, budget, phase);
}

function isKiloSdkHistoryReadFailure(
  result: KiloSdkHistoryReadFailure | object
): result is KiloSdkHistoryReadFailure {
  return 'kind' in result;
}

function resolveKiloSdkHistoryCandidateOutcome(
  materialized: KiloSdkHistoryCandidateRead,
  oversizedItemPolicy: KiloSdkOversizedItemPolicy,
  phase: KiloSdkHistoryReadPhase
): KiloSdkHistoryCandidateOutcome {
  if (materialized.kind === 'missing') {
    return { kind: 'skip' };
  }
  if (materialized.kind === 'intrinsically_too_large') {
    return oversizedItemPolicy === 'skip'
      ? { kind: 'skip' }
      : { kind: 'too_large', maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES, phase };
  }
  return materialized;
}

function hasOlderKiloSdkMessageRows(db: DrizzleSqliteDODatabase, beforeRowId: number): boolean {
  return Boolean(
    db
      .select({ id: ingestItems.id })
      .from(ingestItems)
      .where(
        and(
          eq(ingestItems.item_type, 'message'),
          gte(ingestItems.item_id, MESSAGE_ITEM_ID_RANGE.start),
          lt(ingestItems.item_id, MESSAGE_ITEM_ID_RANGE.end),
          lt(ingestItems.id, beforeRowId)
        )
      )
      .limit(1)
      .get()
  );
}

/**
 * The stored row a continuation cursor names. A bounded page continues below
 * the row it last read, so the cursor's message id has to resolve back to that
 * row; `message/<id>` is unique and indexed.
 */
function messageRowIdForCursor(
  db: DrizzleSqliteDODatabase,
  cursor: KiloSdkMessagesCursor
): number | undefined {
  return db
    .select({ id: ingestItems.id })
    .from(ingestItems)
    .where(eq(ingestItems.item_id, messageItemId(cursor.id)))
    .get()?.id;
}

/**
 * Orders one page newest first by the message's own creation time, id as the
 * tiebreak - the order `compareKiloSdkMessageInfo` gives the unbounded read and
 * the order every client shows. A bounded page is collected in the order the
 * rows were written (`ingest_items.id`), which follows the clock only while the
 * stored message id does; sorting the page here makes its own contents
 * chronological whatever the ids look like.
 */
function sortKiloSdkPageNewestFirst(page: MaterializedKiloSdkMessage[]): void {
  page.sort(
    (left, right) =>
      right.identity.time - left.identity.time || compareId(right.identity.id, left.identity.id)
  );
}

function finishBoundedKiloSdkMessageInfoEnumeration(
  db: DrizzleSqliteDODatabase,
  pageNewestFirst: MaterializedKiloSdkMessage[],
  omittedItemCount: number,
  frontier: { rowId: number; cursor?: KiloSdkMessagesCursor } | undefined
): KiloSdkMessageInfoEnumeration | KiloSdkHistoryTooLarge {
  sortKiloSdkPageNewestFirst(pageNewestFirst);
  if (frontier === undefined || !hasOlderKiloSdkMessageRows(db, frontier.rowId)) {
    return { pageNewestFirst, nextCursor: null, omittedItemCount };
  }
  // The page stopped on a row this read could not carry as a cursor (an
  // oversized or malformed row). Continuing from anything else could skip it,
  // so the read fails instead of handing out a cursor that loses rows.
  if (frontier.cursor === undefined) {
    return {
      kind: 'too_large',
      maximumBytes: MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
      phase: 'message_scan',
    };
  }
  return {
    pageNewestFirst,
    nextCursor: tryEncodeKiloSdkMessagesCursor(frontier.cursor),
    omittedItemCount,
  };
}

async function enumerateBoundedKiloSdkMessageInfos(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  limit: number,
  before: KiloSdkMessagesCursor | undefined
): Promise<KiloSdkMessageInfoEnumeration | KiloSdkHistoryReadFailure> {
  const pageNewestFirst: MaterializedKiloSdkMessage[] = [];
  let omittedItemCount = 0;
  let consumedRowCount = 0;
  let frontier: { rowId: number; cursor?: KiloSdkMessagesCursor } | undefined;
  // A cursor whose row is gone (a cleared or trimmed store) restarts at the
  // newest page: the client dedupes by message id, and the fresh cursor the
  // page returns resumes ordinary paging.
  const cursorRowId = before === undefined ? undefined : messageRowIdForCursor(db, before);
  let scanBeforeRowId = cursorRowId;
  while (
    pageNewestFirst.length < limit &&
    consumedRowCount < KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP
  ) {
    const pageRows = db
      .select({ id: ingestItems.id, item_id: ingestItems.item_id, ...batchedItemColumns(budget) })
      .from(ingestItems)
      .where(
        and(
          eq(ingestItems.item_type, 'message'),
          gte(ingestItems.item_id, MESSAGE_ITEM_ID_RANGE.start),
          lt(ingestItems.item_id, MESSAGE_ITEM_ID_RANGE.end),
          scanBeforeRowId === undefined ? undefined : lt(ingestItems.id, scanBeforeRowId)
        )
      )
      .orderBy(desc(ingestItems.id))
      .limit(
        Math.min(
          KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE,
          KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP - consumedRowCount
        )
      )
      .all();
    if (pageRows.length === 0) break;
    for (const row of pageRows) {
      const storageIdentity = parsePersistedKiloSdkMessageStorageIdentity(row.item_id);
      if (!storageIdentity) {
        return { kind: 'invalid_data' };
      }
      const materialized = await readBatchedKiloSdkHistoryCandidate(
        db,
        row,
        r2,
        budget,
        'message_scan'
      );
      if (materialized.kind === 'too_large') {
        if (pageNewestFirst.length === 0) {
          return materialized;
        }
        return finishBoundedKiloSdkMessageInfoEnumeration(
          db,
          pageNewestFirst,
          omittedItemCount,
          frontier
        );
      } else {
        const outcome = resolveKiloSdkHistoryCandidateOutcome(materialized, 'skip', 'message_scan');
        if (outcome.kind === 'skip') {
          if (materialized.kind === 'intrinsically_too_large') {
            const omittedRows = countOmittedKiloSdkMessageRows(db, row.item_id);
            if (omittedRows.kind === 'invalid_data') {
              return omittedRows;
            }
            omittedItemCount += omittedRows.count;
          } else {
            omittedItemCount += 1;
          }
          frontier = { rowId: row.id };
        } else if (outcome.kind !== 'value') {
          return outcome;
        } else {
          const identity = readMessageIdentity(outcome.value);
          if (!identity || identity.id !== storageIdentity.messageId) {
            return { kind: 'invalid_data' };
          }
          if (!fitsKiloSdkMessagesCursorId(identity.id)) {
            const omittedRows = countOmittedKiloSdkMessageRows(db, row.item_id);
            if (omittedRows.kind === 'invalid_data') {
              return omittedRows;
            }
            omittedItemCount += omittedRows.count;
            frontier = { rowId: row.id };
          } else {
            pageNewestFirst.push({ info: outcome.value, identity });
            frontier = { rowId: row.id, cursor: identity };
          }
        }
      }
      scanBeforeRowId = row.id;
      consumedRowCount += 1;
      if (pageNewestFirst.length === limit) break;
    }
    if (
      pageNewestFirst.length === limit ||
      pageRows.length < KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE
    ) {
      break;
    }
  }
  return finishBoundedKiloSdkMessageInfoEnumeration(
    db,
    pageNewestFirst,
    omittedItemCount,
    frontier
  );
}

async function enumerateUnboundedKiloSdkMessageInfos(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget
): Promise<KiloSdkMessageInfoEnumeration | KiloSdkHistoryReadFailure> {
  const messages: MaterializedKiloSdkMessage[] = [];
  let lastMessageRowId = 0;
  for (;;) {
    const messageRowIds = db
      .select({ id: ingestItems.id, item_id: ingestItems.item_id, ...batchedItemColumns(budget) })
      .from(ingestItems)
      .where(and(eq(ingestItems.item_type, 'message'), gt(ingestItems.id, lastMessageRowId)))
      .orderBy(ingestItems.id)
      .limit(KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE)
      .all();
    if (messageRowIds.length === 0) break;
    for (const messageRowId of messageRowIds) {
      const storageIdentity = parsePersistedKiloSdkMessageStorageIdentity(messageRowId.item_id);
      if (!storageIdentity) {
        return { kind: 'invalid_data' };
      }
      const materialized = await readBatchedKiloSdkHistoryCandidate(
        db,
        messageRowId,
        r2,
        budget,
        'message_scan'
      );
      const outcome = resolveKiloSdkHistoryCandidateOutcome(materialized, 'fail', 'message_scan');
      if (outcome.kind !== 'skip' && outcome.kind !== 'value') {
        return outcome;
      }
      if (outcome.kind === 'value') {
        const identity = readMessageIdentity(outcome.value);
        if (!identity || identity.id !== storageIdentity.messageId) {
          return { kind: 'invalid_data' };
        }
        messages.push({ info: outcome.value, identity });
      }
      lastMessageRowId = messageRowId.id;
    }
    if (messageRowIds.length < KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE) break;
  }
  messages.sort(compareKiloSdkMessageInfo).reverse();
  return { pageNewestFirst: messages, nextCursor: null, omittedItemCount: 0 };
}

type KiloSdkMessagePartRowCount = { kind: 'count'; count: number } | KiloSdkInvalidData;

type PartCountRow = { id: number; ingested_at: number | null; item_id: string };

type PersistedKiloSdkPartStorageIdentity = {
  messageId: string;
  partId: string;
};

/**
 * Whether an item id is one direct, well-formed part id of `messageId`: the shared
 * `sdkPartIdSchema` accepts the part segment, its native form names this message, and the
 * id carries neither a nested segment past the part nor a U+0000.
 */
function isDirectPartItemId(itemId: string, messageId: string): boolean {
  if (itemId.includes('\u0000')) return false;
  const identity = parsePartItemIdentity(itemId);
  if (identity === null || identity.messageId !== messageId) return false;
  const parsed = sdkPartIdSchema.safeParse(identity.partId);
  return parsed.success && sdkPartIdMatchesMessage({ id: parsed.data, messageID: messageId });
}

function parsePersistedKiloSdkPartStorageIdentity(
  itemId: string,
  expectedMessageId: string
): PersistedKiloSdkPartStorageIdentity | null {
  const identity = parsePartItemIdentity(itemId);
  if (identity === null) return null;
  const parsed = z
    .object({ messageId: messageIdSchema, partId: sdkPartIdSchema })
    .safeParse(identity);
  return parsed.success && parsed.data.messageId === expectedMessageId ? parsed.data : null;
}

/**
 * Counts one message's part rows. The count is only usable when every row in range carries a
 * direct part id for that message and none carries a U+0000; otherwise the stored layout is
 * corrupt and the caller fails the read.
 *
 * The id rule is applied in JavaScript through the contract's own schema, not re-spelled in SQL,
 * so this count accepts exactly the id families the clients accept. The rows are streamed in
 * bounded batches, one page per layout, and only the row position plus `item_id` is selected:
 * this path never reads item bodies, and the range plus `afterRowId` bound the rows it walks.
 */
function countKiloSdkMessagePartRowsByMessageId(
  db: DrizzleSqliteDODatabase,
  messageId: string,
  afterRowId = 0
): KiloSdkMessagePartRowCount {
  if (!messageIdSchema.safeParse(messageId).success) return { kind: 'invalid_data' };
  let count = 0;
  for (const row of streamMessagePartRows<PartCountRow>({
    messageId,
    order: 'row-id',
    batchSize: KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE,
    fetchPage: (range, after, limit) =>
      db
        .select({
          id: ingestItems.id,
          item_id: ingestItems.item_id,
          ingested_at: ingestItems.ingested_at,
        })
        .from(ingestItems)
        .where(
          and(
            eq(ingestItems.item_type, 'part'),
            gte(ingestItems.item_id, range.start),
            lt(ingestItems.item_id, range.end),
            gt(ingestItems.id, after?.id ?? afterRowId)
          )
        )
        .orderBy(ingestItems.id)
        .limit(limit)
        .all(),
  })) {
    if (!isDirectPartItemId(row.item_id, messageId)) return { kind: 'invalid_data' };
    count += 1;
  }
  return { kind: 'count', count };
}

function countKiloSdkMessagePartRows(
  db: DrizzleSqliteDODatabase,
  identity: KiloSdkMessagesCursor,
  afterRowId = 0
): KiloSdkMessagePartRowCount {
  return countKiloSdkMessagePartRowsByMessageId(db, identity.id, afterRowId);
}

function countOmittedKiloSdkMessageRows(
  db: DrizzleSqliteDODatabase,
  messageItemId: string
): KiloSdkMessagePartRowCount {
  const storageIdentity = parsePersistedKiloSdkMessageStorageIdentity(messageItemId);
  if (!storageIdentity) return { kind: 'invalid_data' };
  const parts = countKiloSdkMessagePartRowsByMessageId(db, storageIdentity.messageId);
  return parts.kind === 'invalid_data' ? parts : { kind: 'count', count: 1 + parts.count };
}

type PartStorageRow = {
  id: number;
  ingested_at: number | null;
  item_id: string;
} & BatchedItemFields;

async function hydrateKiloSdkMessageParts(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  identity: KiloSdkMessagesCursor,
  oversizedItemPolicy: KiloSdkOversizedItemPolicy
): Promise<
  | {
      parts: Array<Record<string, unknown>>;
      omittedItemCount: number;
      aggregateBudgetExhausted: boolean;
    }
  | KiloSdkHistoryReadFailure
> {
  const parts: Array<Record<string, unknown>> = [];
  let omittedItemCount = 0;
  for (const partRowId of streamMessagePartRows<PartStorageRow>({
    messageId: identity.id,
    order: 'row-id',
    batchSize: KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE,
    fetchPage: (range, after, limit) =>
      db
        .select({
          id: ingestItems.id,
          item_id: ingestItems.item_id,
          ingested_at: ingestItems.ingested_at,
          ...batchedItemColumns(budget),
        })
        .from(ingestItems)
        .where(
          and(
            eq(ingestItems.item_type, 'part'),
            gte(ingestItems.item_id, range.start),
            lt(ingestItems.item_id, range.end),
            after ? gt(ingestItems.id, after.id) : undefined
          )
        )
        .orderBy(ingestItems.id)
        .limit(limit)
        .all(),
  })) {
    const storageIdentity = parsePersistedKiloSdkPartStorageIdentity(
      partRowId.item_id,
      identity.id
    );
    if (!storageIdentity) {
      return { kind: 'invalid_data' };
    }
    const materialized = await readBatchedKiloSdkHistoryCandidate(
      db,
      partRowId,
      r2,
      budget,
      'page_parts'
    );
    if (materialized.kind === 'too_large') {
      if (oversizedItemPolicy === 'fail') return materialized;
      const remainingParts = countKiloSdkMessagePartRows(db, identity, partRowId.id);
      if (remainingParts.kind === 'invalid_data') {
        return remainingParts;
      }
      return {
        parts: parts.sort(compareKiloSdkPart),
        omittedItemCount: omittedItemCount + 1 + remainingParts.count,
        aggregateBudgetExhausted: true,
      };
    }
    const outcome = resolveKiloSdkHistoryCandidateOutcome(
      materialized,
      oversizedItemPolicy,
      'page_parts'
    );
    if (outcome.kind === 'skip') {
      omittedItemCount += 1;
    } else if (outcome.kind !== 'value') {
      return outcome;
    } else {
      const bodyIdentity = readPartIdentity(outcome.value);
      if (
        !bodyIdentity ||
        bodyIdentity.messageId !== identity.id ||
        bodyIdentity.messageId !== storageIdentity.messageId ||
        bodyIdentity.partId !== storageIdentity.partId
      ) {
        return { kind: 'invalid_data' };
      }
      parts.push(outcome.value);
    }
  }
  parts.sort(compareKiloSdkPart);
  return { parts, omittedItemCount, aggregateBudgetExhausted: false };
}

type BoundedItemTextRead =
  | { kind: 'text'; text: string; byteLength: number }
  | { kind: 'too_large'; byteLength: number }
  | { kind: 'r2_missing' };

type BoundedItemRead =
  | { kind: 'value'; value: Record<string, unknown>; byteLength: number }
  | { kind: 'too_large'; byteLength: number }
  | { kind: 'invalid_data' }
  | { kind: 'r2_missing' };

function isSameItemReference(
  left: ItemDataRef | undefined,
  right: ItemDataRef | undefined
): boolean {
  if (!left || !right) return false;
  if (left.item_data_r2_key || right.item_data_r2_key) {
    return left.item_data_r2_key === right.item_data_r2_key;
  }
  return left.item_data === right.item_data;
}

/**
 * UTF-8 byte length matching `new TextEncoder().encode(value).byteLength`
 * without allocating an encoded buffer. Lone surrogates count as U+FFFD.
 */
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit < 0x80) {
      bytes += 1;
    } else if (codeUnit < 0x800) {
      bytes += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

async function readBoundedItemText(
  ref: ItemDataRef,
  r2: R2Bucket,
  maximumBytes: number
): Promise<BoundedItemTextRead> {
  if (!ref.item_data_r2_key) {
    const byteLength = ref.item_data_byte_length ?? utf8ByteLength(ref.item_data);
    if (byteLength > maximumBytes) {
      return { kind: 'too_large', byteLength };
    }
    return { kind: 'text', text: ref.item_data, byteLength };
  }

  const object = await r2.get(ref.item_data_r2_key);
  if (!object || !('body' in object)) {
    return { kind: 'r2_missing' };
  }
  if (object.size > maximumBytes) {
    await object.body.cancel().catch(() => undefined);
    return { kind: 'too_large', byteLength: object.size };
  }

  const text = await object.text();
  return { kind: 'text', text, byteLength: object.size };
}

async function readBoundedItemData(
  ref: ItemDataRef,
  r2: R2Bucket,
  maximumBytes: number
): Promise<BoundedItemRead> {
  const result = await readBoundedItemText(ref, r2, maximumBytes);
  if (result.kind !== 'text') return result;
  const value = parseItemObject(result.text);
  return value ? { kind: 'value', value, byteLength: result.byteLength } : { kind: 'invalid_data' };
}

function parseSessionDiffFiles(text: string): SessionDiffFile[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const files: SessionDiffFile[] = [];
  for (const entry of parsed) {
    // Historical before/after entries carry no patch; every reader drops them.
    if (typeof entry === 'object' && entry !== null && !('patch' in entry)) continue;
    const file = sessionDiffFileSchema.safeParse(entry);
    if (!file.success) return null;
    files.push(file.data);
  }
  return files;
}

export function personalDiffVersion(
  ingestedAt: number,
  body: string,
  r2Key: string | null | undefined
): Promise<string> {
  return sha256Hex(r2Key ? `r2\n${ingestedAt}\n${r2Key}` : `${ingestedAt}\n${body}`);
}

async function readDiffReference(ref: ItemDataRef, r2: R2Bucket): Promise<SessionDiffRead | null> {
  const result = await readBoundedItemText(ref, r2, MAX_SESSION_DIFF_READ_BYTES);
  if (result.kind === 'r2_missing') return null;
  if (result.kind === 'too_large')
    return { kind: 'too_large', maximumBytes: MAX_SESSION_DIFF_READ_BYTES };
  const files = parseSessionDiffFiles(result.text);
  return files ? { kind: 'value', files } : { kind: 'invalid_data' };
}

export async function readProvenPersonalDiff(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  provenVersion: string
): Promise<SessionDiffRead | null> {
  const row = db
    .select({
      item_data: ingestItems.item_data,
      item_data_r2_key: ingestItems.item_data_r2_key,
      ingestedAt: ingestItems.ingested_at,
    })
    .from(ingestItems)
    .where(eq(ingestItems.item_id, 'session_diff'))
    .get();
  if (
    !row ||
    row.ingestedAt === null ||
    (await personalDiffVersion(row.ingestedAt, row.item_data, row.item_data_r2_key)) !==
      provenVersion
  ) {
    return null;
  }
  return (await readDiffReference(row, r2)) ?? { kind: 'retryable_failure' };
}

/**
 * Read the cumulative `session_diff` singleton (inline or R2-backed). A
 * session that never emitted a diff reads as an empty file list. A missing R2
 * object is retried once against the current row, because a newer diff can
 * replace the row (and its R2 object) between the select and the read.
 */
export async function readSessionDiff(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket
): Promise<SessionDiffRead> {
  const resolveDiff = () =>
    db
      .select({
        item_data: ingestItems.item_data,
        item_data_r2_key: ingestItems.item_data_r2_key,
      })
      .from(ingestItems)
      .where(eq(ingestItems.item_type, 'session_diff'))
      .limit(1)
      .get();

  let ref = resolveDiff();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!ref) return { kind: 'value', files: [] };
    const result = await readDiffReference(ref, r2);
    if (result !== null) return result;
    const current = resolveDiff();
    if (isSameItemReference(ref, current)) break;
    ref = current;
  }
  return { kind: 'retryable_failure' };
}

export async function readKiloSdkSessionItem(
  ref: ItemDataRef,
  resolveCurrent: () => ItemDataRef | undefined,
  r2: R2Bucket,
  maximumBytes: number
): Promise<KiloSdkSessionSnapshotRead> {
  const result = await readBoundedItemData(ref, r2, maximumBytes);
  if (result.kind === 'value') {
    return { kind: 'value', info: result.value, byteLength: result.byteLength };
  }
  if (result.kind === 'too_large') {
    return { kind: 'too_large', maximumBytes };
  }
  if (result.kind === 'invalid_data') {
    return { kind: 'invalid_data' };
  }

  const current = resolveCurrent();
  if (!current || isSameItemReference(ref, current)) {
    return { kind: 'retryable_failure' };
  }
  const retry = await readBoundedItemData(current, r2, maximumBytes);
  if (retry.kind === 'value') {
    return { kind: 'value', info: retry.value, byteLength: retry.byteLength };
  }
  if (retry.kind === 'too_large') {
    return { kind: 'too_large', maximumBytes };
  }
  if (retry.kind === 'invalid_data') {
    return { kind: 'invalid_data' };
  }
  return { kind: 'retryable_failure' };
}

export async function readKiloSdkHistoryCandidate(
  rowId: number,
  resolveItem: (rowId: number) => ItemDataRef | undefined,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase
): Promise<KiloSdkHistoryCandidateRead> {
  if (budget.consumedBytes + KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES > budget.maximumBytes) {
    return { kind: 'too_large', maximumBytes: budget.maximumBytes, phase };
  }
  budget.consumedBytes += KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES;
  const item = resolveItem(rowId);
  if (!item) {
    return { kind: 'missing' };
  }
  const materialized = await readKiloSdkHistoryItem(item, r2, budget, phase);
  if (materialized.kind !== 'retryable_failure') {
    return materialized;
  }

  const current = resolveItem(rowId);
  if (!current || isSameItemReference(item, current)) {
    return materialized;
  }
  return readKiloSdkHistoryItem(current, r2, budget, phase);
}

export async function readKiloSdkHistoryItem(
  ref: ItemDataRef,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase
): Promise<
  | { kind: 'value'; value: Record<string, unknown> }
  | KiloSdkIntrinsicallyTooLarge
  | KiloSdkInvalidData
  | KiloSdkHistoryTooLarge
  | KiloSdkHistoryRetryableFailure
> {
  const materialized = await readBoundedItemData(
    ref,
    r2,
    budget.maximumBytes - budget.consumedBytes
  );
  if (materialized.kind === 'too_large') {
    return materialized.byteLength > budget.maximumBytes
      ? { kind: 'intrinsically_too_large' }
      : { kind: 'too_large', maximumBytes: budget.maximumBytes, phase };
  }
  if (materialized.kind === 'invalid_data') {
    return { kind: 'invalid_data' };
  }
  if (materialized.kind === 'r2_missing') {
    return { kind: 'retryable_failure', phase };
  }
  budget.consumedBytes += materialized.byteLength;
  return { kind: 'value', value: materialized.value };
}

function parseItemObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function readMessageIdentity(message: Record<string, unknown>): KiloSdkMessagesCursor | null {
  const parsed = z
    .object({
      id: messageIdSchema,
      time: z.object({ created: z.number().nonnegative() }),
    })
    .transform(value => ({ id: value.id, time: value.time.created }))
    .safeParse(message);
  return parsed.success ? parsed.data : null;
}

function readPartIdentity(
  part: Record<string, unknown>
): PersistedKiloSdkPartStorageIdentity | null {
  const parsed = z
    .object({ id: sdkPartIdSchema, messageID: messageIdSchema })
    .transform(value => ({ partId: value.id, messageId: value.messageID }))
    .safeParse(part);
  if (!parsed.success) return null;
  // A native display part id names its own message. The client contract rejects one that
  // names another (`persistedSdkPartIdentitySchema`), so the DO refuses it here instead of
  // serving a transcript the client would drop.
  return sdkPartIdMatchesMessage({ id: parsed.data.partId, messageID: parsed.data.messageId })
    ? parsed.data
    : null;
}

function compareKiloSdkMessageInfo(
  left: MaterializedKiloSdkMessage,
  right: MaterializedKiloSdkMessage
): number {
  return left.identity.time - right.identity.time || compareId(left.identity.id, right.identity.id);
}

function compareId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareKiloSdkPart(left: Record<string, unknown>, right: Record<string, unknown>): number {
  if (typeof left.id !== 'string' || typeof right.id !== 'string') return 0;
  return compareId(left.id, right.id);
}
