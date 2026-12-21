import fs from 'node:fs';
import path from 'node:path';
import { getWorkerDb } from '@kilocode/db/client';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  REVIEW_COLLECTION_METRIC,
  REVIEW_OPEN_METRIC,
  REVIEW_OUTCOME_METRIC,
  REVIEW_PUBLICATION_METRIC,
  REVIEW_REASON_METRIC,
  REVIEW_START_METRIC,
  assembleReviewOutcome,
  classifyReviewReason,
  collectCodeReviewOpenStock,
  collectCodeReviewOutcome,
  reviewOpenCountsQuery,
  reviewOutcomeStatusQuery,
  reviewPublicationQuery,
  reviewStartedLatencyQuery,
  reviewTerminalMissingOutcomeTimeQuery,
  reviewWindow,
  REVIEW_BUCKET_MINUTES,
  type ReviewWindow,
} from './review-health-aggregate';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {}, readDb: {} }));

const window: ReviewWindow = {
  start: '2026-02-01T00:05:00.000Z',
  end: '2026-02-01T00:10:00.000Z',
};

const expectedEnvironment = process.env.VERCEL_ENV ?? null;

const zeroLatency = {
  startedSampleCount: 0,
  startedWithinFiveMinutes: 0,
  p95WaitMs: null,
};

const zeroOpenCounts = {
  pendingCount: 0,
  pendingOverFiveMinutes: 0,
  oldestPendingAgeMs: null,
  staleQueuedClaimCount: 0,
  runningOverNinetyMinutes: 0,
};

const zeroPublicationCounts = { missingPublication: 0, coverageUnknown: 0 };

const usageDb = () => getWorkerDb('postgres://unused:unused@localhost:0/unused');

type FakeResults = {
  statusRows?: unknown[] | Error;
  latencyRow?: unknown;
  publicationRow?: unknown;
  openCounts?: unknown;
  terminalMissing?: number;
};

function fakeDatabase(results: FakeResults, deferred = false) {
  const started: string[] = [];
  const releases: Array<() => void> = [];
  return {
    started,
    releaseAll() {
      for (const release of releases.splice(0)) release();
    },
    select(selection: Record<string, unknown>) {
      const isTerminalMissing = 'terminalMissingOutcomeTime' in selection;
      const isLatency = 'startedSampleCount' in selection;
      const isPublication = 'missingPublication' in selection;
      const chain: {
        hasGroup: boolean;
        from: () => unknown;
        where: () => unknown;
        leftJoin: () => unknown;
        groupBy: () => unknown;
        then: (
          resolve: (value: unknown[]) => unknown,
          reject: (reason: unknown) => unknown
        ) => unknown;
      } = {
        hasGroup: false,
        from: () => chain,
        where: () => chain,
        leftJoin: () => chain,
        groupBy: () => {
          chain.hasGroup = true;
          return chain;
        },
        then: (resolve, reject) => {
          const settle = () => {
            if (chain.hasGroup) {
              if (results.statusRows instanceof Error) return reject(results.statusRows);
              return resolve(results.statusRows ?? []);
            }
            if (isTerminalMissing) {
              return resolve([{ terminalMissingOutcomeTime: results.terminalMissing ?? 0 }]);
            }
            const value = isLatency
              ? results.latencyRow
              : isPublication
                ? (results.publicationRow ?? zeroPublicationCounts)
                : results.openCounts;
            if (value instanceof Error) return reject(value);
            return resolve([value]);
          };
          if (!deferred) return settle();
          started.push(
            isTerminalMissing
              ? 'terminalMissing'
              : isLatency
                ? 'latency'
                : isPublication
                  ? 'publication'
                  : chain.hasGroup
                    ? 'status'
                    : 'open'
          );
          return new Promise<void>(done => {
            releases.push(() => {
              settle();
              done();
            });
          });
        },
      };
      return chain;
    },
  };
}

const outcomeRow = (input: {
  status: string;
  terminalReason: string | null;
  rowCount: number;
}) => ({ ...input, durationCount: 0, durationMs: 0 });

