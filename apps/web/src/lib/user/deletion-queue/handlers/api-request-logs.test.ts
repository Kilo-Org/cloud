import { eq } from 'drizzle-orm';
import {
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/api-request-log');
  return {
    ...actual,
    deleteApiRequestLogBlobs: jest.fn(),
  };
});

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

function handlerContext(overrides: Partial<DeletionHandlerContext> = {}): DeletionHandlerContext {
  return {
    requestId: 'request-1',
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim-1',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function runHandler(
  userId: string,
  progress: UserDeletionTaskProgress = {},
  context = handlerContext()
) {
  return handleApiRequestLogs({
    request: { user_id: userId } as UserDeletionRequest,
    step: {
      step_key: UserDeletionStepKey.ApiRequestLogs,
      status: UserDeletionStepStatus.Running,
      progress_json: progress,
    } as UserDeletionStep,
    context,
  });
}

async function insertLog(userId: string, createdAt: string) {
  const [row] = await db
    .insert(api_request_log_2)
    .values({
      id: crypto.randomUUID(),
      kilo_user_id: userId,
      requested_model: 'test/model',
      created_at: createdAt,
    })
    .returning();
  if (!row) throw new Error('Expected inserted API request log');
  return row;
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsMock.mockReset();
    deleteBlobsMock.mockResolvedValue(undefined);
  });

  it('returns not_applicable when the user has no API request logs', async () => {
    const outcome = await runHandler('user-without-logs');

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes stored blobs before rows and leaves other users untouched', async () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const otherUserId = '00000000-0000-4000-8000-000000000002';
    const first = await insertLog(userId, '2026-01-01T00:00:00.000Z');
    const second = await insertLog(userId, '2026-01-02T00:00:00.000Z');
    await insertLog(otherUserId, '2026-01-01T12:00:00.000Z');

    deleteBlobsMock.mockImplementation(async () => {
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId));
      expect(remaining).toHaveLength(2);
    });

    const outcome = await runHandler(userId);

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock).toHaveBeenCalledWith([
      apiRequestLogBlobKey(first),
      apiRequestLogBlobKey(second),
    ]);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, otherUserId))
    ).toHaveLength(1);
  });

  it('retries without deleting rows when blob deletion fails', async () => {
    const userId = 'user-blob-retry';
    await insertLog(userId, '2026-01-01T00:00:00.000Z');
    deleteBlobsMock.mockRejectedValueOnce(new Error('storage unavailable'));

    const failed = await runHandler(userId);

    expect(failed).toMatchObject({
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(1);

    const retried = await runHandler(userId);

    expect(retried).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(0);
  });

  it('fails closed when storage configuration is missing and data exists', async () => {
    const userId = 'user-missing-config';
    await insertLog(userId, '2026-01-01T00:00:00.000Z');
    deleteBlobsMock.mockRejectedValue(
      new Error('R2_API_REQUEST_LOG_BUCKET_NAME environment variable is required')
    );

    const outcome = await runHandler(userId);

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(1);
  });

  it('processes rows in bounded batches and continues until complete', async () => {
    const userId = 'user-batched-logs';
    for (let index = 0; index < 12; index += 1) {
      const minute = String(index).padStart(2, '0');
      await insertLog(userId, `2026-01-01T00:${minute}:00.000Z`);
    }

    const first = await runHandler(userId);

    expect(first).toEqual({ kind: 'continue', progress: { processed_count: 10 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock.mock.calls[0]?.[0]).toHaveLength(10);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(2);

    const second = await runHandler(userId, { processed_count: 10 });

    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 12 } });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(0);
  });

  it('continues when approaching the worker deadline without touching logs', async () => {
    const userId = 'user-deadline';
    await insertLog(userId, '2026-01-01T00:00:00.000Z');

    const outcome = await runHandler(
      userId,
      { processed_count: 3 },
      handlerContext({ remainingMs: () => 0 })
    );

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 3 } });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId))
    ).toHaveLength(1);
  });

  it('reports success after prior progress when no rows remain', async () => {
    const outcome = await runHandler('user-already-cleared', { processed_count: 4 });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 4 } });
  });
});
