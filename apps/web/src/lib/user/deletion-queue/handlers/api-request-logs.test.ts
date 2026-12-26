import { eq } from 'drizzle-orm';
import {
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/api-request-log');
  return { ...actual, deleteApiRequestLogBlobs: jest.fn() };
});

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

async function insertLog(
  user_id: string,
  created_at: string,
  overrides: Partial<typeof api_request_log_2.$inferInsert> = {}
) {
  const [row] = await db
    .insert(api_request_log_2)
    .values({
      id: crypto.randomUUID(),
      created_at,
      kilo_user_id: user_id,
      requested_model: 'test/model',
      ...overrides,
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

  it('returns not_applicable for an authoritative absence without deleting blobs', async () => {
    const outcome = await handleApiRequestLogs({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user has no request log rows and no previous progress', async () => {
    const outcome = await handleApiRequestLogs({
      request: { user_id: 'synthetic-empty-user' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes R2 bodies before rows for personal and organization-attributed logs only for the target user', async () => {
    const targetUserId = 'synthetic-target-user';
    const otherUserId = 'synthetic-other-user';
    const personal = await insertLog(targetUserId, '2026-01-01T00:00:00.000Z');
    const orgAttributed = await insertLog(targetUserId, '2026-01-02T00:00:00.000Z', {
      organization_id: '00000000-0000-4000-8000-000000000001',
    });
    const other = await insertLog(otherUserId, '2026-01-03T00:00:00.000Z', {
      organization_id: '00000000-0000-4000-8000-000000000001',
    });

    deleteBlobsMock.mockImplementation(async keys => {
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, targetUserId));
      expect(remaining.map(row => row.id).sort()).toEqual([personal.id, orgAttributed.id].sort());
      expect(keys.sort()).toEqual(
        [apiRequestLogBlobKey(personal), apiRequestLogBlobKey(orgAttributed)].sort()
      );
    });

    const outcome = await handleApiRequestLogs({
      request: { user_id: targetUserId } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    const remaining = await db
      .select({ id: api_request_log_2.id, kilo_user_id: api_request_log_2.kilo_user_id })
      .from(api_request_log_2);
    expect(remaining).toEqual([{ id: other.id, kilo_user_id: otherUserId }]);
  });

  it('retries without deleting rows when blob deletion fails and keeps synthetic canary text out of outcomes and logs', async () => {
    const targetUserId = 'synthetic-canary-owner';
    const canary = 'SYNTHETIC_CANARY_LOG_CONTENT_DO_NOT_EMIT';
    await insertLog(targetUserId, '2026-01-01T00:00:00.000Z', { session_id: canary });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    deleteBlobsMock.mockRejectedValueOnce(new Error(`storage failed while deleting ${canary}`));

    const outcome = await handleApiRequestLogs({
      request: { user_id: targetUserId } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(JSON.stringify(outcome)).not.toContain(canary);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleLog).not.toHaveBeenCalled();

    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUserId));
    expect(remaining).toHaveLength(1);
  });

  it('tracks progress across continue ticks in bounded batches', async () => {
    const targetUserId = 'synthetic-batched-user';
    const rows: Array<typeof api_request_log_2.$inferSelect> = [];
    for (let index = 0; index < 11; index += 1) {
      rows.push(
        await insertLog(targetUserId, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString())
      );
    }
    const orderedKeys = rows.map(row => apiRequestLogBlobKey(row));

    let remainingCalls = 0;
    const first = await handleApiRequestLogs({
      request: { user_id: targetUserId } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(() => {
        remainingCalls += 1;
        return remainingCalls <= 3 ? 60_000 : 0;
      }),
    });

    expect(first).toEqual({ kind: 'continue', progress: { processed_count: 10 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock.mock.calls[0]?.[0]).toEqual(orderedKeys.slice(0, 10));
    expect(deleteBlobsMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    const second = await handleApiRequestLogs({
      request: { user_id: targetUserId } as UserDeletionRequest,
      step: step({ processed_count: 10 }),
      context: handlerContext(),
    });

    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 11 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    expect(deleteBlobsMock.mock.calls[1]?.[0]).toEqual(orderedKeys.slice(10));
    expect(deleteBlobsMock.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUserId));
    expect(remaining).toHaveLength(0);
  });
});

function step(progress_json: UserDeletionTaskProgress): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    status: UserDeletionStepStatus.Running,
    progress_json,
  } as UserDeletionStep;
}

function handlerContext(remainingMs: () => number = () => 60_000): DeletionHandlerContext {
  return {
    requestId: 'req-api-request-logs',
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs,
    signal: new AbortController().signal,
  };
}
