import { and, desc, eq, gt, gte, inArray, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import { sha256Hex } from '@kilocode/worker-utils';
import { SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES } from '@kilocode/sts-contracts';

import {
  decodeKiloSdkMessagesCursor,
  fitsKiloSdkMessagesCursorId,
  tryEncodeKiloSdkMessagesCursor,
  MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE,
  MAX_SESSION_DIFF_READ_BYTES,
  messageIdSchema,
  persistedSdkPartIdentitySchema,
  sessionDiffFileSchema,
  type KiloSdkMessagesCursor,
  type SessionDiffFile,
  type SessionDiffRead,
} from '@kilocode/session-ingest-contracts';

import { ingestItems } from '../db/sqlite-schema';
import {
  MESSAGE_ITEM_ID_PREFIX,
  comparePartIngestOrder,
  getMessageItemIdentity,
  getMessageItemIdentityRange,
  getPartItemIdentityPrefixRange,
  getPartItemIdentityRange,
  getPartItemIdentityRanges,
  parseMessageItemIdentity,
  parsePartItemIdentity,
  previousPartLayoutOverlapsPartPrefix,
  streamMessagePartRows,
} from '../util/compaction';

export type PreviousPartLayoutChecker = (messageId: string) => boolean;

/**
 * Lazily checks, at most once per read, whether any part row uses a layout outside the current
 * `part/<messageId>/<partId>` prefix. Message ids overlapping that prefix always keep the previous
 * layout enabled so their legacy rows are never missed.
 */
export function createPreviousPartLayoutChecker(
  db: DrizzleSqliteDODatabase
): PreviousPartLayoutChecker {
  let hasPreviousLayoutRows: boolean | undefined;
  return messageId => {
    if (previousPartLayoutOverlapsPartPrefix(messageId)) return true;
    if (hasPreviousLayoutRows === undefined) {
      const range = getPartItemIdentityPrefixRange();
      // Two separate range probes let SQLite seek `(item_type, item_id)` for each bound instead
      // of scanning every current-layout part row through a single OR predicate.
      const hasPartInRange = (condition: SQL): boolean =>
        Boolean(
          db
            .select({ id: ingestItems.id })
            .from(ingestItems)
            .where(and(eq(ingestItems.item_type, 'part'), condition))
            .limit(1)
            .get()
        );
      hasPreviousLayoutRows =
        hasPartInRange(lt(ingestItems.item_id, range.start)) ||
        hasPartInRange(gte(ingestItems.item_id, range.end));
    }
    return hasPreviousLayoutRows;
  };
}

export const MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES = 8 * 1024 * 1024;
export const MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES = 256;
const KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE = 64;
// Durable Object SQLite binds at most 100 parameters per statement.
const SQLITE_IN_LOOKUP_CHUNK_SIZE = 90;
// A part-hydration read can hold the current chunk plus one buffered page per layout source.
const PART_HYDRATION_MAX_PROJECTED_ROWS = 3 * KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE;
// At most this many R2 objects are fetched concurrently while materializing a page.
export const R2_HYDRATION_PREFETCH_CONCURRENCY = 8;
// Bound cold positive-limit scans to two SQLite batches before failing unsafe continuation.
export const KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP =
  2 * KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE;

const RESULT_MAX_SOURCE_BYTES = 1024 * 1024;
const RESULT_MAX_MESSAGES = 32;
const RESULT_MAX_PARTS = 128;
const RESULT_PART_BATCH_SIZE = 4;
const LATEST_RESULT_PREFETCH_CONCURRENCY = R2_HYDRATION_PREFETCH_CONCURRENCY;

export const PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS = 30_000;
export const PERSONAL_DIFF_VERIFICATION_CACHE_MAX_BYTES = 1024 * 1024;

/**
 * Counts the UTF-8 bytes a JavaScript string encodes to without allocating an
 * intermediate buffer, matching TextEncoder's surrogate handling: paired
 * surrogates encode as a 4-byte scalar value and lone surrogates as U+FFFD.
 */
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length) {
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

export class PersonalDiffVerificationCache {
  private entry:
    | {
        itemData: string;
        ingestedAt: number;
        version: string;
        byteLength: number;
        expiresAt: number;
      }
    | undefined;
  private invalidationEpoch = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  invalidate(): void {
    this.entry = undefined;
    this.invalidationEpoch += 1;
  }

  currentEpoch(): number {
    return this.invalidationEpoch;
  }

  getByteLength(ref: ItemDataRef, ingestedAt: number, version: string): number | undefined {
    if (ref.item_data_r2_key !== null) return undefined;
    const entry = this.entry;
    if (entry === undefined) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entry = undefined;
      return undefined;
    }
    if (
      entry.itemData !== ref.item_data ||
      entry.ingestedAt !== ingestedAt ||
      entry.version !== version
    ) {
      return undefined;
    }
    return entry.byteLength;
  }

  setVerifiedInline(
    itemData: string,
    ingestedAt: number,
    version: string,
    byteLength: number,
    expectedEpoch: number
  ): void {
    if (expectedEpoch !== this.invalidationEpoch) return;
    if (byteLength > PERSONAL_DIFF_VERIFICATION_CACHE_MAX_BYTES) return;
    if (byteLength > MAX_SESSION_DIFF_READ_BYTES) return;
    const now = this.now();
    const expiresAt = now + PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS;
    if (now >= expiresAt) return;
    this.entry = { itemData, ingestedAt, version, byteLength, expiresAt };
  }
}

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

type ItemDataRef = Pick<typeof ingestItems.$inferSelect, 'item_data' | 'item_data_r2_key'>;

type ItemDataInput = {
  item_data: string | null;
  item_data_r2_key: string | null;
  inline_byte_length?: number | null;
};

type ItemDataSnapshot = {
  item_data: string | null;
  item_data_r2_key: string | null;
  inline_byte_length: number | null;
};

type ItemProjectionFields = {
  item_data: string | null;
  item_data_r2_key: string | null;
  inline_byte_length: number | null;
  missing?: true;
};

type PersistedMessagePageRow = {
  id: number;
  item_id: string;
  selection_generation: number;
} & ItemProjectionFields;

function snapshotFromItemRef(ref: ItemDataRef): ItemDataSnapshot {
  return {
    item_data: ref.item_data,
    item_data_r2_key: ref.item_data_r2_key,
    inline_byte_length: ref.item_data_r2_key === null ? utf8ByteLength(ref.item_data) : null,
  };
}

