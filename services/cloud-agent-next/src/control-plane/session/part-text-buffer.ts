import type { z } from 'zod';
import type { kilo2ConversationMessageSchema } from '@kilocode/session-ingest-contracts';
import { utf8ByteLength } from '@kilocode/app-shared/cloud-agent';
import { isWithinIngestEventLimit, slimPersistedKilocodeEvent } from '../../shared/ingest-frame.js';
import type { SessionEventQueries } from './event-queries.js';

/** The longest time streamed text stays newer than its stored row. */
export const PART_TEXT_FLUSH_MS = 1000;

/** Stored payload size at which timer flushes start backing off. */
export const PART_TEXT_ADAPTIVE_THRESHOLD_BYTES = 4096;

/** Upper bound on the backed-off timer delay for large growing rows. */
export const PART_TEXT_MAX_FLUSH_MS = 15_000;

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
  /** UTF-8 byte length of the matching slimmed `message.part.updated` payload. */
  serializedBytes?: number;
  /** Stored payload bytes from the last successful flush. */
  lastFlushedBytes?: number;
};

/** A kilo2 message row (`message/...`) whose content grows by deltas. */
export type BufferedMessageText = BufferedRow & {
  kind: 'message';
  properties: z.infer<typeof kilo2ConversationMessageSchema>;
  /** UTF-8 byte length of the matching `conversation.message.updated` payload. */
  serializedBytes?: number;
  /** Stored payload bytes from the last successful flush. */
  lastFlushedBytes?: number;
};

type Buffered = BufferedPartText | BufferedMessageText;

type CacheEntry = { buffered: Buffered; expiresAt: number };

type OrderNode<V> = {
  key: string;
  value: V;
  prev: OrderNode<V> | undefined;
  next: OrderNode<V> | undefined;
};

/**
 * Insertion-ordered map with O(1) updates and enough metadata to undo a
 * deletion in place without walking the remaining entries.
 */
class OrderedMap<V> {
  private readonly nodes = new Map<string, OrderNode<V>>();
  private head: OrderNode<V> | undefined;
  private tail: OrderNode<V> | undefined;

  get size(): number {
    return this.nodes.size;
  }

  get(key: string): V | undefined {
    return this.nodes.get(key)?.value;
  }

  firstKey(): string | undefined {
    return this.head?.key;
  }

  setRaw(key: string, value: V): void {
    const existing = this.nodes.get(key);
    if (existing !== undefined) {
      existing.value = value;
      return;
    }
    const node: OrderNode<V> = { key, value, prev: this.tail, next: undefined };
    if (this.tail === undefined) this.head = node;
    else this.tail.next = node;
    this.tail = node;
    this.nodes.set(key, node);
  }

  deleteRaw(key: string): { value: V; prevKey: string | undefined } | undefined {
    const node = this.nodes.get(key);
    if (node === undefined) return undefined;
    if (node.prev === undefined) this.head = node.next;
    else node.prev.next = node.next;
    if (node.next === undefined) this.tail = node.prev;
    else node.next.prev = node.prev;
    this.nodes.delete(key);
    return { value: node.value, prevKey: node.prev?.key };
  }

  insertAfterRaw(prevKey: string | undefined, key: string, value: V): void {
    const prev = prevKey === undefined ? undefined : this.nodes.get(prevKey);
    const next = prev === undefined ? this.head : prev.next;
    const node: OrderNode<V> = { key, value, prev, next };
    if (prev === undefined) this.head = node;
    else prev.next = node;
    if (next === undefined) this.tail = node;
    else next.prev = node;
    this.nodes.set(key, node);
  }

  clearRaw(): void {
    this.nodes.clear();
    this.head = undefined;
    this.tail = undefined;
  }

  toArray(): [string, V][] {
    const entries: [string, V][] = [];
    for (let node = this.head; node !== undefined; node = node.next) {
      entries.push([node.key, node.value]);
    }
    return entries;
  }

  forEach(callback: (value: V) => void): void {
    for (let node = this.head; node !== undefined; node = node.next) {
      callback(node.value);
    }
  }
}

type JournalEntry =
  | {
      type: 'set';
      map: 'rows' | 'cache';
      key: string;
      oldValue: unknown;
      hadOld: boolean;
    }
  | {
      type: 'delete';
      map: 'rows' | 'cache';
      key: string;
      value: unknown;
      prevKey: string | undefined;
    }
  | { type: 'clear'; map: 'rows' | 'cache'; entries: [string, unknown][] };

