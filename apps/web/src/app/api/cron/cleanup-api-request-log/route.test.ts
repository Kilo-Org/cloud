import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    exception_name: error instanceof Error ? error.name : 'UnknownError',
  })),
  emitScheduledJobEvent: jest.fn(),
}));

const mockR2Objects = new Map<string, string>();
const mockR2Send = jest.fn(
  async (command: {
    constructor: { name: string };
    input: {
      Bucket: string;
      Key?: string;
      Body?: string;
      Delete?: { Objects?: { Key?: string }[] };
    };
  }) => {
    const name = command.constructor.name;
    if (name === 'PutObjectCommand' && command.input.Key !== undefined) {
      mockR2Objects.set(command.input.Key, command.input.Body ?? '');
    }
    if (name === 'DeleteObjectsCommand') {
      for (const object of command.input.Delete?.Objects ?? []) {
        if (object.Key !== undefined) mockR2Objects.delete(object.Key);
      }
    }
    return {};
  }
);

jest.mock('@kilocode/web-shared/lib/r2/create-client', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/create-client');
  return { ...actual, createR2Client: jest.fn(() => ({ send: mockR2Send })) };
});

import { ai_gateway_request_logging_opt_ins, api_request_log_2 } from '@kilocode/db/schema';
import { getRequestLoggingOptIns } from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import {
  apiRequestLogBlobKey,
  uploadApiRequestLogBlob,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

const BATCH_SIZE = 2_500;
const MAX_BATCHES_PER_RUN = 40;
const TIME_BUDGET_MS = 120_000;

function daysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString();
}

function makeRequest(headers?: Record<string, string>) {
  return new NextRequest('http://localhost:3000/api/cron/cleanup-api-request-log', {
    method: 'GET',
    headers,
  });
}

function logRecord(created_at: string) {
  return {
    id: crypto.randomUUID(),
    created_at,
    kilo_user_id: 'cleanup-test-user',
    requested_model: 'test/model',
  };
}

async function insertApiRequestLogRecord(created_at: string) {
  const [row] = await db.insert(api_request_log_2).values(logRecord(created_at)).returning();
  return row;
}

async function insertApiRequestLogRecords(count: number, created_at: string) {
  await db.execute(sql`
    INSERT INTO ${api_request_log_2} (id, created_at, kilo_user_id, requested_model)
    SELECT gen_random_uuid(), ${created_at}::timestamptz, 'cleanup-test-user', 'test/model'
    FROM generate_series(1, ${count})
  `);
}

type FakeBatch = {
  statements: string[];
  deleteWhere: jest.Mock;
  selectLimit: jest.Mock;
};

function mockBatches(
  selectRows: (call: number) => { id: string; created_at: string }[],
  rowCount: number
): { transaction: jest.SpyInstance; batches: FakeBatch[] } {
  const dialect = new PgDialect();
  const batches: FakeBatch[] = [];
  const transaction = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
    const callIndex = batches.length;
    const statements: string[] = [];
    const deleteWhere = jest.fn(async () => ({ rowCount }));
    const selectLimit = jest.fn(async () => selectRows(callIndex));
    const fakeBatch: FakeBatch = { statements, deleteWhere, selectLimit };
    batches.push(fakeBatch);
    const tx = {
      execute: jest.fn(async (query: unknown) => {
        statements.push(dialect.sqlToQuery(query as never).sql);
        return { rows: [] };
      }),
      select: jest.fn(() => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: selectLimit,
            }),
            // The opt-in cleanup transaction locks its row and finds none here.
            for: jest.fn(async () => []),
          }),
        }),
      })),
      delete: jest.fn(() => ({ where: deleteWhere })),
    };
    return callback(tx as never);
  });
  return { transaction, batches };
}

