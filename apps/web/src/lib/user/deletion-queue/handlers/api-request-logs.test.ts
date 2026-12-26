import { eq } from 'drizzle-orm';
import {
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import { UserDeletionStepKey } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/api-request-log');
  return { ...actual, deleteApiRequestLogBlobs: jest.fn() };
});

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);
const CANARY_MARKER = 'canary-request-log@example.com';

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: 'req-api-request-logs',
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

function stepWith(progress: Record<string, unknown> = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    status: 'running',
    progress_json: progress,
  } as unknown as UserDeletionStep;
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsMock.mockReset();
    deleteBlobsMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns not_applicable when the user has no API request logs', async () => {
    const user = await insertTestUser();

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes the user R2 blobs before deleting only that user database rows', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const createdAt = '2026-01-02T03:04:05.000Z';
    const rows = [
      {
        id: crypto.randomUUID(),
        created_at: createdAt,
        kilo_user_id: user.id,
        requested_model: 'test/model',
      },
      {
        id: crypto.randomUUID(),
        created_at: createdAt,
        kilo_user_id: user.id,
        requested_model: 'test/model',
      },
      {
        id: crypto.randomUUID(),
        created_at: createdAt,
        kilo_user_id: other.id,
        requested_model: 'test/model',
      },
    ];
    await db.insert(api_request_log_2).values(rows);

    let rowsRemainingDuringBlobDelete = -1;
    deleteBlobsMock.mockImplementation(async keys => {
      expect([...keys].sort()).toEqual(rows.slice(0, 2).map(apiRequestLogBlobKey).sort());
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, user.id));
      rowsRemainingDuringBlobDelete = remaining.length;
    });

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(rowsRemainingDuringBlobDelete).toBe(2);
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    const remainingUserRows = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, user.id));
    expect(remainingUserRows).toHaveLength(0);
    const remainingOtherRows = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, other.id));
    expect(remainingOtherRows).toHaveLength(1);
  });

  it('drains more than one bounded batch per invocation', async () => {
    const user = await insertTestUser();
    const createdAt = '2026-01-02T03:04:05.000Z';
    const values = Array.from({ length: 12 }, () => ({
      id: crypto.randomUUID(),
      created_at: createdAt,
      kilo_user_id: user.id,
      requested_model: 'test/model',
    }));
    await db.insert(api_request_log_2).values(values);

    const batchSizes: number[] = [];
    deleteBlobsMock.mockImplementation(async keys => {
      batchSizes.push(keys.length);
    });

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 12 } });
    expect(batchSizes).toEqual([10, 2]);
    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, user.id));
    expect(remaining).toHaveLength(0);
  });

  it('retries without deleting database rows when storage deletion fails', async () => {
    const user = await insertTestUser();
    const createdAt = '2026-01-02T03:04:05.000Z';
    await db.insert(api_request_log_2).values({
      id: crypto.randomUUID(),
      created_at: createdAt,
      kilo_user_id: user.id,
      requested_model: 'test/model',
    });
    deleteBlobsMock.mockRejectedValueOnce(new Error(`storage unavailable for ${CANARY_MARKER}`));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const first = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(first).toMatchObject({
      kind: 'retry',
      errorCode: 'api_request_logs_blob_delete_failed',
    });
    expect(JSON.stringify(first)).not.toContain(CANARY_MARKER);
    const logged = [errorSpy, warnSpy, logSpy]
      .flatMap(spy => spy.mock.calls)
      .flat()
      .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
      .join('\n');
    expect(logged).not.toContain(CANARY_MARKER);
    const rowsAfterFailure = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, user.id));
    expect(rowsAfterFailure).toHaveLength(1);

    const second = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });
    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
  });

  it.each(['57014', '55P03', '40001', '40P01'])(
    'maps PostgreSQL SQLSTATE %s to a retry outcome',
    async code => {
      const user = await insertTestUser();
      const transactionSpy = jest
        .spyOn(db, 'transaction')
        .mockRejectedValueOnce(Object.assign(new Error('transaction failed'), { code }));

      const outcome = await handleApiRequestLogs({
        request: { user_id: user.id } as UserDeletionRequest,
        step: stepWith(),
        context: handlerContext(),
      });

      expect(outcome).toMatchObject({
        kind: 'retry',
        errorCode: 'api_request_logs_db_retry',
      });
      expect(transactionSpy).toHaveBeenCalledTimes(1);
    }
  );
});
