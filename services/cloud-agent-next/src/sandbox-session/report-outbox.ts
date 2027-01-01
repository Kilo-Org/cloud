import {
  CloudAgentQueueReportSchema,
  type CloudAgentQueueReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import { logger } from '../logger.js';

export const REPORT_OUTBOX_PREFIX = 'report_outbox:';
export const REPORT_ANCHOR_KEY = 'report_anchor';
export const REPORT_ENQUEUE_MAX_ATTEMPTS = 5;
export const REPORT_ENQUEUE_RETRY_MS = 30_000;
export const REPORT_OUTBOX_MAX_ENTRIES = 50;
export const REPORT_OUTBOX_INDEX_MAX_ENTRIES = REPORT_OUTBOX_MAX_ENTRIES;
export const REPORT_OUTBOX_INDEX_TTL_MS = 5_000;

type IndexedReportMeta =
  | { valid: true; obligationId: string; attempts: number; dueAt: number }
  | { valid: false };

type ReportQueue = {
  send(report: CloudAgentQueueReport): Promise<unknown>;
  sendBatch?(messages: { body: CloudAgentQueueReport }[]): Promise<unknown>;
};
type ReportStorage = Pick<DurableObjectStorage, 'kv' | 'get' | 'put' | 'delete'>;

export const REPORT_REPAIR_CHUNK_SIZE = 25;
export const REPORT_QUEUE_BATCH_MAX_MESSAGES = 100;
export const REPORT_QUEUE_BATCH_MAX_BYTES = 128 * 1024;
export const REPORT_QUEUE_MAX_MESSAGE_BYTES = 128 * 1024;

export type PendingRunReport = {
  report: CloudAgentQueueReport;
  obligationId: string;
  attempts: number;
  dueAt: number;
};

export type ReportAnchor = {
  version: 1;
  kiloSessionId: string;
  initialMessageId: string;
  createdAt: number;
};

export type ReportOutboxDependencies = {
  storage: ReportStorage;
  getQueue: () => ReportQueue | undefined;
  createObligationId?: () => string;
};

export type ReportOutbox = {
  record(report: CloudAgentQueueReport): void;
  pendingCount(): number;
  nextDueAt(): number | undefined;
  repair(now?: number): Promise<void>;
  invalidate(): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPendingReportEnvelope(
  value: unknown
): Extract<IndexedReportMeta, { valid: true }> | undefined {
  if (!isRecord(value)) return undefined;
  const obligationId = value.obligationId;
  const attempts = value.attempts;
  const dueAt = value.dueAt;
  if (
    typeof obligationId !== 'string' ||
    obligationId.length === 0 ||
    typeof attempts !== 'number' ||
    !Number.isInteger(attempts) ||
    typeof dueAt !== 'number' ||
    !Number.isFinite(dueAt) ||
    attempts < 0 ||
    attempts > REPORT_ENQUEUE_MAX_ATTEMPTS
  ) {
    return undefined;
  }
  return { valid: true, obligationId, attempts, dueAt };
}

function indexedMeta(parsed: PendingRunReport | undefined): IndexedReportMeta {
  if (!parsed) return { valid: false };
  return {
    valid: true,
    obligationId: parsed.obligationId,
    attempts: parsed.attempts,
    dueAt: parsed.dueAt,
  };
}

export function parsePendingRunReport(value: unknown): PendingRunReport | undefined {
  if (!isRecord(value)) return undefined;
  const envelope = readPendingReportEnvelope(value);
  if (!envelope) return undefined;
  const parsed = CloudAgentQueueReportSchema.safeParse(value.report);
  if (!parsed.success) return undefined;
  return {
    report: parsed.data,
    obligationId: envelope.obligationId,
    attempts: envelope.attempts,
    dueAt: envelope.dueAt,
  };
}

export function reportOutboxKey(messageId: string): string {
  return `${REPORT_OUTBOX_PREFIX}${messageId}`;
}

export function readReportAnchor(storage: ReportStorage): ReportAnchor | undefined {
  const raw = storage.kv.get<unknown>(REPORT_ANCHOR_KEY);
  if (!isRecord(raw)) return undefined;
  const { version, kiloSessionId, initialMessageId, createdAt } = raw;
  if (
    version !== 1 ||
    typeof kiloSessionId !== 'string' ||
    typeof initialMessageId !== 'string' ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  ) {
    return undefined;
  }
  return { version: 1, kiloSessionId, initialMessageId, createdAt };
}

export function writeReportAnchor(
  storage: ReportStorage,
  anchor: Omit<ReportAnchor, 'version'>
): void {
  storage.kv.put<ReportAnchor>(REPORT_ANCHOR_KEY, { version: 1, ...anchor });
}

export type DueEntry = { key: string; parsed: PendingRunReport; bytes: number };

export function planSendBatches(entries: readonly DueEntry[]): DueEntry[][] {
  const batches: DueEntry[][] = [];
  let current: DueEntry[] = [];
  let currentBytes = 0;
  for (const entry of entries) {
    if (entry.bytes > REPORT_QUEUE_MAX_MESSAGE_BYTES) {
      if (current.length > 0) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      batches.push([entry]);
      continue;
    }
    if (
      current.length > 0 &&
      (current.length >= REPORT_QUEUE_BATCH_MAX_MESSAGES ||
        currentBytes + entry.bytes > REPORT_QUEUE_BATCH_MAX_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += entry.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function createReportOutbox(dependencies: ReportOutboxDependencies): ReportOutbox {
  const { storage, getQueue } = dependencies;
  const createObligationId = dependencies.createObligationId ?? (() => crypto.randomUUID());
  let repairInFlight: Promise<void> | undefined;
  let generation = 0;
  let metadataIndex:
    | { entries: Map<string, IndexedReportMeta>; builtAt: number; generation: number }
    | undefined;

  function currentIndex(): Map<string, IndexedReportMeta> | undefined {
    const now = Date.now();
    if (metadataIndex) {
      if (
        metadataIndex.generation === generation &&
        now >= metadataIndex.builtAt &&
        now - metadataIndex.builtAt <= REPORT_OUTBOX_INDEX_TTL_MS
      ) {
        return metadataIndex.entries;
      }
      metadataIndex = undefined;
    }
    const rawEntries = Array.from(storage.kv.list<unknown>({ prefix: REPORT_OUTBOX_PREFIX }));
    if (rawEntries.length > REPORT_OUTBOX_INDEX_MAX_ENTRIES) return undefined;
    const entries = new Map<string, IndexedReportMeta>();
    for (const [key, value] of rawEntries) {
      entries.set(key, indexedMeta(parsePendingRunReport(value)));
    }
    metadataIndex = { entries, builtAt: now, generation };
    return entries;
  }

  function indexEntriesFor(expectedGeneration: number): Map<string, IndexedReportMeta> | undefined {
    if (expectedGeneration !== generation) return undefined;
    if (!metadataIndex || metadataIndex.generation !== expectedGeneration) return undefined;
    return metadataIndex.entries;
  }

  function setIndexedMeta(
    key: string,
    meta: IndexedReportMeta,
    expectedGeneration = generation
  ): void {
    indexEntriesFor(expectedGeneration)?.set(key, meta);
  }

  function removeIndexedMeta(key: string): void {
    metadataIndex?.entries.delete(key);
  }

  function enforceEntryCap(targetKey: string): void {
    const index = currentIndex();
    if (index) {
      if (index.size < REPORT_OUTBOX_MAX_ENTRIES) return;
      if (index.has(targetKey)) return;
      let evictedKey: string | undefined;
      let greatestDueAt = Number.NEGATIVE_INFINITY;
      for (const [key, meta] of index) {
        if (key === targetKey) continue;
        const dueAt = meta.valid ? meta.dueAt : Number.MAX_SAFE_INTEGER;
        if (evictedKey === undefined || dueAt > greatestDueAt) {
          evictedKey = key;
          greatestDueAt = dueAt;
        }
      }
      if (evictedKey === undefined) return;
      logger.withFields({ key: evictedKey }).warn('Cloud Agent report outbox entry evicted');
      storage.kv.delete(evictedKey);
      index.delete(evictedKey);
      return;
    }
    const entries = Array.from(storage.kv.list<unknown>({ prefix: REPORT_OUTBOX_PREFIX }));
    if (entries.length < REPORT_OUTBOX_MAX_ENTRIES) return;
    if (entries.some(([key]) => key === targetKey)) return;
    const evicted = entries
      .filter(([key]) => key !== targetKey)
      .map(([key, value]) => ({
        key,
        dueAt: parsePendingRunReport(value)?.dueAt ?? Number.MAX_SAFE_INTEGER,
      }))
      .reduce((greatest, entry) => (entry.dueAt > greatest.dueAt ? entry : greatest));
    logger.withFields({ key: evicted.key }).warn('Cloud Agent report outbox entry evicted');
    storage.kv.delete(evicted.key);
  }

  function record(report: CloudAgentQueueReport): void {
    const key = reportOutboxKey(report.run.messageId);
    enforceEntryCap(key);
    const obligationId = createObligationId();
    const dueAt = Date.now();
    storage.kv.put<PendingRunReport>(key, {
      report: structuredClone(report),
      obligationId,
      attempts: 0,
      dueAt,
    });
    setIndexedMeta(key, { valid: true, obligationId, attempts: 0, dueAt });
  }

  function pendingCount(): number {
    const index = currentIndex();
    if (index) return index.size;
    return Array.from(storage.kv.list<unknown>({ prefix: REPORT_OUTBOX_PREFIX })).length;
  }

  function nextDueFrom(metas: Iterable<IndexedReportMeta>): number | undefined {
    const now = Date.now();
    let next: number | undefined;
    for (const meta of metas) {
      if (!meta.valid || meta.attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS) {
        next = Math.min(next ?? now, now);
        continue;
      }
      next = Math.min(next ?? meta.dueAt, meta.dueAt);
    }
    return next;
  }

  function nextDueAt(): number | undefined {
    const index = currentIndex();
    if (index) return nextDueFrom(index.values());
    return nextDueFrom(
      Array.from(storage.kv.list<unknown>({ prefix: REPORT_OUTBOX_PREFIX }), ([, value]) =>
        indexedMeta(parsePendingRunReport(value))
      )
    );
  }

  function logFailure(
    pending: PendingRunReport | undefined,
    attempts: number,
    abandoned: boolean
  ): void {
    logger
      .withFields({
        messageId: pending?.report.run.messageId,
        status: pending?.report.run.status,
        attempts,
      })
      .error(
        abandoned
          ? 'Cloud Agent report enqueue abandoned'
          : 'Cloud Agent report enqueue failed; retry scheduled'
      );
  }

  async function deleteIfUnchanged(
    expected: readonly { key: string; obligationId: string }[]
  ): Promise<void> {
    if (expected.length === 0) return;
    const current = await storage.get<unknown>(expected.map(entry => entry.key));
    const matched: { key: string; obligationId: string }[] = [];
    for (const entry of expected) {
      const envelope = readPendingReportEnvelope(current.get(entry.key));
      if (envelope !== undefined && envelope.obligationId === entry.obligationId) {
        matched.push(entry);
      }
    }
    // Confirm against synchronous storage immediately before deleting so an
    // asynchronous read cannot remove a newer obligation recorded meanwhile.
    const confirmed = matched.filter(entry => {
      const envelope = readPendingReportEnvelope(storage.kv.get<unknown>(entry.key));
      return envelope !== undefined && envelope.obligationId === entry.obligationId;
    });
    if (confirmed.length === 0) return;
    await storage.delete(confirmed.map(entry => entry.key));
    for (const entry of confirmed) {
      const current = storage.kv.get<unknown>(entry.key);
      if (current === undefined) {
        removeIndexedMeta(entry.key);
      } else {
        setIndexedMeta(entry.key, indexedMeta(parsePendingRunReport(current)));
      }
    }
  }

  type ReservedEntry = {
    key: string;
    parsed: PendingRunReport;
    attempts: number;
    abandoned: boolean;
  };

  async function reserveEntries(
    entries: readonly DueEntry[],
    now: number,
    expectedGeneration: number
  ): Promise<ReservedEntry[]> {
    if (expectedGeneration !== generation) return [];
    const dueAt = now + REPORT_ENQUEUE_RETRY_MS;
    const records: Record<string, PendingRunReport> = {};
    const reserved: ReservedEntry[] = [];
    for (const entry of entries) {
      const envelope = readPendingReportEnvelope(storage.kv.get<unknown>(entry.key));
      if (
        envelope === undefined ||
        envelope.obligationId !== entry.parsed.obligationId ||
        envelope.attempts !== entry.parsed.attempts ||
        envelope.dueAt !== entry.parsed.dueAt
      ) {
        continue;
      }
      const attempts = entry.parsed.attempts + 1;
      records[entry.key] = { ...entry.parsed, attempts, dueAt };
      reserved.push({
        key: entry.key,
        parsed: entry.parsed,
        attempts,
        abandoned: attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS,
      });
    }
    if (reserved.length === 0) return [];
    await storage.put(records);
    const confirmed: ReservedEntry[] = [];
    for (const entry of reserved) {
      const current = storage.kv.get<unknown>(entry.key);
      const envelope = readPendingReportEnvelope(current);
      if (
        envelope !== undefined &&
        envelope.obligationId === entry.parsed.obligationId &&
        envelope.attempts === entry.attempts &&
        envelope.dueAt === dueAt
      ) {
        setIndexedMeta(entry.key, envelope, expectedGeneration);
        confirmed.push(entry);
        continue;
      }
      if (current === undefined) {
        removeIndexedMeta(entry.key);
      } else {
        setIndexedMeta(entry.key, indexedMeta(parsePendingRunReport(current)), expectedGeneration);
      }
    }
    return confirmed;
  }

  async function cleanupAfterSend(
    expected: readonly { key: string; obligationId: string }[]
  ): Promise<void> {
    try {
      await deleteIfUnchanged(expected);
    } catch {
      logger
        .withFields({ keyPrefix: REPORT_OUTBOX_PREFIX })
        .warn('Cloud Agent report outbox cleanup failed; retry scheduled');
    }
  }

  async function sendSingle(queue: ReportQueue, entry: ReservedEntry): Promise<void> {
    const expected = [{ key: entry.key, obligationId: entry.parsed.obligationId }];
    try {
      await queue.send(entry.parsed.report);
    } catch {
      logFailure(entry.parsed, entry.attempts, entry.abandoned);
      if (entry.abandoned) await cleanupAfterSend(expected);
      return;
    }
    await cleanupAfterSend(expected);
  }

  async function dispatchBatch(
    queue: ReportQueue,
    entries: readonly ReservedEntry[],
    expectedGeneration: number
  ): Promise<void> {
    if (entries.length === 0) return;
    if (entries.length === 1) {
      const [entry] = entries;
      if (entry !== undefined) await sendSingle(queue, entry);
      return;
    }
    const sendBatch = queue.sendBatch?.bind(queue);
    if (sendBatch === undefined) {
      for (const entry of entries) {
        if (expectedGeneration !== generation) return;
        await sendSingle(queue, entry);
      }
      return;
    }
    const expected = entries.map(entry => ({
      key: entry.key,
      obligationId: entry.parsed.obligationId,
    }));
    try {
      await sendBatch(entries.map(entry => ({ body: entry.parsed.report })));
    } catch {
      if (expectedGeneration !== generation) {
        for (const entry of entries) {
          logFailure(entry.parsed, entry.attempts, entry.abandoned);
        }
        const abandoned = entries.filter(entry => entry.abandoned);
        await cleanupAfterSend(
          abandoned.map(entry => ({ key: entry.key, obligationId: entry.parsed.obligationId }))
        );
        return;
      }
      for (const entry of entries) {
        if (expectedGeneration !== generation) return;
        await sendSingle(queue, entry);
      }
      return;
    }
    await cleanupAfterSend(expected);
  }

  async function runRepair(now: number): Promise<void> {
    const repairGeneration = generation;
    const initialIndex = currentIndex();
    if (initialIndex && initialIndex.size === 0) return;
    const keys = initialIndex
      ? Array.from(initialIndex.keys())
      : Array.from(storage.kv.list<unknown>({ prefix: REPORT_OUTBOX_PREFIX }), ([key]) => key);
    if (keys.length === 0) return;
    const encoder = new TextEncoder();

    for (let offset = 0; offset < keys.length; offset += REPORT_REPAIR_CHUNK_SIZE) {
      if (repairGeneration !== generation) return;
      const chunkKeys = keys.slice(offset, offset + REPORT_REPAIR_CHUNK_SIZE);

      const invalidEntries: { key: string; raw: unknown }[] = [];
      const abandonedExpected: { key: string; obligationId: string }[] = [];
      const dueEntries: DueEntry[] = [];

      for (const key of chunkKeys) {
        if (repairGeneration !== generation) return;
        // Re-read each key after any earlier queue I/O so replacements recorded
        // while an awaited operation was in flight are observed.
        const raw = storage.kv.get<unknown>(key);
        const envelope = readPendingReportEnvelope(raw);
        const index = indexEntriesFor(repairGeneration);
        const cachedMeta = index?.get(key);
        const cachedMatchesIdentity =
          cachedMeta?.valid === true &&
          envelope !== undefined &&
          cachedMeta.obligationId === envelope.obligationId &&
          cachedMeta.attempts === envelope.attempts;
        const mustParse =
          index === undefined ||
          envelope === undefined ||
          cachedMeta === undefined ||
          !cachedMeta.valid ||
          !cachedMatchesIdentity ||
          envelope.attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS ||
          envelope.dueAt <= now;
        if (!mustParse) {
          if (envelope) setIndexedMeta(key, envelope, repairGeneration);
          continue;
        }
        const parsed = parsePendingRunReport(raw);
        if (index) setIndexedMeta(key, indexedMeta(parsed), repairGeneration);
        if (parsed === undefined) {
          if (raw !== undefined) {
            invalidEntries.push({ key, raw });
          } else {
            removeIndexedMeta(key);
          }
          continue;
        }
        if (parsed.attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS) {
          logFailure(parsed, parsed.attempts, true);
          abandonedExpected.push({ key, obligationId: parsed.obligationId });
          continue;
        }
        if (parsed.dueAt > now) continue;
        dueEntries.push({
          key,
          parsed,
          bytes: encoder.encode(JSON.stringify(parsed.report)).byteLength,
        });
      }

      if (dueEntries.length > 0) {
        const queue = getQueue();
        if (!queue) {
          const reserved = await reserveEntries(dueEntries, now, repairGeneration);
          if (repairGeneration !== generation) return;
          const abandoned: { key: string; obligationId: string }[] = [];
          for (const entry of reserved) {
            logFailure(entry.parsed, entry.attempts, entry.abandoned);
            if (entry.abandoned) {
              abandoned.push({ key: entry.key, obligationId: entry.parsed.obligationId });
            }
          }
          await deleteIfUnchanged(abandoned);
        } else if (!queue.sendBatch) {
          for (const dueEntry of dueEntries) {
            if (repairGeneration !== generation) return;
            const reserved = await reserveEntries([dueEntry], now, repairGeneration);
            if (repairGeneration !== generation) return;
            for (const entry of reserved) {
              await sendSingle(queue, entry);
            }
            if (repairGeneration !== generation) return;
          }
        } else {
          for (const batch of planSendBatches(dueEntries)) {
            if (repairGeneration !== generation) return;
            const reserved = await reserveEntries(batch, now, repairGeneration);
            if (repairGeneration !== generation) return;
            await dispatchBatch(queue, reserved, repairGeneration);
            if (repairGeneration !== generation) return;
          }
        }
      }

      if (repairGeneration !== generation) return;
      if (invalidEntries.length > 0) {
        const toDelete: string[] = [];
        for (const { key, raw } of invalidEntries) {
          const current = storage.kv.get<unknown>(key);
          if (current === undefined) {
            removeIndexedMeta(key);
            continue;
          }
          if (JSON.stringify(current) === JSON.stringify(raw)) {
            toDelete.push(key);
            logger
              .withFields({ keyPrefix: REPORT_OUTBOX_PREFIX })
              .error('Invalid report outbox entry');
            continue;
          }
          const parsed = parsePendingRunReport(current);
          if (parsed === undefined) {
            toDelete.push(key);
            logger
              .withFields({ keyPrefix: REPORT_OUTBOX_PREFIX })
              .error('Invalid report outbox entry');
          } else {
            setIndexedMeta(key, indexedMeta(parsed), repairGeneration);
          }
        }
        if (toDelete.length > 0) {
          await storage.delete(toDelete);
          for (const key of toDelete) {
            const current = storage.kv.get<unknown>(key);
            if (current === undefined) {
              removeIndexedMeta(key);
            } else {
              setIndexedMeta(key, indexedMeta(parsePendingRunReport(current)), repairGeneration);
            }
          }
        }
      }
      await deleteIfUnchanged(abandonedExpected);
    }
  }

  function repair(now = Date.now()): Promise<void> {
    if (repairInFlight) return repairInFlight;
    const pending = runRepair(now).finally(() => {
      repairInFlight = undefined;
    });
    repairInFlight = pending;
    return pending;
  }

  function invalidate(): void {
    generation++;
    metadataIndex = undefined;
  }

  return {
    record,
    pendingCount,
    nextDueAt,
    repair,
    invalidate,
  };
}