describe('review outcome assembly', () => {
  it('classifies benign, system and unknown and collapses unrecognized into one bounded row', () => {
    const { headline, reasons } = assembleReviewOutcome([
      outcomeRow({ status: 'completed', terminalReason: null, rowCount: 2 }),
      outcomeRow({ status: 'failed', terminalReason: 'model_not_found', rowCount: 1 }),
      outcomeRow({ status: 'failed', terminalReason: 'sandbox_error', rowCount: 1 }),
      outcomeRow({ status: 'cancelled', terminalReason: 'superseded', rowCount: 1 }),
      outcomeRow({ status: 'failed', terminalReason: null, rowCount: 1 }),
      outcomeRow({ status: 'failed', terminalReason: 'unrecognized_reason', rowCount: 1 }),
      outcomeRow({ status: 'interrupted', terminalReason: 'unknown', rowCount: 1 }),
    ]);

    expect(headline).toEqual({ completed: 2, failed: 4, cancelled: 1, interrupted: 1 });
    expect(reasons).toEqual([
      { reason: 'model_not_found', reasonClass: 'benign', count: 1 },
      { reason: 'sandbox_error', reasonClass: 'system', count: 1 },
      { reason: 'superseded', reasonClass: 'benign', count: 1 },
      { reason: 'unknown', reasonClass: 'unknown', count: 1 },
      { reason: 'unrecognized', reasonClass: 'unknown', count: 2 },
    ]);
    const classSum = reasons.reduce((sum, row) => sum + row.count, 0);
    expect(classSum).toBe(headline.failed + headline.cancelled + headline.interrupted);
    const benign = reasons
      .filter(row => row.reasonClass === 'benign')
      .reduce((sum, row) => sum + row.count, 0);
    const system = reasons
      .filter(row => row.reasonClass === 'system')
      .reduce((sum, row) => sum + row.count, 0);
    const unknown = reasons
      .filter(row => row.reasonClass === 'unknown')
      .reduce((sum, row) => sum + row.count, 0);
    expect({ benign, system, unknown }).toEqual({ benign: 2, system: 1, unknown: 3 });
  });

  it('does not count a status outside the four terminals', () => {
    const { headline, reasons } = assembleReviewOutcome([
      outcomeRow({ status: 'completed', terminalReason: null, rowCount: 1 }),
      outcomeRow({ status: 'pending', terminalReason: null, rowCount: 5 }),
      outcomeRow({ status: 'still_queued', terminalReason: null, rowCount: 3 }),
      outcomeRow({ status: 'completed', terminalReason: null, rowCount: 4 }),
    ]);

    expect(headline).toEqual({ completed: 5, failed: 0, cancelled: 0, interrupted: 0 });
    expect(reasons).toEqual([]);
  });

  it('returns explicit zeros and no reasons for a zero window', () => {
    const { headline, reasons, durationCount, durationMs } = assembleReviewOutcome([]);
    expect(headline).toEqual({ completed: 0, failed: 0, cancelled: 0, interrupted: 0 });
    expect(reasons).toEqual([]);
    expect({ durationCount, durationMs }).toEqual({ durationCount: 0, durationMs: 0 });
  });

  it('sums valid completed review runtimes across reason groups', () => {
    const result = assembleReviewOutcome([
      {
        status: 'completed',
        terminalReason: null,
        rowCount: 3,
        durationCount: 2,
        durationMs: 80000,
      },
      { status: 'failed', terminalReason: 'timeout', rowCount: 1, durationCount: 0, durationMs: 0 },
    ]);
    expect(result).toMatchObject({ durationCount: 2, durationMs: 80000 });
  });

  it('keeps literal unknown out of system and out of a merged unrecognized row', () => {
    expect(classifyReviewReason('unknown')).toBe('unknown');
    expect(classifyReviewReason('unrecognized')).toBe('unknown');
    expect(classifyReviewReason('model_not_found')).toBe('benign');
    expect(classifyReviewReason('superseded')).toBe('benign');
    expect(classifyReviewReason('sandbox_error')).toBe('system');
  });

  it('treats only explicitly BYOK invalid requests as benign', () => {
    expect(classifyReviewReason('assistant_invalid_request_byok')).toBe('benign');
    expect(classifyReviewReason('assistant_invalid_request')).toBe('system');
  });

  it('counts a confirmed account quota outside the system failures', () => {
    expect(classifyReviewReason('assistant_account_quota_exceeded')).toBe('benign');
    expect(classifyReviewReason('compute_account_limit_reached')).toBe('benign');
    // An unattributed limit stays a system failure, and so does a managed one:
    // ownership alone is not proof of a quota.
    expect(classifyReviewReason('assistant_rate_limited')).toBe('system');
    expect(classifyReviewReason('assistant_rate_limited_managed')).toBe('system');
  });

  it('reports a confirmed account quota as a benign failed-review reason', () => {
    const { headline, reasons } = assembleReviewOutcome([
      outcomeRow({
        status: 'failed',
        terminalReason: 'assistant_account_quota_exceeded',
        rowCount: 2,
      }),
      outcomeRow({ status: 'failed', terminalReason: 'assistant_rate_limited', rowCount: 1 }),
    ]);

    expect(headline).toEqual({ completed: 0, failed: 3, cancelled: 0, interrupted: 0 });
    expect(reasons).toEqual([
      { reason: 'assistant_account_quota_exceeded', reasonClass: 'benign', count: 2 },
      { reason: 'assistant_rate_limited', reasonClass: 'system', count: 1 },
    ]);
  });
});

