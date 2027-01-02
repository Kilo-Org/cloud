import { describe, expect, it, vi } from 'vitest';
import {
  CloudAgentQueueReportSchema,
  type CloudAgentQueueReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import {
  REPORT_OUTBOX_MAX_ENTRIES,
  REPORT_QUEUE_BATCH_MAX_BYTES,
  REPORT_QUEUE_BATCH_MAX_MESSAGES,
  REPORT_QUEUE_MAX_MESSAGE_BYTES,
  REPORT_REPAIR_CHUNK_SIZE,
  createReportOutbox,
  parsePendingRunReport,
  planSendBatches,
  reportOutboxKey,
} from './report-outbox.js';

const occurredAt = '2026-12-15T12:00:00.000Z';

function quotaReport(messageId = 'msg_quota'): CloudAgentQueueReport {
  return {
    version: 1,
    type: 'run.state',
    occurredAt,
    session: { cloudAgentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc' },
    run: {
      messageId,
      status: 'failed',
      queuedAt: occurredAt,
      terminalAt: occurredAt,
      failureStage: 'pre_dispatch',
      failureCode: 'compute_account_limit_reached',
      failureResponsibility: 'user',
      failureReason: 'compute_account_limit_reached',
    },
  } as CloudAgentQueueReport;
}

function largeQuotaReport(messageId: string): CloudAgentQueueReport {
  const report = quotaReport(messageId);
  return {
    ...report,
    run: {
      ...report.run,
      container: {
        provider: 'cloudflare',
        sandboxId: 's'.repeat(128),
        allocationId: 'a'.repeat(128),
        instanceId: 'i'.repeat(128),
        instanceType: 't'.repeat(128),
        region: 'r'.repeat(128),
        imageRef: 'g'.repeat(1024),
        snapshotId: 'n'.repeat(128),
        runtimeBuildId: 'b'.repeat(128),
      },
      diagnostic: {
        errorMessageRedacted: 'x'.repeat(4096),
        errorExpiresAt: '2026-12-20T12:00:00.000Z',
      },
    },
  } as CloudAgentQueueReport;
}

function memoryStorage() {
  const entries = new Map<string, unknown>();
  const storage = {
    kv: {
      get: (key: string) => entries.get(key),
      put: (key: string, value: unknown) => {
        entries.set(key, value);
      },
      delete: (key: string) => entries.delete(key),
      list: (options?: { prefix?: string }) => {
        const prefix = options?.prefix ?? '';
        return new Map(Array.from(entries).filter(([key]) => key.startsWith(prefix))) as Map<
          string,
          unknown
        >;
      },
    },
    get: async (keys: string | string[]) => {
      if (typeof keys === 'string') return entries.get(keys);
      const result = new Map<string, unknown>();
      for (const key of keys) {
        if (entries.has(key)) result.set(key, entries.get(key));
      }
      return result;
    },
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') {
        entries.set(keyOrEntries, value);
        return;
      }
      for (const [key, entry] of Object.entries(keyOrEntries)) entries.set(key, entry);
    },
    delete: async (keys: string | string[]) => {
      if (typeof keys === 'string') return entries.delete(keys);
      let deleted = 0;
      for (const key of keys) {
        if (entries.delete(key)) deleted++;
      }
      return deleted;
    },
  } as unknown as DurableObjectStorage;
  return { entries, storage };
}

function trackedMemoryStorage() {
  const { entries, storage } = memoryStorage();
  const counts = { list: 0, get: 0, put: 0, delete: 0, bulkGet: 0, bulkPut: 0, bulkDelete: 0 };
  const kv = (storage as unknown as { kv: Record<string, (...args: unknown[]) => unknown> }).kv;
  const get = kv.get!;
  const put = kv.put!;
  const remove = kv.delete!;
  const list = kv.list!;
  kv.get = (key: unknown) => {
    counts.get++;
    return get(key);
  };
  kv.put = (key: unknown, value: unknown) => {
    counts.put++;
    return put(key, value);
  };
  kv.delete = (key: unknown) => {
    counts.delete++;
    return remove(key);
  };
  kv.list = (options?: unknown) => {
    counts.list++;
    return list(options);
  };
  const bulk = storage as unknown as {
    get: (keys: unknown) => Promise<unknown>;
    put: (entries: unknown) => Promise<void>;
    delete: (keys: unknown) => Promise<number>;
  };
  const bulkGet = bulk.get;
  const bulkPut = bulk.put;
  const bulkDelete = bulk.delete;
  bulk.get = (keys: unknown) => {
    counts.bulkGet++;
    return bulkGet(keys);
  };
  bulk.put = (entries: unknown) => {
    counts.bulkPut++;
    return bulkPut(entries);
  };
  bulk.delete = (keys: unknown) => {
    counts.bulkDelete++;
    return bulkDelete(keys);
  };
  return { entries, counts, storage };
}

