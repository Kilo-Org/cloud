import { describe, expect, it, vi } from 'vitest';
import {
  CloudAgentQueueReportSchema,
  type CloudAgentQueueReport,
} from '@kilocode/worker-utils/cloud-agent-queue-report';
import {
  REPORT_OUTBOX_MAX_ENTRIES,
  createReportOutbox,
  parsePendingRunReport,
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

function memoryStorage() {
  const entries = new Map<string, unknown>();
  return {
    entries,
    storage: {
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
    } as unknown as DurableObjectStorage,
  };
}

function trackedMemoryStorage() {
  const { entries, storage } = memoryStorage();
  const counts = { list: 0, get: 0, put: 0, delete: 0 };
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
