import { Buffer } from 'node:buffer';
import { and, asc, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { projectKilocodeEventForDisplay } from '../../shared/tool-display-projection.js';
import {
  EVENT_TEXT_CHUNKS_PRESENT_KEY,
  overlayStoredTextChunks,
  type EventTextChunkRow,
} from './event-queries.js';
import type { SessionMessage } from './messages.js';
import { PART_TEXT_FLUSH_MS } from './part-text-buffer.js';
import { events } from './sqlite-schema.js';

/**
 * The `/v1` chat event feed: a long-poll read of the Session DO's materialized entity log,
 * ordered by `mutation_cursor`. An entity row takes a new cursor on each update, so a row can
 * appear again in a later page with its newer state.
 *
 * The poll never enters the DO's serial mutation queue and never wakes compute. A waiter is
 * registered before awaiting, and a wake that races the synchronous read is detected instead of
 * being lost.
 */

export const CHAT_EVENT_PAGE_BYTES = 512 * 1024;
export const CHAT_EVENT_MAX_LIMIT = 500;
export const CHAT_EVENT_MAX_WAIT_MS = 25_000;
/** One chat has one owner, so this is also the per-principal cap. */
export const CHAT_EVENT_MAX_WAITERS = 8;
/**
 * A live text delta updates only the in-memory buffer. A waiter it wakes waits this long, so
 * one streaming turn rewrites its stored row about once per flush interval, not once per poll.
 */
export const CHAT_EVENT_DELTA_COALESCE_MS = PART_TEXT_FLUSH_MS;
export const CHAT_EVENT_EPOCH_KEY = 'chat_event_feed_epoch';

export const chatFeedStatusSchema = z.enum(['idle', 'running', 'needs_input']);
export type ChatFeedStatus = z.infer<typeof chatFeedStatusSchema>;
/**
 * An opaque cursor. `prunedThrough` is the watermark the cursor was issued against, so a later
 * prune that crosses it is distinguishable from retained durable rows below the watermark.
 */
export type ChatFeedCursor = {
  mutationCursor: number;
  prunedThrough: number;
  epoch: string;
};
export const chatEventItemSchema = z.strictObject({
  entityId: z.string().nullable(),
  type: z.string(),
  timestamp: z.string(),
  data: z.unknown(),
});
export type ChatEventItem = z.infer<typeof chatEventItemSchema>;
export type ChatEventPage = {
  type: 'page';
  items: ChatEventItem[];
  cursor: ChatFeedCursor;
  cursorExpired: boolean;
  hasMore: boolean;
  chatStatus: ChatFeedStatus;
};
export type ChatEventPollResult = ChatEventPage | { type: 'not-found' };

/**
 * `changed`: stored rows or the chat status changed, so read again now. `delta`: a live-only
 * update, such as streamed text that is still in the buffer. `deleted`: the chat is gone.
 */
export type ChatFeedWake = 'changed' | 'delta' | 'deleted';
type WaitOutcome = ChatFeedWake | 'timeout' | 'evicted';

type Waiter = {
  acceptsDelta: boolean;
  coalescing: boolean;
  deadline: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  settle: (outcome: WaitOutcome) => void;
};

/**
 * In-memory waiters of one chat. Each waiter has its own timer, cleared on every outcome. When
 * the cap is reached, the oldest waiter returns early so a new poll is never refused.
 */
export function createChatEventWaiters(options: {
  max: number;
  onEvict: (waiting: number) => void;
}) {
  const waiters = new Set<Waiter>();
  let wakeGeneration = 0;
  return {
    register(
      timeoutMs: number,
      acceptsDelta: boolean
    ): { promise: Promise<WaitOutcome>; cancel: () => void } {
      if (waiters.size >= options.max) {
        const oldest = waiters.values().next();
        if (!oldest.done) {
          oldest.value.settle('evicted');
          options.onEvict(waiters.size);
        }
      }
      let waiter: Waiter | undefined;
      const promise = new Promise<WaitOutcome>(resolve => {
        const current: Waiter = {
          acceptsDelta,
          coalescing: false,
          deadline: Date.now() + timeoutMs,
          timer: undefined,
          settle: outcome => {
            clearTimeout(current.timer);
            waiters.delete(current);
            resolve(outcome);
          },
        };
        waiter = current;
        waiters.add(current);
        current.timer = setTimeout(() => current.settle('timeout'), Math.max(0, timeoutMs));
      });
      return {
        promise,
        cancel: () => {
          if (waiter === undefined) return;
          clearTimeout(waiter.timer);
          waiters.delete(waiter);
        },
      };
    },
    wake(kind: ChatFeedWake): void {
      wakeGeneration += 1;
      for (const waiter of [...waiters]) {
        if (kind === 'delta') {
          if (!waiter.acceptsDelta || waiter.coalescing) continue;
          waiter.coalescing = true;
          clearTimeout(waiter.timer);
          const remaining = waiter.deadline - Date.now();
          if (remaining <= 0) {
            waiter.settle('delta');
            continue;
          }
          waiter.timer = setTimeout(
            () => waiter.settle('delta'),
            Math.min(CHAT_EVENT_DELTA_COALESCE_MS, remaining)
          );
          continue;
        }
        waiter.settle(kind);
      }
    },
    /** Increments on every wake, so a poll can detect a change that raced its read. */
    get generation(): number {
      return wakeGeneration;
    },
    get size(): number {
      return waiters.size;
    },
  };
}
export type ChatEventWaiters = ReturnType<typeof createChatEventWaiters>;

/** The feed epoch. A storage wipe removes it, so cursors from before the wipe expire. */
export function chatFeedEpoch(kv: Pick<DurableObjectStorage['kv'], 'get' | 'put'>): string {
  const stored = kv.get<unknown>(CHAT_EVENT_EPOCH_KEY);
  if (typeof stored === 'string' && stored.length > 0) return stored;
  const minted = crypto.randomUUID();
  kv.put(CHAT_EVENT_EPOCH_KEY, minted);
  return minted;
}

/** `needs_input` wins over `running`: the turn cannot continue until the owner answers. */
export function chatFeedStatus(
  messages: readonly Pick<SessionMessage, 'state'>[],
  pending: { questions: readonly unknown[]; permissions: readonly unknown[] } | undefined
): ChatFeedStatus {
  if (pending !== undefined && pending.questions.length + pending.permissions.length > 0)
    return 'needs_input';
  return messages.some(message => message.state === 'queued' || message.state === 'accepted')
    ? 'running'
    : 'idle';
}

/**
 * Where a poll starts. A cursor from another epoch, ahead of the log, or behind deleted rows
 * restarts the feed at the beginning of the current log. A cursor below the pruned watermark
 * is still valid when a retained row carries it: retention keeps durable entities whose
 * cursors can sit below the watermark, and a small page can end on one of them.
 */
export function resolveFeedStart(input: {
  cursor: ChatFeedCursor | null;
  epoch: string;
  updateCursor: number;
  prunedThrough: number;
  hasCursor: (cursor: number) => boolean;
}): { after: number; expired: boolean } {
  if (input.cursor === null) return { after: 0, expired: false };
  const { mutationCursor, epoch, prunedThrough: issuedAt } = input.cursor;
  if (epoch !== input.epoch || mutationCursor > Math.max(input.updateCursor, input.prunedThrough)) {
    return { after: 0, expired: true };
  }
  if (mutationCursor >= input.prunedThrough) return { after: mutationCursor, expired: false };
  // The cursor is below the current watermark. It is valid only when it was issued against
  // this same retained history and its row survived; a later prune crosses it.
  if (issuedAt !== input.prunedThrough || !input.hasCursor(mutationCursor)) {
    return { after: 0, expired: true };
  }
  return { after: mutationCursor, expired: false };
}

type FeedRow = {
  id?: number;
  entity_id: string | null;
  stream_event_type: string;
  payload: string;
  timestamp: number;
  mutation_cursor: number;
};

/**
 * One bounded page after `after`. Completed tool bodies use the same preview as stream replay;
 * the complete output is read through the tool ref. One row larger than the byte bound is
 * returned alone, so the feed always moves forward.
 */
export function readChatEventPage(
  db: DrizzleSqliteDODatabase,
  storage: Pick<DurableObjectStorage, 'sql'> & Partial<Pick<DurableObjectStorage, 'kv'>>,
  input: { after: number; limit: number; maxBytes: number }
): { items: ChatEventItem[]; lastCursor: number | null; hasMore: boolean } {
  const chunksPresent = storage.kv?.get<unknown>(EVENT_TEXT_CHUNKS_PRESENT_KEY) === true;
  const selection = {
    id: events.id,
    entity_id: events.entity_id,
    stream_event_type: events.stream_event_type,
    payload: events.payload,
    timestamp: events.timestamp,
    mutation_cursor: events.mutation_cursor,
  };
  const query = db
    .select(selection)
    .from(events)
    .where(
      chunksPresent
        ? and(
            gt(events.mutation_cursor, input.after),
            sql`NOT EXISTS (SELECT 1 FROM "event_text_chunks" WHERE "event_text_chunks"."event_id" = ${events.id})`
          )
        : gt(events.mutation_cursor, input.after)
    )
    .orderBy(asc(events.mutation_cursor))
    .limit(input.limit + 1)
    .toSQL();
  let rows: FeedRow[] = [...storage.sql.exec<FeedRow>(query.sql, ...query.params)];
  if (chunksPresent) {
    // Chunked rows are ordered by their latest chunk cursor, derived from
    // `event_text_chunks` so SQLite never scans the whole `events` table.
    const chunkedEventsQuery = `
      SELECT e."id" AS id, e."entity_id" AS entity_id,
             e."stream_event_type" AS stream_event_type, e."payload" AS payload,
             e."timestamp" AS timestamp, latest."cursor" AS mutation_cursor
      FROM (
        SELECT "event_id" AS event_id, max("mutation_cursor") AS cursor
        FROM "event_text_chunks" INDEXED BY idx_event_text_chunks_mutation_cursor
        WHERE "mutation_cursor" > ?
        GROUP BY "event_id"
        ORDER BY cursor
        LIMIT ?
      ) AS latest
      JOIN "events" AS e ON e."id" = latest."event_id"
      ORDER BY latest."cursor"
    `;
    const chunkedRows = [
      ...storage.sql.exec<FeedRow>(chunkedEventsQuery, input.after, input.limit + 1),
    ];
    if (chunkedRows.length > 0) {
      // Load chunk deltas only for the returned chunked rows.
      const chunkedChunksQuery = `
        SELECT c."id" AS id, c."event_id" AS event_id, c."delta" AS delta,
               c."timestamp" AS timestamp, c."mutation_cursor" AS mutation_cursor
        FROM (
          SELECT "event_id" AS event_id, max("mutation_cursor") AS cursor
          FROM "event_text_chunks" INDEXED BY idx_event_text_chunks_mutation_cursor
          WHERE "mutation_cursor" > ?
          GROUP BY "event_id"
          ORDER BY cursor
          LIMIT ?
        ) AS latest
        JOIN "event_text_chunks" AS c ON c."event_id" = latest."event_id"
        ORDER BY c."event_id", c."id"
      `;
      const chunksByEvent = new Map<number, EventTextChunkRow[]>();
      for (const chunk of storage.sql.exec<EventTextChunkRow>(
        chunkedChunksQuery,
        input.after,
        input.limit + 1
      )) {
        const list = chunksByEvent.get(chunk.event_id);
        if (list === undefined) chunksByEvent.set(chunk.event_id, [chunk]);
        else list.push(chunk);
      }
      const overlaid = chunkedRows.map(row => {
        const chunks = row.id === undefined ? undefined : chunksByEvent.get(row.id);
        return chunks === undefined ? row : overlayStoredTextChunks(row, chunks);
      });
      rows = [...rows, ...overlaid].sort(
        (left, right) => left.mutation_cursor - right.mutation_cursor
      );
    }
  }
  const items: ChatEventItem[] = [];
  let bytes = 0;
  let lastCursor: number | null = null;
  for (const row of rows) {
    if (items.length >= input.limit) return { items, lastCursor, hasMore: true };
    const { item, dataJson } = feedItem(row);
    const size = feedItemByteLength(item, dataJson);
    if (items.length > 0 && bytes + size > input.maxBytes) {
      return { items, lastCursor, hasMore: true };
    }
    items.push(item);
    bytes += size;
    lastCursor = row.mutation_cursor;
  }
  return { items, lastCursor, hasMore: false };
}

/**
 * A compact JSON item is the envelope object with its closing `}` replaced by `,"data":<data>}`.
 * When the stored payload is already the exact JSON text for `data` and projection preserved it,
 * its UTF-8 byte length is measured directly without re-serializing the data.
 */
const FEED_DATA_OVERHEAD_BYTES = Buffer.byteLength(',"data":}', 'utf8') - 1;
const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;
const CANONICAL_JSON_STRING =
  /^"(?:[^"\\\ud800-\udfff]|\\["\\bfnrt]|\\u00(?:0[0-7]|0b|0[ef]|1[0-9a-f])|\\ud[89a-f][0-9a-f]{2}|[\ud800-\udbff][\udc00-\udfff])*"$/;
const ESCAPED_SURROGATE_PAIR = /(?<!\\)(?:\\\\)*\\ud[89ab][0-9a-f]{2}\\ud[c-f][0-9a-f]{2}/;
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function isCanonicalJsonString(token: string): boolean {
  if (!token.includes('\\') && token.isWellFormed()) return true;
  return CANONICAL_JSON_STRING.test(token);
}

/**
 * Whether `JSON.stringify(JSON.parse(payload))` would reproduce the stored text exactly.
 * Projection-free rows only need the payload bytes when this holds; otherwise the item is
 * measured from its serialized form.
 */
function isCanonicalStoredJson(payload: string): boolean {
  if (ESCAPED_SURROGATE_PAIR.test(payload)) return false;
  let canonical = true;
  const residual = payload.replace(JSON_STRING, token => {
    if (!isCanonicalJsonString(token)) canonical = false;
    return '';
  });
  if (!canonical || /\s/.test(residual)) return false;
  for (const match of residual.matchAll(JSON_NUMBER)) {
    if (String(Number(match[0])) !== match[0]) return false;
  }
  return true;
}

function feedItemByteLength(item: ChatEventItem, dataJson: string | undefined): number {
  if (dataJson !== undefined) {
    const envelope = JSON.stringify({
      entityId: item.entityId,
      type: item.type,
      timestamp: item.timestamp,
    });
    return (
      Buffer.byteLength(envelope, 'utf8') +
      FEED_DATA_OVERHEAD_BYTES +
      Buffer.byteLength(dataJson, 'utf8')
    );
  }
  return Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8');
}

function feedItem(row: FeedRow): { item: ChatEventItem; dataJson: string | undefined } {
  let data: unknown;
  let dataJson: string | undefined;
  try {
    data = JSON.parse(row.payload);
    if (isCanonicalStoredJson(row.payload)) dataJson = row.payload;
  } catch {
    data = null;
  }
  if (row.stream_event_type === 'kilocode') {
    const projected = projectKilocodeEventForDisplay(data, row.mutation_cursor);
    if (projected !== data) dataJson = undefined;
    data = projected;
  }
  return {
    item: {
      entityId: row.entity_id,
      type: row.stream_event_type,
      timestamp: new Date(row.timestamp).toISOString(),
      data,
    },
    dataJson,
  };
}

export type ChatEventPollDeps = {
  exists: () => boolean;
  epoch: () => string;
  updateCursor: () => number;
  prunedThrough: () => number;
  /** A retained row still carries this cursor (durable rows can survive below the watermark). */
  hasCursor: (cursor: number) => boolean;
  /** Writes buffered streamed text, so the read sees it. */
  flush: () => void;
  read: (after: number, limit: number) => ReturnType<typeof readChatEventPage>;
  status: () => ChatFeedStatus;
  waiters: ChatEventWaiters;
  now: () => number;
};

/**
 * One poll. It returns at once when rows are pending, the cursor expired, or `waitMs` is 0.
 * Otherwise it waits for a stored change or a chat status change until the deadline.
 */
export async function pollChatEvents(
  deps: ChatEventPollDeps,
  input: { cursor: ChatFeedCursor | null; waitMs: number; limit: number }
): Promise<ChatEventPollResult> {
  if (!deps.exists()) return { type: 'not-found' };
  const epoch = deps.epoch();
  const limit = Math.min(Math.max(1, Math.trunc(input.limit)), CHAT_EVENT_MAX_LIMIT);
  // Every page resolves the input cursor against the current log, so a return path that runs
  // after a wait (deadline, timeout, eviction) cannot stamp a newer watermark on a pruned
  // position and silently skip the rows retention removed.
  const page = (): ChatEventPage => {
    const start = resolveFeedStart({
      cursor: input.cursor,
      epoch,
      updateCursor: deps.updateCursor(),
      prunedThrough: deps.prunedThrough(),
      hasCursor: deps.hasCursor,
    });
    // Resolve before the flush: flushing a buffered delta re-upserts its entity at a new
    // mutation cursor, so `hasCursor` must describe the log the cursor was issued against.
    deps.flush();
    const read = deps.read(start.after, limit);
    return {
      type: 'page',
      items: read.items,
      // An empty page must not issue a cursor behind the watermark it just started from, or the
      // next request would reject the cursor the API just issued.
      cursor: {
        mutationCursor: read.lastCursor ?? Math.max(start.after, deps.prunedThrough()),
        prunedThrough: deps.prunedThrough(),
        epoch,
      },
      cursorExpired: start.expired,
      hasMore: read.hasMore,
      chatStatus: deps.status(),
    };
  };
  const waitMs = Math.min(Math.max(0, input.waitMs), CHAT_EVENT_MAX_WAIT_MS);
  if (waitMs === 0) return page();
  const initialStatus = deps.status();
  const deadline = deps.now() + waitMs;
  let returnAfterRead = false;
  for (;;) {
    if (!deps.exists()) return { type: 'not-found' };
    const remaining = deadline - deps.now();
    const generation = deps.waiters.generation;
    const current = page();
    if (
      returnAfterRead ||
      remaining <= 0 ||
      current.items.length > 0 ||
      current.chatStatus !== initialStatus ||
      current.cursorExpired
    ) {
      return current;
    }
    // A wake raced the synchronous read before any waiter existed. Read again so the change is
    // not lost; polls that return immediately never register a waiter (and never evict one).
    if (deps.waiters.generation !== generation) continue;
    if (!deps.exists()) return { type: 'not-found' };
    const outcome = await deps.waiters.register(remaining, true).promise;
    if (outcome === 'deleted' || !deps.exists()) return { type: 'not-found' };
    // Timeout and eviction both need a fresh read resolved against the current log; everything
    // else (a changed or coalesced delta wake) also re-reads on the next iteration.
    returnAfterRead = outcome === 'timeout' || outcome === 'evicted';
  }
}