describe('review window', () => {
  it('closes the 5-minute bucket after a two-minute reporting allowance', () => {
    expect(reviewWindow(new Date('2026-02-01T00:10:00.000Z'))).toEqual({
      start: '2026-02-01T00:00:00.000Z',
      end: '2026-02-01T00:05:00.000Z',
    });
    expect(reviewWindow(new Date('2026-02-01T00:12:00.000Z'))).toEqual({
      start: '2026-02-01T00:05:00.000Z',
      end: '2026-02-01T00:10:00.000Z',
    });
  });

  it('keeps the Vercel schedule cadence equal to the bucket width', () => {
    const config = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8')) as {
      schedules: Record<string, { path: string; schedule: string }>;
    };
    const schedule = Object.values(config.schedules).find(
      entry => entry.path === '/api/cron/code-review-outcome-aggregate'
    )?.schedule;
    expect(schedule).toBe(`*/${REVIEW_BUCKET_MINUTES} * * * *`);
  });
});

describe('review SQL allowlist', () => {
  it('queries only cloud_agent_code_reviews and never the attempts table', () => {
    const databases = [
      reviewOutcomeStatusQuery(usageDb() as never, window).toSQL(),
      reviewStartedLatencyQuery(usageDb() as never, window).toSQL(),
      reviewOpenCountsQuery(usageDb() as never).toSQL(),
      reviewTerminalMissingOutcomeTimeQuery(usageDb() as never).toSQL(),
    ];

    for (const query of databases) {
      expect(query.sql).not.toContain('cloud_agent_code_review_attempts');
    }
  });

  it('matches the terminal-missing index predicate in the WHERE clause', () => {
    const query = reviewTerminalMissingOutcomeTimeQuery(usageDb() as never).toSQL();

    expect(query.sql).toMatch(/"status" in \(\$\d+, \$\d+, \$\d+, \$\d+\)/);
    expect(query.sql).toMatch(/"completed_at" is null/);
  });

  it('joins only the latest attempt for completed reviews in the publication window', () => {
    const query = reviewPublicationQuery(usageDb() as never, window).toSQL();

    expect(query.sql).toContain('left join "cloud_agent_code_review_attempts"');
    expect(query.sql).toContain(
      '"cloud_agent_code_review_attempts"."attempt_number" = (select max(latest_attempt.attempt_number) from cloud_agent_code_review_attempts latest_attempt where latest_attempt.code_review_id = "cloud_agent_code_reviews"."id")'
    );
    expect(query.sql).toContain('"status" = $');
    expect(query.sql).toContain('"completed_at" >=');
    expect(query.sql).toContain('"completed_at" <');
    expect(query.sql).toContain('"publication_status" = \'missing\'');
    expect(query.sql).toContain('"publication_status" = \'unknown\'');
  });

  it('aggregates only nonnegative completed review runtimes excluding queue wait', () => {
    const query = reviewOutcomeStatusQuery(usageDb() as never, window).toSQL();
    expect(query.sql).toContain('"completed_at" - "started_at"');
    expect(query.sql).toContain('"status" = \'completed\'');
    expect(query.sql).toContain('"completed_at" >= "started_at"');
  });

  it('restricts the open-stock scan to non-terminal statuses in the WHERE clause', () => {
    const query = reviewOpenCountsQuery(usageDb() as never).toSQL();

    expect(query.sql).toMatch(/"status" in \(\$\d+, \$\d+, \$\d+\)/);
  });
});

