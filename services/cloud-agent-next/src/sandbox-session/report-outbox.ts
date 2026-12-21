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

type ReportQueue = Pick<Queue<CloudAgentQueueReport>, 'send'>;
type ReportStorage = Pick<DurableObjectStorage, 'kv'>;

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

  function reserveAttempt(
    key: string,
    parsed: PendingRunReport,
    attempts: number,
    now: number,
    expectedGeneration: number
  ): boolean {
    if (expectedGeneration !== generation) return false;
    const dueAt = now + REPORT_ENQUEUE_RETRY_MS;
    storage.kv.put<PendingRunReport>(key, { ...parsed, attempts, dueAt });
    setIndexedMeta(
      key,
      { valid: true, obligationId: parsed.obligationId, attempts, dueAt },
      expectedGeneration
    );
    return true;
  }

  /**
   * Deletes only when the stored obligation identity still matches what was
   * processed, so a newer snapshot recorded during `queue.send` is preserved.
   */
  function deleteIfUnchanged(key: string, expected: PendingRunReport): boolean {
    const current = storage.kv.get<unknown>(key);
    const envelope = readPendingReportEnvelope(current);
    if (envelope !== undefined && envelope.obligationId === expected.obligationId) {
      storage.kv.delete(key);
      removeIndexedMeta(key);
      return true;
    }
    return false;
  }

  async function runRepair(now: number): Promise<void> {
    const repairGeneration = generation;
    const initialIndex = currentIndex();
    if (initialIndex && initialIndex.size === 0) return;
    const keys = initialIndex
      ? Array.from(initialIndex.keys())
      : Array.from(storage.kv.list<unknown>({ prefix: REPORT_OUTBOX_PREFIX }), ([key]) => key);
    if (keys.length === 0) return;
    for (const key of keys) {
      if (repairGeneration !== generation) return;
      // Re-read each iteration: a previous entry's `await send` can span a
      // `record` that replaces this key with a newer obligation, and a rebuilt
      // index can hold newer metadata for the key. Point lookups also observe
      // direct storage mutations to existing entries.
      const raw = storage.kv.get<unknown>(key);
      const envelope = readPendingReportEnvelope(raw);
      const index = indexEntriesFor(repairGeneration);
      const cachedMeta = index?.get(key);
      const mustParse =
        index === undefined ||
        envelope === undefined ||
        (cachedMeta !== undefined && !cachedMeta.valid) ||
        envelope.attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS ||
        envelope.dueAt <= now;
      if (!mustParse) {
        if (envelope) setIndexedMeta(key, envelope, repairGeneration);
        continue;
      }
      const parsed = parsePendingRunReport(raw);
      if (index) setIndexedMeta(key, indexedMeta(parsed), repairGeneration);
      if (parsed === undefined) {
        storage.kv.delete(key);
        removeIndexedMeta(key);
        if (raw !== undefined) {
          logger
            .withFields({ keyPrefix: REPORT_OUTBOX_PREFIX })
            .error('Invalid report outbox entry');
        }
        continue;
      }
      if (parsed.attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS) {
        logFailure(parsed, parsed.attempts, true);
        deleteIfUnchanged(key, parsed);
        continue;
      }
      if (parsed.dueAt > now) continue;

      const attempts = parsed.attempts + 1;
      const abandoned = attempts >= REPORT_ENQUEUE_MAX_ATTEMPTS;
      if (!reserveAttempt(key, parsed, attempts, now, repairGeneration)) return;

      const queue = getQueue();
      if (!queue) {
        logFailure(parsed, attempts, abandoned);
        if (abandoned) deleteIfUnchanged(key, parsed);
        continue;
      }

      try {
        await queue.send(parsed.report);
        deleteIfUnchanged(key, parsed);
      } catch {
        logFailure(parsed, attempts, abandoned);
        if (abandoned) deleteIfUnchanged(key, parsed);
      }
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