type JournalFrame = {
  entries: JournalEntry[];
  beforeDeadline: number | undefined;
};

function bufferedSizeBytes(buffered: Buffered): number {
  if (buffered.serializedBytes !== undefined) return buffered.serializedBytes;
  if (buffered.kind === 'part') return utf8ByteLength(buffered.text);
  let bytes = 0;
  for (const part of buffered.properties.message.content ?? []) {
    if (typeof part.text === 'string') bytes += utf8ByteLength(part.text);
  }
  return bytes;
}

function rowFlushDelayMs(buffered: Buffered): number {
  const lastFlushedBytes = buffered.lastFlushedBytes;
  if (lastFlushedBytes === undefined || lastFlushedBytes < PART_TEXT_ADAPTIVE_THRESHOLD_BYTES) {
    return PART_TEXT_FLUSH_MS;
  }
  const currentBytes = bufferedSizeBytes(buffered);
  if (currentBytes < PART_TEXT_ADAPTIVE_THRESHOLD_BYTES || currentBytes >= lastFlushedBytes * 2) {
    return PART_TEXT_FLUSH_MS;
  }
  const scaled = (PART_TEXT_FLUSH_MS * lastFlushedBytes) / PART_TEXT_ADAPTIVE_THRESHOLD_BYTES;
  return Math.min(PART_TEXT_MAX_FLUSH_MS, Math.max(PART_TEXT_FLUSH_MS, Math.round(scaled)));
}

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
  const rows = new OrderedMap<Buffered>();
  const cache = new OrderedMap<CacheEntry>();
  const journal: JournalFrame[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDeadline: number | undefined;

  function setRow(entityId: string, buffered: Buffered): void {
    const frame = journal[journal.length - 1];
    if (frame !== undefined) {
      const oldValue = rows.get(entityId);
      frame.entries.push({
        type: 'set',
        map: 'rows',
        key: entityId,
        hadOld: oldValue !== undefined,
        oldValue,
      });
    }
    rows.setRaw(entityId, buffered);
  }

  function deleteRow(entityId: string): void {
    const frame = journal[journal.length - 1];
    const removed = rows.deleteRaw(entityId);
    if (removed !== undefined && frame !== undefined) {
      frame.entries.push({
        type: 'delete',
        map: 'rows',
        key: entityId,
        value: removed.value,
        prevKey: removed.prevKey,
      });
    }
  }

  function clearRows(precomputed?: [string, Buffered][]): void {
    const frame = journal[journal.length - 1];
    if (frame !== undefined && rows.size > 0) {
      frame.entries.push({
        type: 'clear',
        map: 'rows',
        entries: precomputed ?? rows.toArray(),
      });
    }
    rows.clearRaw();
  }

  function setCache(entityId: string, entry: CacheEntry): void {
    const frame = journal[journal.length - 1];
    if (frame !== undefined) {
      const oldValue = cache.get(entityId);
      frame.entries.push({
        type: 'set',
        map: 'cache',
        key: entityId,
        hadOld: oldValue !== undefined,
        oldValue,
      });
    }
    cache.setRaw(entityId, entry);
  }

  function deleteCache(entityId: string): void {
    const frame = journal[journal.length - 1];
    const removed = cache.deleteRaw(entityId);
    if (removed !== undefined && frame !== undefined) {
      frame.entries.push({
        type: 'delete',
        map: 'cache',
        key: entityId,
        value: removed.value,
        prevKey: removed.prevKey,
      });
    }
  }

  function clearCache(): void {
    const frame = journal[journal.length - 1];
    if (frame !== undefined && cache.size > 0) {
      frame.entries.push({
        type: 'clear',
        map: 'cache',
        entries: cache.toArray(),
      });
    }
    cache.clearRaw();
  }

  function undoEntry<V>(map: OrderedMap<V>, entry: JournalEntry): void {
    switch (entry.type) {
      case 'set':
        if (entry.hadOld) map.setRaw(entry.key, entry.oldValue as V);
        else map.deleteRaw(entry.key);
        break;
      case 'delete':
        map.insertAfterRaw(entry.prevKey, entry.key, entry.value as V);
        break;
      case 'clear':
        map.clearRaw();
        for (const [key, value] of entry.entries) map.setRaw(key, value as V);
        break;
    }
  }

  function undoJournal(entries: JournalEntry[]): void {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry === undefined) continue;
      if (entry.map === 'rows') undoEntry(rows, entry);
      else undoEntry(cache, entry);
    }
  }

  function arm(): void {
    let delay = PART_TEXT_MAX_FLUSH_MS;
    rows.forEach(buffered => {
      delay = Math.min(delay, rowFlushDelayMs(buffered));
    });
    const deadline = Date.now() + delay;
    if (timer !== undefined && timerDeadline !== undefined && timerDeadline <= deadline) return;
    if (timer !== undefined) clearTimeout(timer);
    timerDeadline = deadline;
    timer = setTimeout(flush, delay);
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
      deleteCache(entityId);
      return undefined;
    }
    // Refresh both LRU position and TTL on use.
    deleteCache(entityId);
    setCache(entityId, {
      buffered: entry.buffered,
      expiresAt: now + PART_TEXT_CACHE_TTL_MS,
    });
    return entry.buffered;
  }

  function cacheSet(entityId: string, buffered: Buffered): void {
    deleteCache(entityId);
    setCache(entityId, { buffered, expiresAt: Date.now() + PART_TEXT_CACHE_TTL_MS });
    while (cache.size > PART_TEXT_CACHE_MAX_ROWS) {
      const oldest = cache.firstKey();
      if (oldest === undefined) break;
      deleteCache(oldest);
    }
  }

  /**
   * A caller may pass its own error handler for one flush. The constructor
   * handler remains the default for the timer and every other caller.
   */
  function flush(onFlushError: (error: unknown) => void = input.onFlushError): void {
    stopTimer();
    if (rows.size === 0) return;
    const entries = rows.toArray();
    clearRows(entries);
    const updates: {
      entityId: string;
      buffered: Buffered;
      flushedBytes: number;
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
          flushedBytes: utf8ByteLength(payload),
          update: {
            id: buffered.rowId,
            payload,
            timestamp: buffered.timestamp,
          },
        });
      } catch (error) {
        deleteCache(entityId);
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
      if (persisted.has(entry.entityId)) {
        cacheSet(entry.entityId, { ...entry.buffered, lastFlushedBytes: entry.flushedBytes });
      } else deleteCache(entry.entityId);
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
    /** Owners of buffered parts stored under a message id, in both dirty and warm rows. */
    partSessionIds(messageId: string): unknown[] {
      const prefix = `part/${messageId}/`;
      const seen = new Set<string>();
      const owners: unknown[] = [];
      const add = (key: string, buffered: Buffered) => {
        if (buffered.kind !== 'part' || !key.startsWith(prefix) || seen.has(key)) return;
        seen.add(key);
        owners.push(buffered.part.sessionID);
      };
      for (const [key, buffered] of rows.toArray()) add(key, buffered);
      for (const [key, entry] of cache.toArray()) add(key, entry.buffered);
      return owners;
    },
    /** Entries are replaced, never changed, so the undo journal can restore them. */
    set(entityId: string, buffered: Buffered): void {
      deleteCache(entityId);
      setRow(entityId, buffered);
      arm();
    },
    delete(entityId: string): void {
      deleteRow(entityId);
      deleteCache(entityId);
    },
    flush,
    /**
     * Runs a SQL transaction that can buffer or flush text. If it throws, its
     * rows and cursors roll back, so the buffer returns to its earlier state too.
     */
    transaction<T>(write: () => T): T {
      const frame: JournalFrame = { entries: [], beforeDeadline: timerDeadline };
      journal.push(frame);
      try {
        const result = write();
        journal.pop();
        const parent = journal[journal.length - 1];
        if (parent !== undefined) {
          for (const entry of frame.entries) parent.entries.push(entry);
        }
        return result;
      } catch (error) {
        journal.pop();
        stopTimer();
        undoJournal(frame.entries);
        if (frame.beforeDeadline !== undefined) {
          timerDeadline = frame.beforeDeadline;
          timer = setTimeout(flush, Math.max(0, frame.beforeDeadline - Date.now()));
        }
        throw error;
      }
    },
    clear(): void {
      stopTimer();
      clearRows();
      clearCache();
    },
  };
}

export type PartTextBuffer = ReturnType<typeof createPartTextBuffer>;