describe('GET /api/cron/cleanup-api-request-log', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockR2Objects.clear();
    await db.delete(api_request_log_2).where(sql`true`);
    await db.delete(ai_gateway_request_logging_opt_ins).where(sql`true`);
  });

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without authorization header', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('returns zero deleted when table is empty', async () => {
    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.deletedCount).toBe(0);
    expect(body.deletedOptInCount).toBe(0);
    expect(body.batchSize).toBe(BATCH_SIZE);
    expect(body.batchesRun).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(body.timedOut).toBe(false);
    expect(body.cutoffDate).toEqual(expect.any(String));
    expect(body.timestamp).toEqual(expect.any(String));
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'succeeded',
      deleted_api_request_log_count: 0,
      deleted_request_logging_opt_in_count: 0,
      deleted_count: 0,
      batch_size: BATCH_SIZE,
      batches_run: 1,
      has_more: false,
      timed_out: false,
    });
  });

  it('deletes expired opt-ins while preserving future and non-expiring rules', async () => {
    const makeOptIn = (expires_at?: string) => ({
      id: crypto.randomUUID(),
      target_type: 'account' as const,
      target_id: `oauth/cleanup/${crypto.randomUUID()}`,
      reason: 'Investigate errors',
      added_by_email: 'admin@example.com',
      added_at: '2020-01-01T00:00:00.000Z',
      errors_only: true,
      ...(expires_at ? { expires_at } : {}),
    });
    const now = Date.now();
    const rules = [
      makeOptIn(new Date(now - 1).toISOString()),
      makeOptIn(new Date(now).toISOString()),
      makeOptIn(new Date(now + 60_000).toISOString()),
      makeOptIn(),
    ];
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: rules });

    const unauthorized = await GET(makeRequest());
    expect(unauthorized.status).toBe(401);
    expect(await getRequestLoggingOptIns()).toEqual(rules);

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deletedCount: 0, deletedOptInCount: 2 });
    expect(await getRequestLoggingOptIns()).toEqual(rules.slice(2));
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({ deleted_request_logging_opt_in_count: 2 })
    );
  });

  it('deletes records older than thirty days and preserves recent records', async () => {
    await insertApiRequestLogRecord(daysAgo(45));
    await insertApiRequestLogRecord(daysAgo(31));
    const recent = await insertApiRequestLogRecord(daysAgo(29));

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.deletedCount).toBe(2);
    expect(body.batchesRun).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(body.timedOut).toBe(false);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'succeeded',
        deleted_api_request_log_count: 2,
        deleted_count: 2,
        batches_run: 1,
        has_more: false,
        timed_out: false,
      })
    );

    const remaining = await db.select().from(api_request_log_2);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(recent.id);
  });

  it('deletes stored blobs for expired rows and preserves recent blobs', async () => {
    const expired = await insertApiRequestLogRecord(daysAgo(45));
    const recent = await insertApiRequestLogRecord(daysAgo(29));
    const expiredKey = apiRequestLogBlobKey(expired);
    const recentKey = apiRequestLogBlobKey(recent);
    const blob = { request: { model: 'test/model' }, response: null, error: null };
    expect(await uploadApiRequestLogBlob(expiredKey, blob)).toBeNull();
    expect(await uploadApiRequestLogBlob(recentKey, blob)).toBeNull();

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

    expect(response.status).toBe(200);
    expect((await response.json()).deletedCount).toBe(1);
    expect(mockR2Objects.has(expiredKey)).toBe(false);
    expect(mockR2Objects.has(recentKey)).toBe(true);
  });

  it('still enforces log retention when persisted opt-in state cannot be parsed', async () => {
    await insertApiRequestLogRecord(daysAgo(45));
    const recent = await insertApiRequestLogRecord(daysAgo(1));
    await db.insert(ai_gateway_request_logging_opt_ins).values({ opt_ins: [{ id: 'invalid' }] });

    await expect(GET(makeRequest({ authorization: 'Bearer cron-secret' }))).rejects.toThrow();

    const remaining = await db.select({ id: api_request_log_2.id }).from(api_request_log_2);
    expect(remaining).toEqual([{ id: recent.id }]);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'failed',
      exception_name: 'ZodError',
    });
  });

  it('drains a second batch when the first still has expired rows', async () => {
    await insertApiRequestLogRecords(BATCH_SIZE + 5, daysAgo(45));
    const recent1 = await insertApiRequestLogRecord(daysAgo(1));
    const recent2 = await insertApiRequestLogRecord(new Date().toISOString());

    const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.deletedCount).toBe(BATCH_SIZE + 5);
    expect(body.batchSize).toBe(BATCH_SIZE);
    expect(body.batchesRun).toBe(2);
    expect(body.hasMore).toBe(false);
    expect(body.timedOut).toBe(false);

    const remaining = await db.select().from(api_request_log_2);
    expect(remaining).toHaveLength(2);

    const remainingIds = remaining.map(row => row.id).sort();
    expect(remainingIds).toEqual(expect.arrayContaining([recent1.id, recent2.id]));
  });

  it('sets bounded statement and lock timeouts inside each batch transaction', async () => {
    const { transaction, batches } = mockBatches(() => [], 0);

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

      expect(response.status).toBe(200);
      expect(batches.filter(batch => batch.statements.length > 0)).toHaveLength(1);
      expect(batches[0].statements).toEqual([
        "SET LOCAL statement_timeout = '15000'; SET LOCAL lock_timeout = '5000'",
      ]);
    } finally {
      transaction.mockRestore();
    }
  });

  it('skips the delete statement when a batch selects no expired rows', async () => {
    const { transaction, batches } = mockBatches(() => [], 0);

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      expect(body.deletedCount).toBe(0);
      expect(body.hasMore).toBe(false);
      expect(batches[0].selectLimit).toHaveBeenCalledWith(BATCH_SIZE + 1);
      expect(batches[0].deleteWhere).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
  });

  it('stops at the per-run batch cap and reports remaining rows', async () => {
    const ids = Array.from({ length: BATCH_SIZE + 1 }, () => ({
      id: crypto.randomUUID(),
      created_at: daysAgo(45),
    }));
    const { transaction, batches } = mockBatches(() => ids, BATCH_SIZE);

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      const batchTransactions = batches.filter(batch => batch.statements.length > 0);
      expect(response.status).toBe(200);
      expect(transaction).toHaveBeenCalledTimes(MAX_BATCHES_PER_RUN + 1);
      expect(batchTransactions).toHaveLength(MAX_BATCHES_PER_RUN);
      expect(body.deletedCount).toBe(BATCH_SIZE * MAX_BATCHES_PER_RUN);
      expect(body.batchesRun).toBe(MAX_BATCHES_PER_RUN);
      expect(body.hasMore).toBe(true);
      expect(body.timedOut).toBe(false);
    } finally {
      transaction.mockRestore();
    }
  });

  it('stops once the time budget is spent and reports remaining rows', async () => {
    const ids = Array.from({ length: BATCH_SIZE + 1 }, () => ({
      id: crypto.randomUUID(),
      created_at: daysAgo(45),
    }));
    const { transaction } = mockBatches(() => ids, BATCH_SIZE);
    const startedAt = Date.now();
    const now = jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + TIME_BUDGET_MS);

    try {
      const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));
      const body = await response.json();

      expect(body.deletedCount).toBe(BATCH_SIZE);
      expect(body.batchesRun).toBe(1);
      expect(body.hasMore).toBe(true);
      expect(body.timedOut).toBe(false);
    } finally {
      now.mockRestore();
      transaction.mockRestore();
    }
  });

  it.each(['55P03', '57014'])(
    'stops cleanly on PostgreSQL %s timeout and still expires opt-ins',
    async code => {
      await insertApiRequestLogRecord(daysAgo(45));
      await db.insert(ai_gateway_request_logging_opt_ins).values({
        opt_ins: [
          {
            id: crypto.randomUUID(),
            target_type: 'account',
            target_id: `oauth/cleanup/${crypto.randomUUID()}`,
            reason: 'Investigate errors',
            added_by_email: 'admin@example.com',
            added_at: '2020-01-01T00:00:00.000Z',
            errors_only: true,
            expires_at: new Date(Date.now() - 1).toISOString(),
          },
        ],
      });
      const transaction = jest
        .spyOn(db, 'transaction')
        .mockRejectedValueOnce(Object.assign(new Error('canceling statement'), { code }));

      try {
        const response = await GET(makeRequest({ authorization: 'Bearer cron-secret' }));

        expect(response.status).toBe(500);
        const body = await response.json();
        expect(body.deletedCount).toBe(0);
        expect(body.deletedOptInCount).toBe(1);
        expect(body.batchesRun).toBe(1);
        expect(body.hasMore).toBe(true);
        expect(body.timedOut).toBe(true);
        expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
          outcome: 'failed',
          exception_name: 'Error',
        });
      } finally {
        transaction.mockRestore();
      }
    }
  );

  it('emits one failure event and preserves rejected database failure semantics', async () => {
    const transaction = jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(new Error('database unavailable'));

    await expect(GET(makeRequest({ authorization: 'Bearer cron-secret' }))).rejects.toThrow(
      'database unavailable'
    );
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'failed',
      exception_name: 'Error',
    });

    transaction.mockRestore();
  });
});
