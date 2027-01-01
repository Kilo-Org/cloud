import type { z } from 'zod';
import type { kilo2ConversationMessageSchema } from '@kilocode/session-ingest-contracts';
import { isWithinIngestEventLimit, slimPersistedKilocodeEvent } from '../../shared/ingest-frame.js';
import type { SessionEventQueries } from './event-queries.js';

/** The longest time streamed text stays newer than its stored row. */
export const PART_TEXT_FLUSH_MS = 1000;

/** Bound on flushed rows kept warm for the next streamed delta. */
export const PART_TEXT_CACHE_MAX_ROWS = 64;

/** How long a warm row stays eligible for reuse without an intervening delta. */
export const PART_TEXT_CACHE_TTL_MS = 60_000;

type BufferedRow = { rowId: number; sessionId: string; timestamp: number };

/** A v1 part row (`part/...`) whose text grows by deltas. */
export type BufferedPartText = BufferedRow & {
  kind: 'part';
  part: Record<string, unknown>;
  text: string;
};

/** A kilo2 message row (`message/...`) whose content grows by deltas. */
export type BufferedMessageText = BufferedRow & {
  kind: 'message';
  properties: z.infer<typeof kilo2ConversationMessageSchema>;
  /**
   * Conservative upper bound, in UTF-8 bytes, on the serialized
   * `conversation.message.updated` payload for `properties`.
   */
  serializedBytes: number;
};

type Buffered = BufferedPartText | BufferedMessageText;

function storedEvent(buffered: Buffered) {
  if (buffered.kind === 'part') {
    const event = 'message.part.updated';
    return {
      type: event,
      event,
      properties: { part: { ...buffered.part, text: buffered.text } },
    };
  }
  const event = 'conversation.message.updated';
  return { type: event, event, properties: buffered.properties };
}

/**
 * Streamed text that is newer than its stored row.
 *
 * Each live delta still takes its own mutation cursor, but it does not rewrite
 * the full row. The owner flushes before any other event that reads or writes
 * a row, and before a read of stored history; a timer flushes the rest. A
 * restart can lose the text since the last flush; the final full update
 * (`message.part.updated` or `conversation.message.updated`) carries it again.
 * A row that fails to write is reported and dropped in the same way, so it
 * cannot block other rows or grow without bound.
 */
export function createPartTextBuffer(input: {
  queries: Pick<SessionEventQueries, 'updateBufferedTextRows'>;
  onFlushError: (error: unknown) => void;
}) {
  const rows = new Map<string, Buffered>();
  const cache = new Map<string, { buffered: Buffered; expiresAt: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDeadline: number | undefined;

  function arm(): void {
    if (timer !== undefined) return;
    timerDeadline = Date.now() + PART_TEXT_FLUSH_MS;
    timer = setTimeout(flush, PART_TEXT_FLUSH_MS);
  }

  function stopTimer(): void {
    clearTimeout(timer);
    timer = undefined;
    timerDeadline = undefined;
  }

  function cacheGet(entityId: string): Buffered | undefined {
    const entry = cache.get(entityId);
    if (entry === undefined) return undefined;
    const now = Date.now();
    if (entry.expiresAt <= now) {
      cache.delete(entityId);
      return undefined;
    }
    // Refresh both LRU position and TTL on use.
    cache.delete(entityId);
    entry.expiresAt = now + PART_TEXT_CACHE_TTL_MS;
    cache.set(entityId, entry);
    return entry.buffered;
  }

  function cacheSet(entityId: string, buffered: Buffered): void {
    cache.delete(entityId);
    cache.set(entityId, { buffered, expiresAt: Date.now() + PART_TEXT_CACHE_TTL_MS });
    while (cache.size > PART_TEXT_CACHE_MAX_ROWS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /**
   * A caller may pass its own error handler for one flush. The constructor
   * handler remains the default for the timer and every other caller.
   */
  function flush(onFlushError: (error: unknown) => void = input.onFlushError): void {
    stopTimer();
    if (rows.size === 0) return;
    const entries = [...rows];
    rows.clear();
    const updates: {
      entityId: string;
      buffered: Buffered;
      update: { id: number; payload: string; timestamp: number };
    }[] = [];
    for (const [entityId, buffered] of entries) {
      try {
        const payload = JSON.stringify(slimPersistedKilocodeEvent(storedEvent(buffered)));
        if (!isWithinIngestEventLimit(payload))
          throw new Error('Buffered text event exceeds MAX_INGEST_EVENT_BYTES');
        updates.push({
          entityId,
          buffered,
          update: {
            id: buffered.rowId,
            payload,
            timestamp: buffered.timestamp,
          },
        });
      } catch (error) {
        cache.delete(entityId);
        onFlushError(error);
      }
    }
    if (updates.length === 0) return;
    const persisted = new Set<string>();
    try {
      input.queries.updateBufferedTextRows(updates.map(entry => entry.update));
      for (const entry of updates) persisted.add(entry.entityId);
    } catch (error) {
      if (updates.length === 1) {
        onFlushError(error);
      } else {
        // A bad row must not prevent healthy rows in the same batch from persisting.
        for (const entry of updates) {
          try {
            input.queries.updateBufferedTextRows([entry.update]);
            persisted.add(entry.entityId);
          } catch (rowError) {
            onFlushError(rowError);
          }
        }
      }
    }
    for (const entry of updates) {
      if (persisted.has(entry.entityId)) cacheSet(entry.entityId, entry.buffered);
      else cache.delete(entry.entityId);
    }
  }

  return {
    get<K extends Buffered['kind']>(
      entityId: string,
      kind: K
    ): Extract<Buffered, { kind: K }> | undefined {
      const buffered = rows.get(entityId) ?? cacheGet(entityId);
      return buffered?.kind === kind ? (buffered as Extract<Buffered, { kind: K }>) : undefined;
    },
    /** Entries are replaced, never changed, so `transaction` can restore them. */
    set(entityId: string, buffered: Buffered): void {
      cache.delete(entityId);
      rows.set(entityId, buffered);
      arm();
    },
    delete(entityId: string): void {
      rows.delete(entityId);
      cache.delete(entityId);
    },
    flush,
    /**
     * Runs a SQL transaction that can buffer or flush text. If it throws, its
     * rows and cursors roll back, so the buffer returns to its earlier state too.
     */
    transaction<T>(write: () => T): T {
      const beforeRows = new Map(rows);
      const beforeCache = new Map([...cache].map(([entityId, entry]) => [entityId, { ...entry }]));
      const beforeDeadline = timerDeadline;
      try {
        return write();
      } catch (error) {
        stopTimer();
        rows.clear();
        for (const [entityId, buffered] of beforeRows) rows.set(entityId, buffered);
        cache.clear();
        for (const [entityId, entry] of beforeCache) cache.set(entityId, entry);
        if (beforeDeadline !== undefined) {
          timerDeadline = beforeDeadline;
          timer = setTimeout(flush, Math.max(0, beforeDeadline - Date.now()));
        }
        throw error;
      }
    },
    clear(): void {
      stopTimer();
      rows.clear();
      cache.clear();
    },
  };
}

export type PartTextBuffer = ReturnType<typeof createPartTextBuffer>;