describe('review collection wiring', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  function loggedRecords(): Record<string, unknown>[] {
    return logSpy.mock.calls.map(([line]) => JSON.parse(line as string));
  }

  it('logs one outcome, one start and one publication for the closed bucket and no reason rows', async () => {
    const database = fakeDatabase({ statusRows: [], latencyRow: zeroLatency });

    const status = await collectCodeReviewOutcome(
      new Date('2026-02-01T00:12:00.000Z'),
      database as never
    );

    expect(status).toBe('complete');
    expect(logSpy).toHaveBeenCalledTimes(3);
    const records = loggedRecords();
    expect(records.map(record => record.metric)).toEqual([
      REVIEW_OUTCOME_METRIC,
      REVIEW_START_METRIC,
      REVIEW_PUBLICATION_METRIC,
    ]);
    for (const record of records) {
      expect(record.observedAt).toBe('2026-02-01T00:12:00.000Z');
      expect(record.windowStart).toBe('2026-02-01T00:05:00.000Z');
      expect(record.windowEnd).toBe('2026-02-01T00:10:00.000Z');
    }
    const outcome = records[0];
    expect(outcome).toMatchObject({
      completed: 0,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
      durationCount: 0,
      durationMs: 0,
    });
    expect(outcome).not.toHaveProperty('reason');
    expect(outcome).not.toHaveProperty('reasonClass');
    expect(outcome).not.toHaveProperty('windowMinutes');
    const start = records[1];
    expect(start).toMatchObject({ started: 0, startedWithinFiveMinutes: 0, p95WaitMs: null });
    expect(records[2]).toMatchObject({ missingPublication: 0, coverageUnknown: 0 });
    expect(records[2]).not.toHaveProperty('completed');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('emits explicit publication counts when the window has missing and unknown reviews', async () => {
    const database = fakeDatabase({
      statusRows: [],
      latencyRow: zeroLatency,
      publicationRow: { missingPublication: 1, coverageUnknown: 3 },
    });

    const status = await collectCodeReviewOutcome(
      new Date('2026-02-01T00:12:00.000Z'),
      database as never
    );

    expect(status).toBe('complete');
    const records = loggedRecords();
    expect(records[records.length - 1]).toMatchObject({
      metric: REVIEW_PUBLICATION_METRIC,
      missingPublication: 1,
      coverageUnknown: 3,
    });
  });

  it('logs the outcome row and only a review_reason breakdown when reasons are present', async () => {
    const database = fakeDatabase({
      statusRows: [
        outcomeRow({ status: 'failed', terminalReason: 'sandbox_error', rowCount: 2 }),
        outcomeRow({ status: 'cancelled', terminalReason: 'model_not_found', rowCount: 1 }),
      ],
      latencyRow: zeroLatency,
    });

    const status = await collectCodeReviewOutcome(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );

    expect(status).toBe('complete');
    const records = loggedRecords();
    expect(records.map(record => record.metric)).toEqual([
      REVIEW_OUTCOME_METRIC,
      REVIEW_REASON_METRIC,
      REVIEW_REASON_METRIC,
      REVIEW_START_METRIC,
      REVIEW_PUBLICATION_METRIC,
    ]);
    const outcome = records[0];
    expect(outcome).toMatchObject({ failed: 2, cancelled: 1, completed: 0, interrupted: 0 });
    expect(outcome).not.toHaveProperty('reasonCounts');
    expect(records[1]).toMatchObject({
      reason: 'model_not_found',
      reasonClass: 'benign',
      count: 1,
      observedAt: '2026-02-01T00:10:00.000Z',
    });
    expect(records[2]).toMatchObject({
      reason: 'sandbox_error',
      reasonClass: 'system',
      count: 2,
    });
  });

  it('emits sum and sample count, not an average of bucket averages', async () => {
    const database = fakeDatabase({
      statusRows: [
        {
          status: 'completed',
          terminalReason: null,
          rowCount: 3,
          durationCount: 2,
          durationMs: 80000,
        },
      ],
      latencyRow: zeroLatency,
    });

    await collectCodeReviewOutcome(new Date('2026-02-01T00:12:00.000Z'), database as never);
    expect(loggedRecords()[0]).toMatchObject({ durationCount: 2, durationMs: 80000 });
  });

  it('still logs the start row and one outcome collection error when the status query throws', async () => {
    const database = fakeDatabase({ statusRows: new Error('boom'), latencyRow: zeroLatency });

    const status = await collectCodeReviewOutcome(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );

    expect(status).toBe('failed');
    const records = loggedRecords();
    expect(records.map(record => record.metric)).toEqual([
      REVIEW_START_METRIC,
      REVIEW_PUBLICATION_METRIC,
    ]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const error = JSON.parse(errorSpy.mock.calls[0]?.[0] as string);
    expect(error).toEqual({
      metric: REVIEW_COLLECTION_METRIC,
      collector: REVIEW_OUTCOME_METRIC,
      environment: expectedEnvironment,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
    });
  });

  it('still logs the outcome row and one start collection error when the latency query throws', async () => {
    const database = fakeDatabase({ statusRows: [], latencyRow: new Error('boom') });

    const status = await collectCodeReviewOutcome(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );

    expect(status).toBe('failed');
    const records = loggedRecords();
    expect(records.map(record => record.metric)).toEqual([
      REVIEW_OUTCOME_METRIC,
      REVIEW_PUBLICATION_METRIC,
    ]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const error = JSON.parse(errorSpy.mock.calls[0]?.[0] as string);
    expect(error).toEqual({
      metric: REVIEW_COLLECTION_METRIC,
      collector: REVIEW_START_METRIC,
      environment: expectedEnvironment,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
    });
  });

  it('reports a failed publication collection without suppressing the sibling outcome and start rows', async () => {
    const database = fakeDatabase({
      statusRows: [],
      latencyRow: zeroLatency,
      publicationRow: new Error('boom'),
    });

    const status = await collectCodeReviewOutcome(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );

    expect(status).toBe('failed');
    const records = loggedRecords();
    expect(records.map(record => record.metric)).toEqual([
      REVIEW_OUTCOME_METRIC,
      REVIEW_START_METRIC,
    ]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const error = JSON.parse(errorSpy.mock.calls[0]?.[0] as string);
    expect(error).toEqual({
      metric: REVIEW_COLLECTION_METRIC,
      collector: REVIEW_PUBLICATION_METRIC,
      environment: expectedEnvironment,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
    });
  });

  it('emits a renamed open-stock snapshot with explicit zeros', async () => {
    const database = fakeDatabase({ openCounts: zeroOpenCounts, terminalMissing: 0 });

    const status = await collectCodeReviewOpenStock(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );

    expect(status).toBe('complete');
    expect(logSpy).toHaveBeenCalledTimes(1);
    const record = JSON.parse(logSpy.mock.calls[0]?.[0] as string);
    expect(record).toEqual({
      metric: REVIEW_OPEN_METRIC,
      environment: expectedEnvironment,
      observedAt: '2026-02-01T00:10:00.000Z',
      pending: 0,
      pendingOverFiveMinutes: 0,
      oldestPendingAgeMs: null,
      staleQueued: 0,
      runningOverNinetyMinutes: 0,
      missingCompletedAt: 0,
    });
    expect(record).not.toHaveProperty('windowStart');
    expect(record).not.toHaveProperty('pendingCount');
  });

  it('defaults both collectors to readDb for read-only queries', async () => {
    const database = fakeDatabase({
      statusRows: [],
      latencyRow: zeroLatency,
      openCounts: zeroOpenCounts,
      terminalMissing: 0,
    });
    Object.assign(readDb as object, database);

    const outcome = await collectCodeReviewOutcome(new Date('2026-02-01T00:12:00.000Z'));
    const openStock = await collectCodeReviewOpenStock(new Date('2026-02-01T00:10:00.000Z'));

    expect(outcome).toBe('complete');
    expect(openStock).toBe('complete');
  });

  it('starts all outcome queries concurrently', async () => {
    const database = fakeDatabase({ statusRows: [], latencyRow: zeroLatency }, true);

    const promise = collectCodeReviewOutcome(
      new Date('2026-02-01T00:12:00.000Z'),
      database as never
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(database.started.sort()).toEqual(['latency', 'publication', 'status']);
    database.releaseAll();
    await expect(promise).resolves.toBe('complete');
  });

  it('starts both open-stock queries concurrently', async () => {
    const database = fakeDatabase({ openCounts: zeroOpenCounts, terminalMissing: 0 }, true);

    const promise = collectCodeReviewOpenStock(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(database.started.sort()).toEqual(['open', 'terminalMissing']);
    database.releaseAll();
    await expect(promise).resolves.toBe('complete');
  });

  it('emits one review_open collection error and no open row when a query throws', async () => {
    const database = fakeDatabase({ openCounts: new Error('boom') });

    const status = await collectCodeReviewOpenStock(
      new Date('2026-02-01T00:10:00.000Z'),
      database as never
    );

    expect(status).toBe('failed');
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const record = JSON.parse(errorSpy.mock.calls[0]?.[0] as string);
    expect(record).toEqual({
      metric: REVIEW_COLLECTION_METRIC,
      collector: REVIEW_OPEN_METRIC,
      environment: expectedEnvironment,
      observedAt: '2026-02-01T00:10:00.000Z',
      status: 'failed',
    });
  });
});