function snapshotFromProjectionRow(row: ItemProjectionFields): ItemDataSnapshot {
  return {
    item_data: row.item_data,
    item_data_r2_key: row.item_data_r2_key,
    inline_byte_length: row.inline_byte_length,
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
  | { kind: 'body_missing' }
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

export type SelectedHistoryItem = { item: ItemDataRef; generation: number };

export type KiloSdkHistoryReadOptions = {
  getMutationGeneration?: () => number;
};

export async function readKiloSdkMessages(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  params: { limit?: number; before?: string },
  options?: KiloSdkHistoryReadOptions
): Promise<KiloSdkMessagesRead> {
  const budget = createKiloSdkHistoryReadBudget();
  const includePreviousLayout = createPreviousPartLayoutChecker(db);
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
      ? await enumerateBoundedKiloSdkMessageInfos(
          db,
          r2,
          budget,
          limit,
          before,
          includePreviousLayout,
          options?.getMutationGeneration
        )
      : await enumerateUnboundedKiloSdkMessageInfos(
          db,
          r2,
          budget,
          includePreviousLayout,
          options?.getMutationGeneration
        );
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
  let r2PartsObserved = false;
  let messageIndex = 0;

  const mutationGeneration = options?.getMutationGeneration;
  while (messageIndex < enumerated.pageNewestFirst.length) {
    // Once a page has proven to hold R2-backed parts, look ahead across upcoming messages,
    // retaining bounded part-row iterators for hydration and prefetching up to one
    // concurrency wave of R2-backed part objects. Inline-only history never pays for it.
    let nextMessageIndex = messageIndex + 1;
    let prefetch: R2PrefetchWindow | undefined;
    let upcomingSources: Map<number, PartRowSource> | undefined;
    if (!partHydrationStopped && r2PartsObserved) {
      const upcoming = collectUpcomingPartRowSources(
        db,
        enumerated.pageNewestFirst,
        messageIndex,
        includePreviousLayout,
        budget,
        mutationGeneration
      );
      nextMessageIndex = upcoming.endIndex;
      upcomingSources = upcoming.sources;
      if (upcoming.plan.keys.length > 0 && budgetHasRoomForCandidate(budget)) {
        prefetch = await createR2PrefetchWindow(
          r2,
          upcoming.plan.keys,
          upcoming.plan.maximumBytesByKey,
          budget
        );
        if (prefetch !== undefined) {
          for (const source of upcoming.sources.values()) {
            source.prefetchAwaitBoundary = source.nextFetchSequence;
          }
        }
      }
    }
    try {
      for (let index = messageIndex; index < nextMessageIndex; index += 1) {
        const message = enumerated.pageNewestFirst[index];
        if (partHydrationStopped) {
          const omittedParts = countKiloSdkMessagePartRows(
            db,
            message.identity,
            includePreviousLayout
          );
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
          limit > 0 ? 'skip' : 'fail',
          includePreviousLayout,
          prefetch,
          { source: upcomingSources?.get(index), mutationGeneration }
        );
        if (isKiloSdkHistoryReadFailure(hydratedParts)) {
          return hydratedParts;
        }
        omittedItemCount += hydratedParts.omittedItemCount;
        partHydrationStopped = hydratedParts.aggregateBudgetExhausted;
        if (hydratedParts.sawR2Parts) r2PartsObserved = true;
        storedMessagesNewestFirst.push({ info: message.info, parts: hydratedParts.parts });
      }
    } finally {
      await prefetch?.cancelUnconsumed();
    }
    messageIndex = nextMessageIndex;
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
  const includePreviousLayout = createPreviousPartLayoutChecker(db);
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

  for (
    let messageStart = 0;
    messageStart < messages.length;
    messageStart += LATEST_RESULT_PREFETCH_CONCURRENCY
  ) {
    const chunk = messages.slice(messageStart, messageStart + LATEST_RESULT_PREFETCH_CONCURRENCY);
    const messageCandidates: LatestPrefetchCandidate[] = [];
    for (const [offset, message] of chunk.entries()) {
      if (messageStart + offset >= RESULT_MAX_MESSAGES) break;
      if (message.r2Key) {
        messageCandidates.push({ key: message.r2Key, maximumBytes: remainingBytes });
      }
    }
    const messageWindow =
      messageCandidates.length > 0
        ? await createLatestR2PrefetchWindow(r2, messageCandidates)
        : undefined;
    try {
      for (const [offset, message] of chunk.entries()) {
        const index = messageStart + offset;
        if (index === RESULT_MAX_MESSAGES) return { kind: 'too_large' };
        let role = message.role;
        if (message.r2Key) {
          const item = await readBoundedItemData(
            { item_data: '{}', item_data_r2_key: message.r2Key },
            r2,
            remainingBytes,
            messageWindow
          );
          if (item.kind === 'too_large') return { kind: 'too_large' };
          if (item.kind !== 'value') return { kind: 'unavailable' };
          remainingBytes -= item.byteLength;
          role = typeof item.value.role === 'string' ? item.value.role : null;
        }
        if (role !== 'assistant') continue;
        const messageId =
          parseMessageItemIdentity(message.itemId) ??
          message.itemId.slice(MESSAGE_ITEM_ID_PREFIX.length);
        const partsOutcome = await readLatestAssistantMessageParts({
          db,
          r2,
          messageId,
          includePreviousLayout,
          remainingBytes,
          remainingParts,
        });
        if (partsOutcome.kind === 'text') return { kind: 'value', text: partsOutcome.text };
        if (partsOutcome.kind !== 'continue') return { kind: partsOutcome.kind };
        remainingBytes = partsOutcome.remainingBytes;
        remainingParts = partsOutcome.remainingParts;
      }
    } finally {
      await messageWindow?.cancelUnconsumed();
    }
  }
  return { kind: 'value', text: null };
}

type LatestPartsOutcome =
  | { kind: 'text'; text: string }
  | { kind: 'too_large' }
  | { kind: 'unavailable' }
  | { kind: 'continue'; remainingBytes: number; remainingParts: number };

async function readLatestAssistantMessageParts(params: {
  db: DrizzleSqliteDODatabase;
  r2: R2Bucket;
  messageId: string;
  includePreviousLayout: PreviousPartLayoutChecker;
  remainingBytes: number;
  remainingParts: number;
}): Promise<LatestPartsOutcome> {
  const { db, r2, messageId, includePreviousLayout } = params;
  let remainingBytes = params.remainingBytes;
  let remainingParts = params.remainingParts;
  let textBytes = 0;
  const textParts: Array<{ id: number; ingested_at: number | null; text: string }> = [];
  const partRows = streamMessagePartRows<AssistantResultPartRow>({
    messageId,
    order: 'row-id',
    batchSize: RESULT_PART_BATCH_SIZE,
    includePreviousLayout: includePreviousLayout(messageId),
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
  });
  const iterator = partRows[Symbol.iterator]();
  for (;;) {
    const wave: AssistantResultPartRow[] = [];
    while (wave.length < RESULT_PART_BATCH_SIZE) {
      const next = iterator.next();
      if (next.done) break;
      wave.push(next.value);
    }
    if (wave.length === 0) break;

    // Plan one bounded prefetch wave from rows already selected by the stream.
    // Inline rows before an R2 row reduce its available source-byte bound.
    const candidates: LatestPrefetchCandidate[] = [];
    let inlinePriorBytes = 0;
    let planAllowed = true;
    let plannedRows = 0;
    for (const row of wave) {
      if (!planAllowed) break;
      if (remainingParts - plannedRows <= 0) {
        planAllowed = false;
        break;
      }
      if (row.item_data === null) {
        planAllowed = false;
        break;
      }
      if (row.item_data_r2_key === null) {
        const inlineBytes = utf8ByteLength(row.item_data);
        if (inlineBytes > remainingBytes - inlinePriorBytes) {
          planAllowed = false;
          break;
        }
        inlinePriorBytes += inlineBytes;
        plannedRows += 1;
        continue;
      }
      candidates.push({
        key: row.item_data_r2_key,
        maximumBytes: Math.max(0, remainingBytes - inlinePriorBytes),
      });
      plannedRows += 1;
    }
    const window =
      candidates.length > 0 ? await createLatestR2PrefetchWindow(r2, candidates) : undefined;
    try {
      for (const row of wave) {
        if (remainingParts-- === 0 || row.item_data === null) return { kind: 'too_large' };
        const item = await readBoundedItemData(
          { item_data: row.item_data, item_data_r2_key: row.item_data_r2_key },
          r2,
          remainingBytes,
          window
        );
        if (item.kind === 'too_large') {
          return { kind: row.part_kind === 'text' ? 'too_large' : 'unavailable' };
        }
        if (item.kind !== 'value') return { kind: 'unavailable' };
        remainingBytes -= item.byteLength;
        const text = item.value.text;
        if (item.value.type !== 'text' || typeof text !== 'string' || text.length === 0) continue;
        textBytes += utf8ByteLength(text);
        if (textBytes > SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES) return { kind: 'too_large' };
        textParts.push({ id: row.id, ingested_at: row.ingested_at, text });
      }
    } finally {
      await window?.cancelUnconsumed();
    }
  }
  if (textParts.length > 0) {
    textParts.sort(comparePartIngestOrder);
    return { kind: 'text', text: textParts.map(part => part.text).join('') };
  }
  return { kind: 'continue', remainingBytes, remainingParts };
}

export function boundedMessagePageWhere(
  messageRange: ReturnType<typeof getMessageItemIdentityRange>,
  scanBeforeRowId: number | undefined
) {
  return and(
    eq(ingestItems.item_type, 'message'),
    gte(ingestItems.item_id, messageRange.start),
    lt(ingestItems.item_id, messageRange.end),
    scanBeforeRowId === undefined ? undefined : lt(ingestItems.id, scanBeforeRowId)
  );
}

export function unboundedMessagePageWhere(afterRowId: number) {
  return and(eq(ingestItems.item_type, 'message'), gt(ingestItems.id, afterRowId));
}

// Message rows use `message/<id>` item ids. Part rows (`msg_…/prt_…`) and the
// singleton rows (`session`, `session_diff`, …) sort after them, so a
// newest-first scan without an upper bound walks every part row before it
// reaches a message. Under SQLite's BINARY collation '/' sorts just before '0',
// which `getMessageItemIdentityRange()` relies on.
function parsePersistedKiloSdkMessageStorageIdentity(
  itemId: string
): PersistedKiloSdkMessageStorageIdentity | null {
  const messageId = parseMessageItemIdentity(itemId);
  if (messageId === null) return null;
  const parsed = messageIdSchema.safeParse(messageId);
  return parsed.success ? { itemId, messageId: parsed.data } : null;
}

function inlineByteLengthProjection() {
  return sql<
    number | null
  >`CASE WHEN ${ingestItems.item_data_r2_key} IS NULL THEN length(CAST(${ingestItems.item_data} AS BLOB)) ELSE NULL END`;
}

function inlineItemDataProjection(maximumBytes: number) {
  // Inline the trusted numeric bound so batch `IN (...)` lookups keep every bound
  // parameter slot available for ids under Durable Object SQLite's 100-parameter cap.
  const boundedMaximumBytes = Math.max(0, Math.floor(maximumBytes));
  return sql<
    string | null
  >`CASE WHEN ${ingestItems.item_data_r2_key} IS NULL AND length(CAST(${ingestItems.item_data} AS BLOB)) <= ${sql.raw(String(boundedMaximumBytes))} THEN ${ingestItems.item_data} END`;
}

function remainingInlineBudget(budget: KiloSdkHistoryReadBudget): number {
  return Math.max(0, budget.maximumBytes - budget.consumedBytes);
}

// A batch projection must not return more inline bytes than the remaining budget in one result
// set. Dividing the remaining budget across the largest row count the batch can return bounds the
// total payload while still projecting ordinary inline items without per-item point reads.
function batchInlineItemDataProjection(budget: KiloSdkHistoryReadBudget, maximumRows: number) {
  const maximumBytes = Math.floor(remainingInlineBudget(budget) / Math.max(1, maximumRows));
  return inlineItemDataProjection(maximumBytes);
}

type FreshProjectedRow = {
  id: number;
  item_id: string;
  item_data: string | null;
  item_data_r2_key: string | null;
  inline_byte_length: number | null;
};

function loadFreshProjectedRows(
  db: DrizzleSqliteDODatabase,
  ids: number[],
  budget: KiloSdkHistoryReadBudget
): Map<number, FreshProjectedRow> {
  const uniqueIds = [...new Set(ids)];
  const maximumInlineBytes = Math.floor(
    remainingInlineBudget(budget) / Math.max(1, uniqueIds.length)
  );
  const byId = new Map<number, FreshProjectedRow>();
  for (let index = 0; index < uniqueIds.length; index += SQLITE_IN_LOOKUP_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(index, index + SQLITE_IN_LOOKUP_CHUNK_SIZE);
    const rows = db
      .select({
        id: ingestItems.id,
        item_id: ingestItems.item_id,
        item_data: inlineItemDataProjection(maximumInlineBytes),
        item_data_r2_key: ingestItems.item_data_r2_key,
        inline_byte_length: inlineByteLengthProjection(),
      })
      .from(ingestItems)
      .where(inArray(ingestItems.id, chunk))
      .all();
    for (const row of rows) byId.set(row.id, row);
  }
  return byId;
}

function applyRefreshedRow<T extends { id: number; item_id: string } & ItemProjectionFields>(
  previous: T,
  next: FreshProjectedRow | undefined,
  selectionGeneration?: number
): T {
  let updated: T & { missing?: true };
  if (next) {
    updated = {
      ...previous,
      item_id: next.item_id,
      item_data: next.item_data,
      item_data_r2_key: next.item_data_r2_key,
      inline_byte_length: next.inline_byte_length,
    };
    delete updated.missing;
  } else {
    updated = {
      ...previous,
      item_data: null,
      item_data_r2_key: null,
      inline_byte_length: null,
      missing: true as const,
    };
  }
  if (selectionGeneration !== undefined) {
    (updated as T & { selection_generation?: number }).selection_generation = selectionGeneration;
  }
  return updated;
}

function readItemSnapshotById(
  db: DrizzleSqliteDODatabase,
  rowId: number,
  budget: KiloSdkHistoryReadBudget
): ItemDataSnapshot | undefined {
  const row = db
    .select({
      item_data: inlineItemDataProjection(remainingInlineBudget(budget)),
      item_data_r2_key: ingestItems.item_data_r2_key,
      inline_byte_length: inlineByteLengthProjection(),
    })
    .from(ingestItems)
    .where(eq(ingestItems.id, rowId))
    .get();
  return row ? snapshotFromProjectionRow(row) : undefined;
}

function refreshPageRows<T extends { id: number; item_id: string } & ItemProjectionFields>(
  db: DrizzleSqliteDODatabase,
  rows: T[],
  startIndex: number,
  budget: KiloSdkHistoryReadBudget,
  getMutationGeneration?: () => number
): T[] {
  if (startIndex >= rows.length) return rows;
  const selectionGeneration = getMutationGeneration?.();
  const remainingRows = rows.slice(startIndex);
  const byId = loadFreshProjectedRows(
    db,
    remainingRows.map(row => row.id),
    budget
  );
  const updated = rows.slice();
  for (let index = startIndex; index < rows.length; index += 1) {
    const previous = rows[index];
    updated[index] = applyRefreshedRow(previous, byId.get(previous.id), selectionGeneration);
  }
  return updated;
}

function inlineSnapshotNeedsRefresh(
  snapshot: ItemDataSnapshot,
  budget: KiloSdkHistoryReadBudget
): boolean {
  return (
    snapshot.item_data === null &&
    snapshot.item_data_r2_key === null &&
    snapshot.inline_byte_length !== null &&
    snapshot.inline_byte_length <= remainingInlineBudget(budget)
  );
}

function hasInlineProjectionRow(
  rows: ReadonlyArray<{
    item_data_r2_key: string | null;
    missing?: true;
    inline_byte_length: number | null;
  }>
): boolean {
  return rows.some(
    row => row.missing === true || row.item_data_r2_key === null || row.inline_byte_length !== null
  );
}

function applySnapshotToRow<T extends { id: number; item_id: string } & ItemProjectionFields>(
  previous: T,
  snapshot: ItemDataSnapshot | undefined,
  selectionGeneration?: number
): T {
  if (snapshot === undefined) {
    return {
      ...previous,
      item_data: null,
      item_data_r2_key: null,
      inline_byte_length: null,
      missing: true as const,
      ...(selectionGeneration === undefined ? {} : { selection_generation: selectionGeneration }),
    };
  }
  const next = { ...previous, ...snapshot } as T & { missing?: true };
  delete next.missing;
  if (selectionGeneration !== undefined) {
    (next as T & { selection_generation?: number }).selection_generation = selectionGeneration;
  }
  return next;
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
  if (materialized.kind === 'missing' || materialized.kind === 'body_missing') {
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
  const messageRange = getMessageItemIdentityRange();
  return Boolean(
    db
      .select({ id: ingestItems.id })
      .from(ingestItems)
      .where(
        and(
          eq(ingestItems.item_type, 'message'),
          gte(ingestItems.item_id, messageRange.start),
          lt(ingestItems.item_id, messageRange.end),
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
    .where(eq(ingestItems.item_id, getMessageItemIdentity(cursor.id)))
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
  before: KiloSdkMessagesCursor | undefined,
  includePreviousLayout: PreviousPartLayoutChecker,
  getMutationGeneration?: () => number
): Promise<KiloSdkMessageInfoEnumeration | KiloSdkHistoryReadFailure> {
  const messageRange = getMessageItemIdentityRange();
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
    const pageLimit = Math.min(
      KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE,
      KILO_SDK_HISTORY_BOUNDED_MESSAGE_SCAN_ROW_WORK_CAP - consumedRowCount
    );
    let pageRows: PersistedMessagePageRow[] = db
      .select({
        id: ingestItems.id,
        item_id: ingestItems.item_id,
        item_data_r2_key: ingestItems.item_data_r2_key,
        inline_byte_length: inlineByteLengthProjection(),
        item_data: batchInlineItemDataProjection(budget, pageLimit),
      })
      .from(ingestItems)
      .where(boundedMessagePageWhere(messageRange, scanBeforeRowId))
      .orderBy(desc(ingestItems.id))
      .limit(pageLimit)
      .all()
      .map(row => ({ ...row, selection_generation: getMutationGeneration?.() ?? 0 }));
    if (pageRows.length === 0) break;
    let staleFromIndex: number | undefined;
    for (
      let chunkStart = 0;
      chunkStart < pageRows.length;
      chunkStart += R2_HYDRATION_PREFETCH_CONCURRENCY
    ) {
      const chunkLength = Math.min(R2_HYDRATION_PREFETCH_CONCURRENCY, pageRows.length - chunkStart);
      let chunk = pageRows.slice(chunkStart, chunkStart + chunkLength);
      const plan = collectR2PrefetchPlan(chunk, budget);
      const prefetch =
        plan.keys.length > 0 && budgetHasRoomForCandidate(budget)
          ? await createR2PrefetchWindow(r2, plan.keys, plan.maximumBytesByKey, budget)
          : undefined;
      // The await above can interleave a concurrent DO write, so rows projected before it
      // are re-read in one batch before any of them are materialized.
      if (prefetch !== undefined) {
        pageRows = refreshPageRows(db, pageRows, chunkStart, budget, getMutationGeneration);
        chunk = pageRows.slice(chunkStart, chunkStart + chunkLength);
        staleFromIndex = undefined;
      }
      try {
        for (let chunkOffset = 0; chunkOffset < chunk.length; chunkOffset += 1) {
          const rowIndex = chunkStart + chunkOffset;
          // Each R2-backed row can await R2 body I/O; refresh still-unread inline rows before
          // materializing the next one so no stale inline snapshot survives that await.
          if (staleFromIndex !== undefined && rowIndex >= staleFromIndex) {
            if (hasInlineProjectionRow(pageRows.slice(staleFromIndex))) {
              pageRows = refreshPageRows(
                db,
                pageRows,
                staleFromIndex,
                budget,
                getMutationGeneration
              );
              chunk = pageRows.slice(chunkStart, chunkStart + chunkLength);
            }
            staleFromIndex = undefined;
          }
          let row = chunk[chunkOffset];
          if (getMutationGeneration !== undefined) {
            const currentGeneration = getMutationGeneration();
            if (row.selection_generation !== currentGeneration) {
              row = applySnapshotToRow(
                row,
                readItemSnapshotById(db, row.id, budget),
                currentGeneration
              );
              chunk[chunkOffset] = row;
              pageRows[rowIndex] = row;
            }
          }
          const storageIdentity = parsePersistedKiloSdkMessageStorageIdentity(row.item_id);
          if (!storageIdentity) {
            return { kind: 'invalid_data' };
          }
          const materialized = await readKiloSdkHistoryCandidateWithSnapshots(
            () => (row.missing ? undefined : snapshotFromProjectionRow(row)),
            () => readItemSnapshotById(db, row.id, budget),
            r2,
            budget,
            'message_scan',
            prefetch,
            {
              onR2Read: () => {
                staleFromIndex = rowIndex + 1;
              },
            }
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
            const outcome = resolveKiloSdkHistoryCandidateOutcome(
              materialized,
              'skip',
              'message_scan'
            );
            if (outcome.kind === 'skip') {
              if (
                materialized.kind === 'intrinsically_too_large' ||
                materialized.kind === 'body_missing'
              ) {
                const omittedRows = countOmittedKiloSdkMessageRows(
                  db,
                  row.item_id,
                  includePreviousLayout
                );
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
                const omittedRows = countOmittedKiloSdkMessageRows(
                  db,
                  row.item_id,
                  includePreviousLayout
                );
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
      } finally {
        await prefetch?.cancelUnconsumed();
      }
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
  budget: KiloSdkHistoryReadBudget,
  includePreviousLayout: PreviousPartLayoutChecker,
  getMutationGeneration?: () => number
): Promise<KiloSdkMessageInfoEnumeration | KiloSdkHistoryReadFailure> {
  const messages: MaterializedKiloSdkMessage[] = [];
  let omittedItemCount = 0;
  let lastMessageRowId = 0;
  for (;;) {
    let messageRows: PersistedMessagePageRow[] = db
      .select({
        id: ingestItems.id,
        item_id: ingestItems.item_id,
        item_data_r2_key: ingestItems.item_data_r2_key,
        inline_byte_length: inlineByteLengthProjection(),
        item_data: batchInlineItemDataProjection(budget, KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE),
      })
      .from(ingestItems)
      .where(unboundedMessagePageWhere(lastMessageRowId))
      .orderBy(ingestItems.id)
      .limit(KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE)
      .all()
      .map(row => ({ ...row, selection_generation: getMutationGeneration?.() ?? 0 }));
    if (messageRows.length === 0) break;
    let staleFromIndex: number | undefined;
    for (
      let chunkStart = 0;
      chunkStart < messageRows.length;
      chunkStart += R2_HYDRATION_PREFETCH_CONCURRENCY
    ) {
      const chunkLength = Math.min(
        R2_HYDRATION_PREFETCH_CONCURRENCY,
        messageRows.length - chunkStart
      );
      let chunk = messageRows.slice(chunkStart, chunkStart + chunkLength);
      const plan = collectR2PrefetchPlan(chunk, budget);
      const prefetch =
        plan.keys.length > 0 && budgetHasRoomForCandidate(budget)
          ? await createR2PrefetchWindow(r2, plan.keys, plan.maximumBytesByKey, budget)
          : undefined;
      if (prefetch !== undefined) {
        messageRows = refreshPageRows(db, messageRows, chunkStart, budget, getMutationGeneration);
        chunk = messageRows.slice(chunkStart, chunkStart + chunkLength);
        staleFromIndex = undefined;
      }
      try {
        for (let chunkOffset = 0; chunkOffset < chunk.length; chunkOffset += 1) {
          const rowIndex = chunkStart + chunkOffset;
          if (staleFromIndex !== undefined && rowIndex >= staleFromIndex) {
            if (hasInlineProjectionRow(messageRows.slice(staleFromIndex))) {
              messageRows = refreshPageRows(
                db,
                messageRows,
                staleFromIndex,
                budget,
                getMutationGeneration
              );
              chunk = messageRows.slice(chunkStart, chunkStart + chunkLength);
            }
            staleFromIndex = undefined;
          }
          let messageRowId = chunk[chunkOffset];
          if (getMutationGeneration !== undefined) {
            const currentGeneration = getMutationGeneration();
            if (messageRowId.selection_generation !== currentGeneration) {
              messageRowId = applySnapshotToRow(
                messageRowId,
                readItemSnapshotById(db, messageRowId.id, budget),
                currentGeneration
              );
              chunk[chunkOffset] = messageRowId;
              messageRows[rowIndex] = messageRowId;
            }
          }
          const storageIdentity = parsePersistedKiloSdkMessageStorageIdentity(messageRowId.item_id);
          if (!storageIdentity) {
            return { kind: 'invalid_data' };
          }
          const materialized = await readKiloSdkHistoryCandidateWithSnapshots(
            () => (messageRowId.missing ? undefined : snapshotFromProjectionRow(messageRowId)),
            () => readItemSnapshotById(db, messageRowId.id, budget),
            r2,
            budget,
            'message_scan',
            prefetch,
            {
              onR2Read: () => {
                staleFromIndex = rowIndex + 1;
              },
            }
          );
          const outcome = resolveKiloSdkHistoryCandidateOutcome(
            materialized,
            'fail',
            'message_scan'
          );
          if (outcome.kind !== 'skip' && outcome.kind !== 'value') {
            return outcome;
          }
          if (outcome.kind === 'value') {
            const identity = readMessageIdentity(outcome.value);
            if (!identity || identity.id !== storageIdentity.messageId) {
              return { kind: 'invalid_data' };
            }
            messages.push({ info: outcome.value, identity });
          } else if (materialized.kind === 'body_missing') {
            const omittedRows = countOmittedKiloSdkMessageRows(
              db,
              messageRowId.item_id,
              includePreviousLayout
            );
            if (omittedRows.kind === 'invalid_data') {
              return omittedRows;
            }
            omittedItemCount += omittedRows.count;
          }
          lastMessageRowId = messageRowId.id;
        }
      } finally {
        await prefetch?.cancelUnconsumed();
      }
    }
    if (messageRows.length < KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE) break;
  }
  messages.sort(compareKiloSdkMessageInfo).reverse();
  return { pageNewestFirst: messages, nextCursor: null, omittedItemCount };
}

type KiloSdkMessagePartRowCount = { kind: 'count'; count: number } | KiloSdkInvalidData;

type PersistedKiloSdkPartStorageIdentity = {
  messageId: string;
  partId: string;
};

/**
 * Parses one direct part row item id (`part/<messageId>/<partId>` or the legacy
 * `<messageId>/<partId>`) for `expectedMessageId` through the shared persisted
 * part identity contract, including native part-to-message ownership.
 */
function parsePersistedKiloSdkPartStorageIdentity(
  itemId: string,
  expectedMessageId: string
): PersistedKiloSdkPartStorageIdentity | null {
  const identity = parsePartItemIdentity(itemId);
  if (identity === null || identity.messageId !== expectedMessageId) return null;
  const parsed = persistedSdkPartIdentitySchema.safeParse({
    id: identity.partId,
    messageID: identity.messageId,
  });
  return parsed.success ? { messageId: parsed.data.messageID, partId: parsed.data.id } : null;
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
  includePreviousLayout: PreviousPartLayoutChecker,
  afterRowId = 0
): KiloSdkMessagePartRowCount {
  if (!messageIdSchema.safeParse(messageId).success) return { kind: 'invalid_data' };
  let count = 0;
  for (const row of streamMessagePartRows<PartStorageRow>({
    messageId,
    order: 'row-id',
    batchSize: KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE,
    includePreviousLayout: includePreviousLayout(messageId),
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
    if (!parsePersistedKiloSdkPartStorageIdentity(row.item_id, messageId)) {
      return { kind: 'invalid_data' };
    }
    count += 1;
  }
  return { kind: 'count', count };
}

function countKiloSdkMessagePartRows(
  db: DrizzleSqliteDODatabase,
  identity: KiloSdkMessagesCursor,
  includePreviousLayout: PreviousPartLayoutChecker,
  afterRowId = 0
): KiloSdkMessagePartRowCount {
  return countKiloSdkMessagePartRowsByMessageId(db, identity.id, includePreviousLayout, afterRowId);
}

function countOmittedKiloSdkMessageRows(
  db: DrizzleSqliteDODatabase,
  messageItemId: string,
  includePreviousLayout: PreviousPartLayoutChecker
): KiloSdkMessagePartRowCount {
  const storageIdentity = parsePersistedKiloSdkMessageStorageIdentity(messageItemId);
  if (!storageIdentity) return { kind: 'invalid_data' };
  const parts = countKiloSdkMessagePartRowsByMessageId(
    db,
    storageIdentity.messageId,
    includePreviousLayout
  );
  return parts.kind === 'invalid_data' ? parts : { kind: 'count', count: 1 + parts.count };
}

type PartStorageRow = { id: number; ingested_at: number | null; item_id: string };

type PartHydrationRow = PartStorageRow &
  ItemProjectionFields & {
    selection_generation: number;
    fetchSequence: number;
  };

type PartLayoutSource = {
  layout: 'current' | 'previous';
  range: ReturnType<typeof getPartItemIdentityRange>;
  buffer: PartHydrationRow[];
  after: { id: number } | undefined;
  done: boolean;
};

type PartRowSource = {
  layoutSources: PartLayoutSource[];
  buffered: PartHydrationRow[];
  fromLookahead: boolean;
  selectionGeneration?: number;
  nextFetchSequence: number;
  prefetchAwaitBoundary: number | undefined;
};

function createPartRowSource(
  identity: KiloSdkMessagesCursor,
  includePreviousLayout: PreviousPartLayoutChecker
): PartRowSource {
  const ranges =
    includePreviousLayout(identity.id) || previousPartLayoutOverlapsPartPrefix(identity.id)
      ? getPartItemIdentityRanges(identity.id)
      : [getPartItemIdentityRange(identity.id)];
  return {
    layoutSources: ranges.map((range, index) => ({
      layout: index === 0 ? 'current' : 'previous',
      range,
      buffer: [],
      after: undefined,
      done: false,
    })),
    buffered: [],
    fromLookahead: false,
    nextFetchSequence: 0,
    prefetchAwaitBoundary: undefined,
  };
}

function nextPartRowFromLayouts(
  db: DrizzleSqliteDODatabase,
  source: PartRowSource,
  budget: KiloSdkHistoryReadBudget,
  getMutationGeneration?: () => number
): PartHydrationRow | undefined {
  for (;;) {
    for (const layoutSource of source.layoutSources) {
      while (!layoutSource.done && layoutSource.buffer.length === 0) {
        const page = db
          .select({
            id: ingestItems.id,
            item_id: ingestItems.item_id,
            ingested_at: ingestItems.ingested_at,
            item_data_r2_key: ingestItems.item_data_r2_key,
            inline_byte_length: inlineByteLengthProjection(),
            item_data: batchInlineItemDataProjection(budget, PART_HYDRATION_MAX_PROJECTED_ROWS),
          })
          .from(ingestItems)
          .where(
            and(
              eq(ingestItems.item_type, 'part'),
              gte(ingestItems.item_id, layoutSource.range.start),
              lt(ingestItems.item_id, layoutSource.range.end),
              layoutSource.after ? gt(ingestItems.id, layoutSource.after.id) : undefined
            )
          )
          .orderBy(ingestItems.id)
          .limit(KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE)
          .all();
        const generation = getMutationGeneration?.() ?? 0;
        const fetchSequence = source.nextFetchSequence;
        source.nextFetchSequence += 1;
        layoutSource.buffer = page
          .filter(row => {
            const parsed = parsePartItemIdentity(row.item_id);
            return parsed === null || parsed.layout === layoutSource.layout;
          })
          .map(row => ({ ...row, selection_generation: generation, fetchSequence }));
        const lastRow = page[page.length - 1];
        if (lastRow !== undefined) layoutSource.after = lastRow;
        layoutSource.done = page.length < KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE;
      }
    }

    let next: PartHydrationRow | undefined;
    let nextSource: PartLayoutSource | undefined;
    for (const layoutSource of source.layoutSources) {
      const head = layoutSource.buffer[0];
      if (head === undefined) continue;
      if (next === undefined || head.id < next.id) {
        next = head;
        nextSource = layoutSource;
      }
    }
    if (next !== undefined && nextSource !== undefined) {
      nextSource.buffer.shift();
      return next;
    }
    if (
      source.layoutSources.every(
        layoutSource => layoutSource.done && layoutSource.buffer.length === 0
      )
    ) {
      return;
    }
  }
}

function nextPartRowFromSource(
  db: DrizzleSqliteDODatabase,
  source: PartRowSource,
  budget: KiloSdkHistoryReadBudget,
  getMutationGeneration?: () => number
): PartHydrationRow | undefined {
  const buffered = source.buffered.shift();
  if (buffered !== undefined) return buffered;
  return nextPartRowFromLayouts(db, source, budget, getMutationGeneration);
}

function pendingPartSourceRows(source: PartRowSource): PartHydrationRow[] {
  return [...source.buffered, ...source.layoutSources.flatMap(layoutSource => layoutSource.buffer)];
}

function refreshPendingPartRows(
  db: DrizzleSqliteDODatabase,
  chunkRows: PartHydrationRow[],
  startIndex: number,
  source: PartRowSource,
  budget: KiloSdkHistoryReadBudget,
  generation?: number
): void {
  const chunkPending = chunkRows.slice(startIndex);
  const sourcePending = pendingPartSourceRows(source);
  const pending = [...chunkPending, ...sourcePending];
  if (pending.length === 0) return;
  const byId = loadFreshProjectedRows(
    db,
    pending.map(row => row.id),
    budget
  );
  const refresh = (row: PartHydrationRow): PartHydrationRow => {
    const updated = applyRefreshedRow(row, byId.get(row.id), generation);
    updated.fetchSequence = source.nextFetchSequence;
    return updated;
  };
  for (let index = startIndex; index < chunkRows.length; index += 1) {
    chunkRows[index] = refresh(chunkRows[index]);
  }
  source.buffered = source.buffered.map(refresh);
  for (const layoutSource of source.layoutSources) {
    layoutSource.buffer = layoutSource.buffer.map(refresh);
  }
}

function partSourceHasInlineRows(
  source: PartRowSource,
  chunkRows: PartHydrationRow[],
  startIndex: number
): boolean {
  return hasInlineProjectionRow([...chunkRows.slice(startIndex), ...pendingPartSourceRows(source)]);
}

async function hydrateKiloSdkMessageParts(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  identity: KiloSdkMessagesCursor,
  oversizedItemPolicy: KiloSdkOversizedItemPolicy,
  includePreviousLayout: PreviousPartLayoutChecker,
  prefetch?: R2PrefetchWindow,
  options?: { source?: PartRowSource; mutationGeneration?: () => number }
): Promise<
  | {
      parts: Array<Record<string, unknown>>;
      omittedItemCount: number;
      aggregateBudgetExhausted: boolean;
      sawR2Parts: boolean;
    }
  | KiloSdkHistoryReadFailure
> {
  const parts: Array<Record<string, unknown>> = [];
  let omittedItemCount = 0;
  let sawR2Parts = false;
  const mutationGeneration = options?.mutationGeneration;
  let source = options?.source ?? createPartRowSource(identity, includePreviousLayout);
  if (
    source.fromLookahead &&
    (mutationGeneration === undefined || source.selectionGeneration !== mutationGeneration())
  ) {
    // A write interleaved with lookahead prefetch: restart the message's part read so
    // inserted, removed, or replaced rows are reflected in the hydrated page.
    source = createPartRowSource(identity, includePreviousLayout);
  }
  let buffersStale = false;
  for (;;) {
    if (buffersStale) {
      if (partSourceHasInlineRows(source, [], 0)) {
        refreshPendingPartRows(db, [], 0, source, budget, mutationGeneration?.());
      }
      buffersStale = false;
    }
    const chunk: PartHydrationRow[] = [];
    let r2RowCount = 0;
    while (chunk.length < KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE) {
      const next = nextPartRowFromSource(db, source, budget, mutationGeneration);
      if (next === undefined) break;
      chunk.push(next);
      if (next.item_data_r2_key !== null) {
        r2RowCount += 1;
        if (r2RowCount >= R2_HYDRATION_PREFETCH_CONCURRENCY) break;
      }
    }
    if (chunk.length === 0) break;
    const prefetchAwaitBoundary = source.prefetchAwaitBoundary;
    if (
      prefetchAwaitBoundary !== undefined &&
      chunk.some(row => row.fetchSequence < prefetchAwaitBoundary && row.item_data_r2_key === null)
    ) {
      refreshPendingPartRows(db, chunk, 0, source, budget, mutationGeneration?.());
    }
    const plan = collectR2PrefetchPlan(chunk, budget, prefetch);
    const localPrefetch =
      plan.keys.length > 0 && budgetHasRoomForCandidate(budget)
        ? await createR2PrefetchWindow(r2, plan.keys, plan.maximumBytesByKey, budget)
        : undefined;
    // Chunk rows and buffered rows were projected before this await, so a concurrent DO
    // write may have replaced them; refresh them in batched queries.
    let chunkStaleFrom: number | undefined;
    if (localPrefetch !== undefined) {
      if (partSourceHasInlineRows(source, chunk, 0)) {
        refreshPendingPartRows(db, chunk, 0, source, budget, mutationGeneration?.());
      }
      buffersStale = false;
    }
    const chunkPrefetch: R2PrefetchLookup | undefined =
      prefetch !== undefined || localPrefetch !== undefined
        ? {
            has: key => prefetch?.has(key) === true || localPrefetch?.has(key) === true,
            take: key => prefetch?.take(key) ?? localPrefetch?.take(key),
            peek: key => prefetch?.peek?.(key) ?? localPrefetch?.peek?.(key),
          }
        : undefined;
    try {
      for (let chunkIndex = 0; chunkIndex < chunk.length; chunkIndex += 1) {
        if (chunkStaleFrom !== undefined && chunkIndex >= chunkStaleFrom) {
          if (partSourceHasInlineRows(source, chunk, chunkStaleFrom)) {
            refreshPendingPartRows(
              db,
              chunk,
              chunkStaleFrom,
              source,
              budget,
              mutationGeneration?.()
            );
          }
          chunkStaleFrom = undefined;
          buffersStale = false;
        }
        let partRowId = chunk[chunkIndex];
        if (mutationGeneration !== undefined) {
          const currentGeneration = mutationGeneration();
          if (partRowId.selection_generation !== currentGeneration) {
            partRowId = applySnapshotToRow(
              partRowId,
              readItemSnapshotById(db, partRowId.id, budget),
              currentGeneration
            );
            chunk[chunkIndex] = partRowId;
          }
        }
        const storageIdentity = parsePersistedKiloSdkPartStorageIdentity(
          partRowId.item_id,
          identity.id
        );
        if (!storageIdentity) {
          return { kind: 'invalid_data' };
        }
        if (!partRowId.missing && partRowId.item_data_r2_key !== null) sawR2Parts = true;
        const materialized = await readKiloSdkHistoryCandidateWithSnapshots(
          () => (partRowId.missing ? undefined : snapshotFromProjectionRow(partRowId)),
          () => readItemSnapshotById(db, partRowId.id, budget),
          r2,
          budget,
          'page_parts',
          chunkPrefetch,
          {
            onR2Read: () => {
              chunkStaleFrom = chunkIndex + 1;
              buffersStale = true;
            },
          }
        );
        if (materialized.kind === 'too_large') {
          if (oversizedItemPolicy === 'fail') return materialized;
          const remainingParts = countKiloSdkMessagePartRows(
            db,
            identity,
            includePreviousLayout,
            partRowId.id
          );
          if (remainingParts.kind === 'invalid_data') {
            return remainingParts;
          }
          return {
            parts: parts.sort(compareKiloSdkPart),
            omittedItemCount: omittedItemCount + 1 + remainingParts.count,
            aggregateBudgetExhausted: true,
            sawR2Parts,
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
    } finally {
      await localPrefetch?.cancelUnconsumed();
    }
  }
  parts.sort(compareKiloSdkPart);
  return { parts, omittedItemCount, aggregateBudgetExhausted: false, sawR2Parts };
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
  left: Pick<ItemDataInput, 'item_data' | 'item_data_r2_key'> | undefined,
  right: Pick<ItemDataInput, 'item_data' | 'item_data_r2_key'> | undefined
): boolean {
  return left?.item_data === right?.item_data && left?.item_data_r2_key === right?.item_data_r2_key;
}

type R2HeadValue = R2Object | null;
type R2GetValue = R2ObjectBody | R2Object | null;
type R2PrefetchSettled<T> = { kind: 'value'; value: T } | { kind: 'error'; error: unknown };

type R2PrefetchEntry = {
  head: R2PrefetchSettled<R2HeadValue>;
  get?: R2PrefetchSettled<R2GetValue>;
};

type R2PrefetchLookup = {
  has(key: string): boolean;
  take(key: string): R2PrefetchEntry | undefined;
  peek?(key: string): R2PrefetchEntry | undefined;
};

type R2PrefetchWindow = R2PrefetchLookup & {
  cancelUnconsumed(): Promise<void>;
};

type R2PrefetchPlan = {
  keys: string[];
  maximumBytesByKey: Map<string, number>;
};

async function settleR2Call<T>(call: () => Promise<T>): Promise<R2PrefetchSettled<T>> {
  try {
    return { kind: 'value', value: await call() };
  } catch (error) {
    return { kind: 'error', error };
  }
}

async function cancelR2PrefetchEntry(entry: R2PrefetchEntry | undefined): Promise<void> {
  if (entry === undefined || entry.get?.kind !== 'value') return;
  const object = entry.get.value;
  if (!object || !('body' in object)) return;
  const body = object.body;
  if (typeof body?.cancel !== 'function') return;
  await body.cancel().catch(() => undefined);
}

/**
 * Prefetches one bounded wave: metadata for every key concurrently, then bodies
 * only for keys that can still fit the remaining read budget. Each result is
 * tagged so a later key's rejection never escapes before sequential hydration
 * reaches that key, and unconsumed bodies are cancelled when the wave ends.
 */
async function createR2PrefetchWindow(
  r2: R2Bucket,
  keys: Iterable<string>,
  maximumBytesByKey: ReadonlyMap<string, number>,
  budget: KiloSdkHistoryReadBudget
): Promise<R2PrefetchWindow> {
  const uniqueKeys = [...new Set(keys)].slice(0, R2_HYDRATION_PREFETCH_CONCURRENCY);
  const settledHeads = await Promise.all(
    uniqueKeys.map(async key => ({
      key,
      head: await settleR2Call(() => r2.head(key)),
    }))
  );
  // Gate bodies cumulatively in sequential order so a wave cannot spend the same budget
  // slice on more than one object.
  let remainingBytes = budget.maximumBytes - budget.consumedBytes;
  let admittedBodyBytes = 0;
  const getKeys: string[] = [];
  for (const { key, head } of settledHeads) {
    if (head.kind !== 'value' || !head.value) continue;
    const plannedMaximumBytes = maximumBytesByKey.get(key);
    if (plannedMaximumBytes === undefined) continue;
    const effectiveBound = Math.min(
      remainingBytes - KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES,
      plannedMaximumBytes - admittedBodyBytes
    );
    if (head.value.size > effectiveBound) continue;
    getKeys.push(key);
    admittedBodyBytes += head.value.size;
    remainingBytes = Math.max(
      0,
      remainingBytes - head.value.size - KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES
    );
  }
  const settledGets = await Promise.all(
    getKeys.map(async key => ({
      key,
      get: await settleR2Call(() => r2.get(key)),
    }))
  );
  const getByKey = new Map(settledGets.map(entry => [entry.key, entry.get]));
  const pending = new Map(
    settledHeads.map(({ key, head }) => {
      const get = getByKey.get(key);
      const entry: R2PrefetchEntry = get === undefined ? { head } : { head, get };
      return [key, entry];
    })
  );
  return {
    has: key => pending.has(key),
    peek: key => pending.get(key),
    take: key => {
      const entry = pending.get(key);
      if (entry === undefined) return undefined;
      pending.delete(key);
      return entry;
    },
    cancelUnconsumed: async () => {
      const entries = [...pending.values()];
      pending.clear();
      await Promise.all(entries.map(cancelR2PrefetchEntry));
    },
  };
}

type LatestPrefetchCandidate = { key: string; maximumBytes: number };

/**
 * Prefetches a bounded wave for the latest-assistant reader without the history
 * candidate overhead. Heads are fetched concurrently, bodies are gated in wave
 * order against each candidate's remaining source-byte allowance, and every
 * result is tagged so later rejections stay deferred until their row is applied.
 */
async function createLatestR2PrefetchWindow(
  r2: R2Bucket,
  candidates: LatestPrefetchCandidate[]
): Promise<R2PrefetchWindow> {
  const unique: LatestPrefetchCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    unique.push(candidate);
  }
  const settledHeads = await Promise.all(
    unique.map(async candidate => ({
      candidate,
      head: await settleR2Call(() => r2.head(candidate.key)),
    }))
  );
  let admittedBodyBytes = 0;
  const getKeys: string[] = [];
  for (const { candidate, head } of settledHeads) {
    if (head.kind !== 'value' || !head.value) continue;
    const effectiveBound = candidate.maximumBytes - admittedBodyBytes;
    if (head.value.size > effectiveBound) continue;
    getKeys.push(candidate.key);
    admittedBodyBytes += head.value.size;
  }
  const settledGets = await Promise.all(
    getKeys.map(async key => ({
      key,
      get: await settleR2Call(() => r2.get(key)),
    }))
  );
  const getByKey = new Map(settledGets.map(entry => [entry.key, entry.get]));
  const pending = new Map(
    settledHeads.map(({ candidate, head }) => {
      const get = getByKey.get(candidate.key);
      const entry: R2PrefetchEntry = get === undefined ? { head } : { head, get };
      return [candidate.key, entry];
    })
  );
  return {
    has: key => pending.has(key),
    peek: key => pending.get(key),
    take: key => {
      const entry = pending.get(key);
      if (entry === undefined) return undefined;
      pending.delete(key);
      return entry;
    },
    cancelUnconsumed: async () => {
      const entries = [...pending.values()];
      pending.clear();
      await Promise.all(entries.map(cancelR2PrefetchEntry));
    },
  };
}

/**
 * Builds a prefetch plan for rows in processing order. Every preceding row pays
 * candidate overhead before the key is read, so a head larger than the remaining
 * budget can never be consumed and its body is not fetched.
 */
function collectR2PrefetchPlan(
  rows: Iterable<{ item_data_r2_key: string | null }>,
  budget: KiloSdkHistoryReadBudget,
  alreadyPrefetched?: R2PrefetchLookup
): R2PrefetchPlan {
  const keys: string[] = [];
  const maximumBytesByKey = new Map<string, number>();
  let remainingUpperBound = budget.maximumBytes - budget.consumedBytes;
  for (const row of rows) {
    remainingUpperBound -= KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES;
    const key = row.item_data_r2_key;
    if (key === null || maximumBytesByKey.has(key) || alreadyPrefetched?.has(key) === true) {
      continue;
    }
    maximumBytesByKey.set(key, Math.max(0, remainingUpperBound));
    keys.push(key);
    if (keys.length >= R2_HYDRATION_PREFETCH_CONCURRENCY) break;
  }
  return { keys, maximumBytesByKey };
}

function budgetHasRoomForCandidate(budget: KiloSdkHistoryReadBudget): boolean {
  return budget.consumedBytes + KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES <= budget.maximumBytes;
}

function collectUpcomingPartRowSources(
  db: DrizzleSqliteDODatabase,
  messages: MaterializedKiloSdkMessage[],
  startIndex: number,
  includePreviousLayout: PreviousPartLayoutChecker,
  budget: KiloSdkHistoryReadBudget,
  getMutationGeneration?: () => number
): { endIndex: number; sources: Map<number, PartRowSource>; plan: R2PrefetchPlan } {
  const keys: string[] = [];
  const maximumBytesByKey = new Map<string, number>();
  const sources = new Map<number, PartRowSource>();
  let remainingUpperBound = budget.maximumBytes - budget.consumedBytes;
  let index = startIndex;
  while (
    index < messages.length &&
    index - startIndex < R2_HYDRATION_PREFETCH_CONCURRENCY &&
    keys.length < R2_HYDRATION_PREFETCH_CONCURRENCY
  ) {
    const messageIndex = index;
    const message = messages[index];
    index += 1;
    const source = createPartRowSource(message.identity, includePreviousLayout);
    source.fromLookahead = true;
    source.selectionGeneration = getMutationGeneration?.() ?? 0;
    sources.set(messageIndex, source);
    // Peek at most one bounded hydration window per message so the rows needed for
    // prefetch planning are retained and reused by hydration instead of rescanned.
    while (
      source.buffered.length < KILO_SDK_HISTORY_ENUMERATION_BATCH_SIZE &&
      keys.length < R2_HYDRATION_PREFETCH_CONCURRENCY
    ) {
      const next = nextPartRowFromLayouts(db, source, budget, getMutationGeneration);
      if (next === undefined) break;
      source.buffered.push(next);
      remainingUpperBound -= KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES;
      const key = next.item_data_r2_key;
      if (key === null) continue;
      if (maximumBytesByKey.has(key)) continue;
      maximumBytesByKey.set(key, Math.max(0, remainingUpperBound));
      keys.push(key);
    }
  }
  return { endIndex: index, sources, plan: { keys, maximumBytesByKey } };
}

async function readBoundedItemText(
  ref: ItemDataInput,
  r2: R2Bucket,
  maximumBytes: number,
  prefetch?: R2PrefetchLookup,
  knownInlineByteLength?: number
): Promise<BoundedItemTextRead> {
  if (!ref.item_data_r2_key) {
    if (ref.item_data === null) {
      return { kind: 'too_large', byteLength: ref.inline_byte_length ?? 0 };
    }
    const byteLength =
      knownInlineByteLength ?? ref.inline_byte_length ?? utf8ByteLength(ref.item_data);
    if (byteLength > maximumBytes) {
      return { kind: 'too_large', byteLength };
    }
    return { kind: 'text', text: ref.item_data, byteLength };
  }

  const key = ref.item_data_r2_key;
  const prefetched = prefetch?.take(key);
  if (prefetched !== undefined) {
    if (prefetched.head.kind === 'error') {
      await cancelR2PrefetchEntry(prefetched);
      throw prefetched.head.error;
    }
    const metadata = prefetched.head.value;
    if (!metadata) {
      await cancelR2PrefetchEntry(prefetched);
      return { kind: 'r2_missing' };
    }
    if (metadata.size > maximumBytes) {
      await cancelR2PrefetchEntry(prefetched);
      return { kind: 'too_large', byteLength: metadata.size };
    }
  }

  let object: R2GetValue;
  if (prefetched === undefined || prefetched.get === undefined) {
    object = await r2.get(key);
  } else if (prefetched.get.kind === 'error') {
    throw prefetched.get.error;
  } else {
    object = prefetched.get.value;
  }
  if (!object || !('body' in object)) {
    return { kind: 'r2_missing' };
  }
  if (object.size > maximumBytes) {
    await object.body.cancel().catch(() => undefined);
    return { kind: 'too_large', byteLength: object.size };
  }

  const text = await object.text();
  const byteLength = utf8ByteLength(text);
  if (byteLength > maximumBytes) {
    return { kind: 'too_large', byteLength };
  }
  return { kind: 'text', text, byteLength };
}

async function readBoundedItemData(
  ref: ItemDataInput,
  r2: R2Bucket,
  maximumBytes: number,
  prefetch?: R2PrefetchLookup
): Promise<BoundedItemRead> {
  const result = await readBoundedItemText(ref, r2, maximumBytes, prefetch);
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

export type StoredSessionDiffRead = SessionDiffRead | { kind: 'missing' };

export function personalDiffVersion(
  ingestedAt: number,
  body: string,
  r2Key: string | null | undefined
): Promise<string> {
  return sha256Hex(r2Key ? `r2\n${ingestedAt}\n${r2Key}` : `${ingestedAt}\n${body}`);
}

async function readDiffReference(
  ref: ItemDataRef,
  r2: R2Bucket,
  knownInlineByteLength?: number
): Promise<SessionDiffRead | null> {
  const result = await readBoundedItemText(
    ref,
    r2,
    MAX_SESSION_DIFF_READ_BYTES,
    undefined,
    knownInlineByteLength
  );
  if (result.kind === 'r2_missing') return null;
  if (result.kind === 'too_large')
    return { kind: 'too_large', maximumBytes: MAX_SESSION_DIFF_READ_BYTES };
  const files = parseSessionDiffFiles(result.text);
  return files ? { kind: 'value', files } : { kind: 'invalid_data' };
}

export async function readProvenPersonalDiff(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket,
  provenVersion: string,
  cache?: PersonalDiffVerificationCache
): Promise<StoredSessionDiffRead | null> {
  const row = db
    .select({
      item_data: ingestItems.item_data,
      item_data_r2_key: ingestItems.item_data_r2_key,
      ingestedAt: ingestItems.ingested_at,
    })
    .from(ingestItems)
    .where(eq(ingestItems.item_id, 'session_diff'))
    .get();
  if (!row || row.ingestedAt === null) {
    return null;
  }
  const inlineCacheByteLength = cache?.getByteLength(row, row.ingestedAt, provenVersion);
  if (inlineCacheByteLength !== undefined) {
    return (await readDiffReference(row, r2, inlineCacheByteLength)) ?? { kind: 'missing' };
  }
  const verificationEpoch = cache?.currentEpoch();
  if (
    (await personalDiffVersion(row.ingestedAt, row.item_data, row.item_data_r2_key)) !==
    provenVersion
  ) {
    return null;
  }
  const inlineByteLength =
    row.item_data_r2_key === null ? utf8ByteLength(row.item_data) : undefined;
  if (
    cache !== undefined &&
    verificationEpoch !== undefined &&
    inlineByteLength !== undefined &&
    inlineByteLength <= PERSONAL_DIFF_VERIFICATION_CACHE_MAX_BYTES &&
    inlineByteLength <= MAX_SESSION_DIFF_READ_BYTES
  ) {
    // The epoch check rejects an in-flight verification whose diff was invalidated while hashing.
    cache.setVerifiedInline(
      row.item_data,
      row.ingestedAt,
      provenVersion,
      inlineByteLength,
      verificationEpoch
    );
  }
  return (await readDiffReference(row, r2, inlineByteLength)) ?? { kind: 'missing' };
}

/**
 * Read the cumulative `session_diff` singleton (inline or R2-backed). A
 * session that never emitted a diff reads as an empty file list. A missing R2
 * object is retried once against the current row, because a newer diff can
 * replace the row (and its R2 object) between the select and the read; the
 * same unchanged row means the object is permanently gone.
 */
export async function readSessionDiff(
  db: DrizzleSqliteDODatabase,
  r2: R2Bucket
): Promise<StoredSessionDiffRead> {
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
    if (isSameItemReference(ref, current)) return { kind: 'missing' };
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

async function readKiloSdkHistoryCandidateWithSnapshots(
  getInitial: () => ItemDataSnapshot | undefined,
  getFresh: () => ItemDataSnapshot | undefined,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase,
  prefetch?: R2PrefetchLookup,
  options?: { onR2Read?: () => void }
): Promise<KiloSdkHistoryCandidateRead> {
  if (budget.consumedBytes + KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES > budget.maximumBytes) {
    return { kind: 'too_large', maximumBytes: budget.maximumBytes, phase };
  }
  budget.consumedBytes += KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES;
  let item = getInitial();
  if (!item) {
    return { kind: 'missing' };
  }
  if (inlineSnapshotNeedsRefresh(item, budget)) {
    const refreshed = getFresh();
    if (!refreshed) {
      return { kind: 'missing' };
    }
    item = refreshed;
  }
  const readSnapshot = (snapshot: ItemDataSnapshot) => {
    // An R2-backed snapshot awaits external I/O, so callers must refresh any cached rows that
    // were projected before that await.
    if (snapshot.item_data_r2_key !== null) options?.onR2Read?.();
    return readKiloSdkHistoryItemSnapshot(snapshot, r2, budget, phase, prefetch);
  };
  const materialized = await readSnapshot(item);
  if (materialized.kind !== 'retryable_failure') {
    return materialized;
  }

  const current = getFresh();
  if (!current) {
    return materialized;
  }
  if (isSameItemReference(item, current)) {
    return { kind: 'body_missing' };
  }
  return readSnapshot(current);
}

export async function readKiloSdkHistoryCandidate(
  rowId: number,
  resolveItem: (rowId: number) => ItemDataRef | undefined,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase,
  prefetch?: R2PrefetchLookup,
  options?: { selectedItem?: SelectedHistoryItem; mutationGeneration?: () => number }
): Promise<KiloSdkHistoryCandidateRead> {
  const selectedItem = options?.selectedItem;
  const mutationGeneration = options?.mutationGeneration;
  let selectedItemUsable = selectedItem !== undefined;
  const selectedPrefetchMissingOrFailed = (): boolean => {
    const key = selectedItem?.item.item_data_r2_key;
    if (key === undefined || key === null) return false;
    const entry = prefetch?.peek?.(key);
    return (
      entry?.head.kind === 'error' || (entry?.head.kind === 'value' && entry.head.value === null)
    );
  };
  const resolveSnapshot = (): ItemDataSnapshot | undefined => {
    const ref = resolveItem(rowId);
    return ref ? snapshotFromItemRef(ref) : undefined;
  };
  const getInitial = (): ItemDataSnapshot | undefined => {
    if (
      selectedItemUsable &&
      selectedItem !== undefined &&
      mutationGeneration !== undefined &&
      mutationGeneration() === selectedItem.generation &&
      !selectedPrefetchMissingOrFailed()
    ) {
      return snapshotFromItemRef(selectedItem.item);
    }
    selectedItemUsable = false;
    return resolveSnapshot();
  };
  return readKiloSdkHistoryCandidateWithSnapshots(
    getInitial,
    resolveSnapshot,
    r2,
    budget,
    phase,
    prefetch
  );
}

async function readKiloSdkHistoryItemSnapshot(
  snapshot: ItemDataSnapshot,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase,
  prefetch?: R2PrefetchLookup
): Promise<
  | { kind: 'value'; value: Record<string, unknown> }
  | KiloSdkIntrinsicallyTooLarge
  | KiloSdkInvalidData
  | KiloSdkHistoryTooLarge
  | KiloSdkHistoryRetryableFailure
> {
  const materialized = await readBoundedItemData(
    snapshot,
    r2,
    budget.maximumBytes - budget.consumedBytes,
    prefetch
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

export async function readKiloSdkHistoryItem(
  ref: ItemDataRef,
  r2: R2Bucket,
  budget: KiloSdkHistoryReadBudget,
  phase: KiloSdkHistoryReadPhase,
  prefetch?: R2PrefetchLookup
): Promise<
  | { kind: 'value'; value: Record<string, unknown> }
  | KiloSdkIntrinsicallyTooLarge
  | KiloSdkInvalidData
  | KiloSdkHistoryTooLarge
  | KiloSdkHistoryRetryableFailure
> {
  return readKiloSdkHistoryItemSnapshot(snapshotFromItemRef(ref), r2, budget, phase, prefetch);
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
  const parsed = persistedSdkPartIdentitySchema.safeParse(part);
  return parsed.success ? { partId: parsed.data.id, messageId: parsed.data.messageID } : null;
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
