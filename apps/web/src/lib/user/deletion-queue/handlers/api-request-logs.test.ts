jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/api-request-log');
  return { ...actual, deleteApiRequestLogBlobs: jest.fn() };
});

import { eq } from 'drizzle-orm';
import {
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);
const CANARY = 'CANARY-API-REQUEST-LOG-DO-NOT-LEAK';

function handlerContext(
  remainingMs: () => number = () => 60_000,
  signal: AbortSignal = new AbortController().signal
): DeletionHandlerContext {
  return {
    requestId: 'req-api-logs',
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs,
    signal,
  };
}

function logRow(kiloUserId: string, createdAt = '2026-01-01T00:00:00.000Z') {
  return {
    id: crypto.randomUUID(),
    created_at: createdAt,
    kilo_user_id: kiloUserId,
    requested_model: 'test-model',
  };
}

function step(progress_json: UserDeletionTaskProgress = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    progress_json,
  } as UserDeletionStep;
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsMock.mockReset();
    deleteBlobsMock.mockResolvedValue(undefined);
  });

  it('returns not_applicable for an authoritative absence without touching R2', async () => {
    const outcome = await handleApiRequestLogs({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'not_applicable',
      errorCode: 'authoritative_absence',
    });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user has no API request log rows', async () => {
    const user = await insertTestUser();

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes only the target user rows and their R2 blobs before the rows', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser({
      google_user_email: 'other-api-log-user@example.com',
    });
    const userRows = [
      logRow(user.id, '2026-01-01T00:00:00.000Z'),
      logRow(user.id, '2026-01-02T00:00:00.000Z'),
    ];
    const otherRow = logRow(otherUser.id);
    await db.insert(api_request_log_2).values([...userRows, otherRow]);

    deleteBlobsMock.mockImplementation(async () => {
      const rowsStillPresent = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, user.id));
      expect(rowsStillPresent).toHaveLength(userRows.length);
    });

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock).toHaveBeenCalledWith(userRows.map(apiRequestLogBlobKey), {
      signal: expect.any(AbortSignal),
    });

    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, otherUser.id))
    ).toEqual([expect.objectContaining({ id: otherRow.id })]);
  });

  it('keeps rows for an idempotent retry when R2 deletion fails without leaking the cause', async () => {
    const user = await insertTestUser();
    const [row] = await db.insert(api_request_log_2).values(logRow(user.id)).returning();
    if (!row) throw new Error('expected inserted API request log row');
    deleteBlobsMock.mockRejectedValueOnce(new Error(`${CANARY} request body fixture`));

    const failed = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: handlerContext(),
    });

    expect(failed).toEqual({
      kind: 'retry',
      errorCode: 'api_request_logs_cleanup_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(JSON.stringify(failed)).not.toContain(CANARY);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.id, row.id))
    ).toHaveLength(1);

    const retried = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: handlerContext(),
    });

    expect(retried).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.id, row.id))
    ).toHaveLength(0);
  });

  it('keeps draining when a row is inserted during a short batch', async () => {
    const user = await insertTestUser();
    const firstRow = logRow(user.id, '2026-01-01T00:00:00.000Z');
    const lateRow = logRow(user.id, '2026-01-02T00:00:00.000Z');
    await db.insert(api_request_log_2).values(firstRow);
    let inserted = false;
    deleteBlobsMock.mockImplementation(async () => {
      if (inserted) return;
      inserted = true;
      await db.insert(api_request_log_2).values(lateRow);
    });

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    expect(deleteBlobsMock).toHaveBeenNthCalledWith(1, [apiRequestLogBlobKey(firstRow)], {
      signal: expect.any(AbortSignal),
    });
    expect(deleteBlobsMock).toHaveBeenNthCalledWith(2, [apiRequestLogBlobKey(lateRow)], {
      signal: expect.any(AbortSignal),
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
  });

  it('stops before deleting rows when aborted after removing R2 blobs', async () => {
    const user = await insertTestUser();
    const [row] = await db.insert(api_request_log_2).values(logRow(user.id)).returning();
    if (!row) throw new Error('expected inserted API request log row');
    const controller = new AbortController();
    deleteBlobsMock.mockImplementation(async () => {
      controller.abort();
    });

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: handlerContext(() => 60_000, controller.signal),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: {} });
    const deleteCall = deleteBlobsMock.mock.calls[0] as unknown[] | undefined;
    const deleteOptions = deleteCall?.[1] as { signal?: AbortSignal } | undefined;
    expect(deleteOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(deleteOptions?.signal?.aborted).toBe(true);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.id, row.id))
    ).toHaveLength(1);
  });

  it('checkpoints between batches when lease time runs low', async () => {
    const user = await insertTestUser();
    const rows = Array.from({ length: 101 }, (_, index) =>
      logRow(user.id, new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString())
    );
    await db.insert(api_request_log_2).values(rows);

    let calls = 0;
    const limitedContext = handlerContext(() => {
      calls++;
      return calls <= 4 ? 60_000 : 1_000;
    });

    const first = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step(),
      context: limitedContext,
    });

    expect(first).toEqual({ kind: 'continue', progress: { processed_count: 100 } });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);

    const resumed = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: step({ processed_count: 100 }),
      context: handlerContext(),
    });

    expect(resumed).toEqual({ kind: 'succeeded', progress: { processed_count: 101 } });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
  });
});
