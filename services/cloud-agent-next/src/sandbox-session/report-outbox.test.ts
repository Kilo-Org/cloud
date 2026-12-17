import { describe, expect, it } from 'vitest';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { createReportOutbox, parsePendingRunReport, reportOutboxKey } from './report-outbox.js';

const occurredAt = '2026-12-15T12:00:00.000Z';

function quotaReport(): CloudAgentQueueReport {
  return {
    version: 1,
    type: 'run.state',
    occurredAt,
    session: { cloudAgentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc' },
    run: {
      messageId: 'msg_quota',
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