describe('report outbox metadata index', () => {
  it('serves counts, due times, and record cap checks without KV scans or Zod parses once warm', () => {
    const { counts, storage } = trackedMemoryStorage();
    const outbox = createReportOutbox({
      storage,
      getQueue: () => undefined,
      createObligationId: () => 'obligation-1',
    });
    const parseSpy = vi.spyOn(CloudAgentQueueReportSchema, 'safeParse');

    outbox.record(quotaReport('msg_one'));
    expect(counts.list).toBe(1);
    expect(parseSpy).not.toHaveBeenCalled();

    expect(outbox.pendingCount()).toBe(1);
    expect(outbox.pendingCount()).toBe(1);
    expect(outbox.nextDueAt()).toBeTypeOf('number');
    outbox.record(quotaReport('msg_two'));
    expect(outbox.pendingCount()).toBe(2);

    expect(counts.list).toBe(1);
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('repairs from the warm index without prefix scans and parses due entries only once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, counts, storage } = trackedMemoryStorage();
      const sent: CloudAgentQueueReport[] = [];
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sent.push(report);
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      const due = quotaReport('msg_due');
      const later = quotaReport('msg_later');
      outbox.record(due);
      outbox.record(later);
      const laterKey = reportOutboxKey('msg_later');
      entries.set(laterKey, { ...(entries.get(laterKey) as object), dueAt: 6_000 });

      counts.list = 0;
      counts.get = 0;
      counts.delete = 0;
      const parseSpy = vi.spyOn(CloudAgentQueueReportSchema, 'safeParse');

      await outbox.repair(1_000);

      expect(sent).toEqual([due]);
      expect(entries.has(reportOutboxKey('msg_due'))).toBe(false);
      expect(entries.has(laterKey)).toBe(true);
      expect(counts.list).toBe(0);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(outbox.pendingCount()).toBe(1);
      expect(outbox.nextDueAt()).toBe(6_000);
      expect(counts.list).toBe(0);
      parseSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up an invalid entry once without rescanning the prefix', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, counts, storage } = trackedMemoryStorage();
      const badKey = reportOutboxKey('msg_bad');
      entries.set(badKey, { report: {}, obligationId: 'bad', attempts: 0, dueAt: 1 });
      const outbox = createReportOutbox({
        storage,
        getQueue: () => ({ send: async () => {} }) as never,
      });
      expect(outbox.pendingCount()).toBe(1);
      counts.list = 0;
      const parseSpy = vi.spyOn(CloudAgentQueueReportSchema, 'safeParse');

      await outbox.repair(1_000);

      expect(entries.has(badKey)).toBe(false);
      expect(counts.list).toBe(0);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(outbox.pendingCount()).toBe(0);
      expect(counts.list).toBe(0);
      parseSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the index with a TTL, expiring on backward clock jumps, and supports invalidation', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const { counts, storage } = trackedMemoryStorage();
      const outbox = createReportOutbox({ storage, getQueue: () => undefined });

      expect(outbox.nextDueAt()).toBeUndefined();
      expect(counts.list).toBe(1);
      expect(outbox.nextDueAt()).toBeUndefined();
      expect(counts.list).toBe(1);

      vi.setSystemTime(16_001);
      expect(outbox.nextDueAt()).toBeUndefined();
      expect(counts.list).toBe(2);
      expect(outbox.nextDueAt()).toBeUndefined();
      expect(counts.list).toBe(2);

      vi.setSystemTime(16_000);
      expect(outbox.nextDueAt()).toBeUndefined();
      expect(counts.list).toBe(3);

      outbox.invalidate();
      expect(outbox.nextDueAt()).toBeUndefined();
      expect(counts.list).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not delete a newer obligation recorded while queue.send is in flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      let obligation = 0;
      const sent: CloudAgentQueueReport[] = [];
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sent.push(report);
              outbox.record(quotaReport('msg_one'));
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      outbox.record(quotaReport('msg_one'));
      const key = reportOutboxKey('msg_one');

      await outbox.repair(1_000);

      expect(sent).toHaveLength(1);
      expect(parsePendingRunReport(entries.get(key))?.obligationId).toBe('obligation-2');
      expect(outbox.pendingCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts the remaining repair loop when invalidate lands during queue.send', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      let obligation = 0;
      let rebuiltDuringSend = false;
      const sent: string[] = [];
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sent.push(report.run.messageId);
              if (report.run.messageId !== 'msg_one') throw new Error('transient');
              outbox.invalidate();
              expect(outbox.nextDueAt()).toBe(1_000);
              rebuiltDuringSend = true;
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      outbox.record(quotaReport('msg_one'));
      outbox.record(quotaReport('msg_two'));

      await outbox.repair(1_000);

      expect(rebuiltDuringSend).toBe(true);
      expect(sent).toEqual(['msg_one']);
      const storedSecond = parsePendingRunReport(entries.get(reportOutboxKey('msg_two')));
      expect(storedSecond?.attempts).toBe(0);
      expect(outbox.nextDueAt()).toBe(storedSecond?.dueAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the rebuilt index for later keys when queue.send outlives the index TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      let obligation = 0;
      let countDuringSend = -1;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {
              vi.setSystemTime(6_001);
              countDuringSend = outbox.pendingCount();
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      outbox.record(quotaReport('msg_due'));
      outbox.record(quotaReport('msg_later'));
      const laterKey = reportOutboxKey('msg_later');
      entries.set(laterKey, {
        report: {},
        obligationId: 'invalid-obligation',
        attempts: 0,
        dueAt: 10_000,
      });

      await outbox.repair(1_000);

      expect(countDuringSend).toBe(2);
      expect(entries.has(laterKey)).toBe(false);
      expect(outbox.pendingCount()).toBe(0);
      expect(outbox.nextDueAt()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts the greatest dueAt entry from a warm index without scanning or parsing', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, counts, storage } = trackedMemoryStorage();
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () => undefined,
        createObligationId: () => `obligation-${++obligation}`,
      });
      for (let index = 0; index < REPORT_OUTBOX_MAX_ENTRIES; index++) {
        vi.setSystemTime(1_000 + index * 100);
        outbox.record(quotaReport(`msg_${index}`));
      }
      const evictedKey = reportOutboxKey(`msg_${REPORT_OUTBOX_MAX_ENTRIES - 1}`);
      counts.list = 0;
      counts.delete = 0;
      const parseSpy = vi.spyOn(CloudAgentQueueReportSchema, 'safeParse');

      vi.setSystemTime(1_000 + REPORT_OUTBOX_MAX_ENTRIES * 100);
      outbox.record(quotaReport('msg_new'));

      expect(entries.has(evictedKey)).toBe(false);
      expect(entries.has(reportOutboxKey('msg_new'))).toBe(true);
      expect(outbox.pendingCount()).toBe(REPORT_OUTBOX_MAX_ENTRIES);
      expect(counts.list).toBe(0);
      expect(counts.delete).toBe(1);
      expect(parseSpy).not.toHaveBeenCalled();
      parseSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('report outbox batched repair', () => {
  it('sends multiple due reports in one sendBatch with bulk KV operations', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { counts, storage } = trackedMemoryStorage();
      const batches: CloudAgentQueueReport[][] = [];
      const sends: CloudAgentQueueReport[] = [];
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sends.push(report);
            },
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              batches.push(messages.map(message => message.body));
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      const reports = [quotaReport('msg_a'), quotaReport('msg_b'), quotaReport('msg_c')];
      for (const report of reports) outbox.record(report);
      counts.list = 0;
      counts.bulkGet = 0;
      counts.bulkPut = 0;
      counts.bulkDelete = 0;

      await outbox.repair(1_000);

      expect(batches).toEqual([reports]);
      expect(sends).toEqual([]);
      expect(counts.bulkPut).toBe(1);
      expect(counts.bulkDelete).toBe(1);
      expect(counts.bulkGet).toBe(1);
      expect(counts.list).toBe(0);
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits a multi-report batch before waiting for the queue operation to resolve', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { storage } = trackedMemoryStorage();
      const batches: CloudAgentQueueReport[][] = [];
      const sends: CloudAgentQueueReport[] = [];
      let release!: () => void;
      let started!: () => void;
      const releaseBatch = new Promise<void>(resolve => {
        release = resolve;
      });
      const batchStarted = new Promise<void>(resolve => {
        started = resolve;
      });
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sends.push(report);
            },
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              batches.push(messages.map(message => message.body));
              started();
              await releaseBatch;
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      const first = quotaReport('msg_a');
      const second = quotaReport('msg_b');
      outbox.record(first);
      outbox.record(second);

      const repairing = outbox.repair(1_000);
      await batchStarted;

      expect(batches).toEqual([[first, second]]);
      expect(sends).toEqual([]);

      release();
      await repairing;
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to individual sends on batch rejection and retries only the failing report', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const delivered: string[] = [];
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              if (report.run.messageId === 'msg_bad') throw new Error('bad report');
              delivered.push(report.run.messageId);
            },
            sendBatch: async () => {
              throw new Error('batch rejected');
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      outbox.record(quotaReport('msg_good_a'));
      outbox.record(quotaReport('msg_bad'));
      outbox.record(quotaReport('msg_good_b'));

      await outbox.repair(1_000);

      expect(delivered).toEqual(['msg_good_a', 'msg_good_b']);
      expect(entries.has(reportOutboxKey('msg_good_a'))).toBe(false);
      expect(entries.has(reportOutboxKey('msg_good_b'))).toBe(false);
      const pendingBad = parsePendingRunReport(entries.get(reportOutboxKey('msg_bad')));
      expect(pendingBad?.attempts).toBe(1);
      expect(pendingBad?.dueAt).toBe(31_000);
      expect(outbox.pendingCount()).toBe(1);

      for (let attempt = 2; attempt <= 5; attempt++) {
        await outbox.repair(1_000 + (attempt - 1) * 30_000);
      }

      expect(entries.has(reportOutboxKey('msg_bad'))).toBe(false);
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a replacement recorded during batched queue I/O and cleans invalid entries', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {},
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              if (messages.some(message => message.body.run.messageId === 'msg_a')) {
                outbox.record(quotaReport('msg_a'));
              }
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      outbox.record(quotaReport('msg_a'));
      outbox.record(quotaReport('msg_b'));
      outbox.record(quotaReport('msg_invalid'));
      const invalidKey = reportOutboxKey('msg_invalid');
      entries.set(invalidKey, { report: {}, obligationId: 'bad', attempts: 0, dueAt: 1 });

      await outbox.repair(1_000);

      expect(parsePendingRunReport(entries.get(reportOutboxKey('msg_a')))?.obligationId).toBe(
        'obligation-4'
      );
      expect(entries.has(reportOutboxKey('msg_b'))).toBe(false);
      expect(entries.has(invalidKey)).toBe(false);
      expect(outbox.pendingCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops processing later chunks after invalidation during batch I/O', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const delivered: string[] = [];
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {},
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              delivered.push(...messages.map(message => message.body.run.messageId));
              outbox.invalidate();
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      for (let index = 0; index < 30; index++) {
        outbox.record(quotaReport(`msg_${index}`));
      }

      await outbox.repair(1_000);

      expect(delivered).toHaveLength(25);
      expect(outbox.pendingCount()).toBe(5);
      const pending = Array.from(entries.entries())
        .filter(([key]) => key.startsWith('report_outbox:'))
        .map(([, value]) => parsePendingRunReport(value));
      expect(pending).toHaveLength(5);
      expect(pending.every(entry => entry?.attempts === 0)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retries delayed and abandons a report only after the last attempt fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {
              throw new Error('queue unavailable');
            },
            sendBatch: async () => {
              throw new Error('queue unavailable');
            },
          }) as never,
        createObligationId: () => 'obligation-1',
      });
      outbox.record(quotaReport('msg_retry'));

      for (let attempt = 1; attempt < 5; attempt++) {
        await outbox.repair(1_000 + (attempt - 1) * 30_000);
        const stored = parsePendingRunReport(entries.get(reportOutboxKey('msg_retry')));
        expect(stored?.attempts).toBe(attempt);
        expect(stored?.dueAt).toBe(1_000 + attempt * 30_000);
      }
      await outbox.repair(1_000 + 4 * 30_000);

      expect(entries.has(reportOutboxKey('msg_retry'))).toBe(false);
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('repairs large backlogs in repair-sized chunks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const batches: CloudAgentQueueReport[][] = [];
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {},
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              batches.push(messages.map(message => message.body));
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      const total = REPORT_REPAIR_CHUNK_SIZE * 2 + 10;
      for (let index = 0; index < total; index++) {
        const report = quotaReport(`msg_${index}`);
        entries.set(reportOutboxKey(report.run.messageId), {
          report,
          obligationId: `obligation-${index}`,
          attempts: 0,
          dueAt: 1_000,
        });
      }

      await outbox.repair(1_000);

      expect(batches.flat()).toHaveLength(total);
      expect(batches.map(batch => batch.length)).toEqual([
        REPORT_REPAIR_CHUNK_SIZE,
        REPORT_REPAIR_CHUNK_SIZE,
        10,
      ]);
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('splits large reports so every batch stays within the byte limit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const batches: CloudAgentQueueReport[][] = [];
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {},
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              batches.push(messages.map(message => message.body));
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      for (let index = 0; index < REPORT_REPAIR_CHUNK_SIZE; index++) {
        const report = largeQuotaReport(`msg_large_${index}`);
        entries.set(reportOutboxKey(report.run.messageId), {
          report,
          obligationId: `obligation-${index}`,
          attempts: 0,
          dueAt: 1_000,
        });
      }

      await outbox.repair(1_000);

      expect(batches.flat()).toHaveLength(REPORT_REPAIR_CHUNK_SIZE);
      expect(batches.length).toBeGreaterThan(1);
      const encoder = new TextEncoder();
      for (const batch of batches) {
        const bytes = batch.reduce(
          (total, report) => total + encoder.encode(JSON.stringify(report)).byteLength,
          0
        );
        expect(bytes).toBeLessThanOrEqual(REPORT_QUEUE_BATCH_MAX_BYTES);
        expect(batch.length).toBeLessThan(REPORT_REPAIR_CHUNK_SIZE);
      }
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not duplicate a delivered batch when post-send cleanup fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const batches: CloudAgentQueueReport[][] = [];
      const sends: CloudAgentQueueReport[] = [];
      const bulk = storage as unknown as { delete: (keys: unknown) => Promise<unknown> };
      const originalDelete = bulk.delete;
      let failCleanup = true;
      bulk.delete = async keys => {
        if (failCleanup) {
          failCleanup = false;
          throw new Error('cleanup failed');
        }
        return originalDelete(keys);
      };
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sends.push(report);
            },
            sendBatch: async (messages: { body: CloudAgentQueueReport }[]) => {
              batches.push(messages.map(message => message.body));
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      outbox.record(quotaReport('msg_a'));
      outbox.record(quotaReport('msg_b'));

      await outbox.repair(1_000);

      expect(batches).toHaveLength(1);
      expect(sends).toEqual([]);
      expect(outbox.pendingCount()).toBe(2);
      for (const key of entries.keys()) {
        if (!key.startsWith('report_outbox:')) continue;
        expect(parsePendingRunReport(entries.get(key))?.attempts).toBe(1);
      }

      await outbox.repair(31_000);

      expect(batches).toHaveLength(2);
      expect(sends).toEqual([]);
      expect(outbox.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send a report replaced while reserving attempts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const sent: CloudAgentQueueReport[] = [];
      const bulk = storage as unknown as { put: (entries: unknown) => Promise<void> };
      const originalPut = bulk.put;
      let obligation = 0;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sent.push(report);
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      bulk.put = async putEntries => {
        await originalPut(putEntries);
        outbox.record(quotaReport('msg_one'));
      };
      outbox.record(quotaReport('msg_one'));

      await outbox.repair(1_000);

      expect(sent).toEqual([]);
      expect(parsePendingRunReport(entries.get(reportOutboxKey('msg_one')))?.obligationId).toBe(
        'obligation-2'
      );
      expect(outbox.pendingCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips sending when invalidated while reserving attempts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { storage } = trackedMemoryStorage();
      const sent: CloudAgentQueueReport[] = [];
      const bulk = storage as unknown as { put: (entries: unknown) => Promise<void> };
      const originalPut = bulk.put;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sent.push(report);
            },
          }) as never,
      });
      bulk.put = async putEntries => {
        await originalPut(putEntries);
        outbox.invalidate();
      };
      outbox.record(quotaReport('msg_one'));

      await outbox.repair(1_000);

      expect(sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps index metadata for a replacement recorded during cleanup delete', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const sent: CloudAgentQueueReport[] = [];
      const bulk = storage as unknown as { delete: (keys: unknown) => Promise<unknown> };
      const originalDelete = bulk.delete;
      let obligation = 0;
      let replaced = false;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async (report: CloudAgentQueueReport) => {
              sent.push(report);
            },
          }) as never,
        createObligationId: () => `obligation-${++obligation}`,
      });
      bulk.delete = async keys => {
        const result = await originalDelete(keys);
        if (!replaced) {
          replaced = true;
          outbox.record(quotaReport('msg_one'));
        }
        return result;
      };
      outbox.record(quotaReport('msg_one'));

      await outbox.repair(1_000);

      expect(sent).toHaveLength(1);
      expect(parsePendingRunReport(entries.get(reportOutboxKey('msg_one')))?.obligationId).toBe(
        'obligation-2'
      );
      expect(outbox.pendingCount()).toBe(1);
      expect(outbox.nextDueAt()).toBe(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps index metadata for a replacement recorded during invalid entry cleanup', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const { entries, storage } = trackedMemoryStorage();
      const badKey = reportOutboxKey('msg_one');
      entries.set(badKey, { report: {}, obligationId: 'bad', attempts: 0, dueAt: 1 });
      const bulk = storage as unknown as { delete: (keys: unknown) => Promise<unknown> };
      const originalDelete = bulk.delete;
      let replaced = false;
      const outbox = createReportOutbox({
        storage,
        getQueue: () =>
          ({
            send: async () => {},
          }) as never,
        createObligationId: () => 'obligation-1',
      });
      bulk.delete = async keys => {
        const result = await originalDelete(keys);
        if (!replaced) {
          replaced = true;
          outbox.record(quotaReport('msg_one'));
        }
        return result;
      };

      await outbox.repair(1_000);

      expect(parsePendingRunReport(entries.get(badKey))?.obligationId).toBe('obligation-1');
      expect(outbox.pendingCount()).toBe(1);
      expect(outbox.nextDueAt()).toBe(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates oversized messages and splits at the message-count limit', () => {
    const parsed = {
      report: quotaReport('msg_a'),
      obligationId: 'obligation-1',
      attempts: 0,
      dueAt: 1_000,
    };
    const oversized = { key: 'oversized', parsed, bytes: REPORT_QUEUE_MAX_MESSAGE_BYTES + 1 };
    const normal = { key: 'normal', parsed, bytes: 1 };
    const oversizedBatches = planSendBatches([normal, oversized, normal]);
    expect(oversizedBatches.map(batch => batch.map(entry => entry.key))).toEqual([
      ['normal'],
      ['oversized'],
      ['normal'],
    ]);

    const many = Array.from({ length: REPORT_QUEUE_BATCH_MAX_MESSAGES + 1 }, (_, index) => ({
      key: `msg_${index}`,
      parsed,
      bytes: 1,
    }));
    expect(planSendBatches(many).map(batch => batch.length)).toEqual([
      REPORT_QUEUE_BATCH_MAX_MESSAGES,
      1,
    ]);
  });
});

describe('report outbox compute account limit compatibility', () => {
  it('parses a persisted report carrying the dedicated quota code and reason', () => {
    const report = quotaReport();
    const pending = {
      report,
      obligationId: 'obligation-1',
      attempts: 0,
      dueAt: 1,
    };

    expect(parsePendingRunReport(pending)).toEqual(pending);
  });

  it('replays a persisted quota report from the outbox after the reader is compatible', async () => {
    const { entries, storage } = memoryStorage();
    const sent: CloudAgentQueueReport[] = [];
    const outbox = createReportOutbox({
      storage,
      getQueue: () =>
        ({
          send: async (report: CloudAgentQueueReport) => {
            sent.push(report);
          },
        }) as never,
      createObligationId: () => 'obligation-1',
    });
    const report = quotaReport();

    outbox.record(report);
    const stored = entries.get(reportOutboxKey(report.run.messageId));
    expect(parsePendingRunReport(stored)?.report.run).toMatchObject({
      failureCode: 'compute_account_limit_reached',
      failureReason: 'compute_account_limit_reached',
    });

    await outbox.repair(Date.now() + 1_000);

    expect(sent).toEqual([report]);
    expect(entries.has(reportOutboxKey(report.run.messageId))).toBe(false);
  });
});
