import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => ({
  apiRequestLogBlobKey: jest.requireActual('@kilocode/web-shared/lib/r2/api-request-log')
    .apiRequestLogBlobKey,
  deleteApiRequestLogBlobs: jest.fn(),
}));

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: randomUUID(),
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

function requestFor(userId: string): UserDeletionRequest {
  return { id: randomUUID(), user_id: userId } as UserDeletionRequest;
}

function stepFor(progress: Record<string, unknown> = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    progress_json: progress,
  } as UserDeletionStep;
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsMock.mockReset();
    deleteBlobsMock.mockResolvedValue(undefined);
  });

  it('returns not_applicable when the user has no API request logs', async () => {
    const userId = `user-${randomUUID()}`;

    await expect(
      handleApiRequestLogs({
        request: requestFor(userId),
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('returns the absence reason when the user identity was authoritatively absent', async () => {
    const request = {
      id: randomUUID(),
      user_id: null,
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
    } as UserDeletionRequest;

    await expect(
      handleApiRequestLogs({
        request,
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
  });

  it('deletes stored blobs before rows and only for the target user', async () => {
    const userId = `user-${randomUUID()}`;
    const otherUserId = `user-${randomUUID()}`;
    const rows = await db
      .insert(api_request_log_2)
      .values([
        {
          id: randomUUID(),
          created_at: '2026-02-01 10:00:00+00',
          kilo_user_id: userId,
          requested_model: 'model-a',
        },
        {
          id: randomUUID(),
          created_at: '2026-02-03 11:00:00+00',
          kilo_user_id: userId,
          requested_model: 'model-b',
        },
        {
          id: randomUUID(),
          created_at: '2026-02-02 12:00:00+00',
          kilo_user_id: otherUserId,
          requested_model: 'model-c',
        },
      ])
      .returning();

    const targetRows = rows.filter(row => row.kilo_user_id === userId);
    let targetRowsDuringBlobDelete = -1;
    deleteBlobsMock.mockImplementation(async () => {
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId));
      targetRowsDuringBlobDelete = remaining.length;
    });

    const outcome = await handleApiRequestLogs({
      request: requestFor(userId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 2 },
    });
    expect(targetRowsDuringBlobDelete).toBe(2);
    expect(deleteBlobsMock).toHaveBeenCalledWith(
      expect.arrayContaining(targetRows.map(apiRequestLogBlobKey))
    );
    expect(deleteBlobsMock.mock.calls[0]?.[0]).toHaveLength(2);

    const remainingTarget = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId));
    expect(remainingTarget).toEqual([]);

    const remainingOther = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, otherUserId));
    expect(remainingOther).toHaveLength(1);
  });

  it('returns retry when blob storage fails, then succeeds on retry', async () => {
    const userId = `user-${randomUUID()}`;
    await db.insert(api_request_log_2).values({
      id: randomUUID(),
      created_at: '2026-02-01 10:00:00+00',
      kilo_user_id: userId,
      requested_model: 'model-a',
    });
    deleteBlobsMock.mockRejectedValueOnce(new Error('storage unavailable'));

    const first = await handleApiRequestLogs({
      request: requestFor(userId),
      step: stepFor(),
      context: handlerContext(),
    });
    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'api_request_logs_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });

    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId));
    expect(remaining).toHaveLength(1);

    const second = await handleApiRequestLogs({
      request: requestFor(userId),
      step: stepFor(),
      context: handlerContext(),
    });
    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    const afterRetry = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId));
    expect(afterRetry).toEqual([]);
  });

  it('deletes rows across multiple batches with cumulative progress', async () => {
    const userId = `user-${randomUUID()}`;
    const otherUserId = `user-${randomUUID()}`;
    const createdAt = '2026-02-01 10:00:00+00';
    const rows = Array.from({ length: 251 }, (_, index) => ({
      id: randomUUID(),
      created_at: createdAt,
      kilo_user_id: userId,
      requested_model: `model-${index}`,
    }));
    await db.insert(api_request_log_2).values([
      ...rows,
      {
        id: randomUUID(),
        created_at: createdAt,
        kilo_user_id: otherUserId,
        requested_model: 'other-model',
      },
    ]);

    const outcome = await handleApiRequestLogs({
      request: requestFor(userId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 251 } });
    expect(deleteBlobsMock.mock.calls.map(call => call[0].length)).toEqual([250, 1]);
    expect(
      await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, userId))
    ).toEqual([]);
    expect(
      await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, otherUserId))
    ).toHaveLength(1);
  });

  it('drains rows inserted while blobs are being deleted', async () => {
    const userId = `user-${randomUUID()}`;
    await db.insert(api_request_log_2).values({
      id: randomUUID(),
      created_at: '2026-02-01 10:00:00+00',
      kilo_user_id: userId,
      requested_model: 'initial-model',
    });
    const concurrentId = randomUUID();
    let inserted = false;
    deleteBlobsMock.mockImplementation(async () => {
      if (inserted) return;
      inserted = true;
      await db.insert(api_request_log_2).values({
        id: concurrentId,
        created_at: '2026-02-02 10:00:00+00',
        kilo_user_id: userId,
        requested_model: 'concurrent-model',
      });
    });

    const outcome = await handleApiRequestLogs({
      request: requestFor(userId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(inserted).toBe(true);
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId));
    expect(remaining).toEqual([]);
  });

  it('drains newer rows when the selected batch disappears before row deletion', async () => {
    const userId = `user-${randomUUID()}`;
    const expiringId = randomUUID();
    const newerId = randomUUID();
    await db.insert(api_request_log_2).values({
      id: expiringId,
      created_at: '2026-02-01 10:00:00+00',
      kilo_user_id: userId,
      requested_model: 'expiring-model',
    });

    let swapped = false;
    deleteBlobsMock.mockImplementation(async () => {
      if (swapped) return;
      swapped = true;
      await db.delete(api_request_log_2).where(eq(api_request_log_2.id, expiringId));
      await db.insert(api_request_log_2).values({
        id: newerId,
        created_at: '2026-02-02 10:00:00+00',
        kilo_user_id: userId,
        requested_model: 'newer-model',
      });
    });

    const outcome = await handleApiRequestLogs({
      request: requestFor(userId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(swapped).toBe(true);
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    expect(deleteBlobsMock.mock.calls[1]?.[0]).toEqual([
      apiRequestLogBlobKey({ id: newerId, created_at: '2026-02-02 10:00:00+00' }),
    ]);
    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, userId));
    expect(remaining).toEqual([]);
  });

  it('returns succeeded with prior progress when no rows remain after an earlier pass', async () => {
    const userId = `user-${randomUUID()}`;

    await expect(
      handleApiRequestLogs({
        request: requestFor(userId),
        step: stepFor({ processed_count: 4 }),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: { processed_count: 4 } });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });
});
