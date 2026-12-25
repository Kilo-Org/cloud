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
} from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import type * as ApiRequestLogModule from '@kilocode/web-shared/lib/r2/api-request-log';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual<typeof ApiRequestLogModule>(
    '@kilocode/web-shared/lib/r2/api-request-log'
  );
  return { ...actual, deleteApiRequestLogBlobs: jest.fn(async () => undefined) };
});

const deleteApiRequestLogBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

let nextSyntheticUuid = 0;
function syntheticUuid() {
  nextSyntheticUuid += 1;
  return `00000000-0000-4000-8000-${nextSyntheticUuid.toString(16).padStart(12, '0')}`;
}

function handlerContext(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: '00000000-0000-4000-8000-000000000001',
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim-token',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function stepWithProgress(progress: UserDeletionStep['progress_json'] = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    status: UserDeletionStepStatus.Running,
    progress_json: progress,
  } as UserDeletionStep;
}

async function insertLog(userId: string) {
  const [row] = await db
    .insert(api_request_log_2)
    .values({
      id: syntheticUuid(),
      created_at: '2026-01-01T00:00:00.000Z',
      kilo_user_id: userId,
      requested_model: 'test/model',
    })
    .returning();
  if (!row) throw new Error('Failed to insert API request log row');
  return row;
}

async function deleteLogsFor(userIds: string[]) {
  for (const userId of userIds) {
    await db.delete(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId));
  }
}

describe('handleApiRequestLogs', () => {
  const targetUser = 'oauth/api-log-target-canary-0001';
  const otherUser = 'oauth/api-log-other-canary-0002';

  beforeEach(async () => {
    deleteApiRequestLogBlobsMock.mockReset().mockResolvedValue(undefined);
    await deleteLogsFor([targetUser, otherUser]);
  });

  afterEach(async () => {
    await deleteLogsFor([targetUser, otherUser]);
  });

  it('returns not_applicable for an authoritative absence without querying', async () => {
    const outcome = await handleApiRequestLogs({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(deleteApiRequestLogBlobsMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user has no API request logs', async () => {
    const outcome = await handleApiRequestLogs({
      request: { user_id: targetUser } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteApiRequestLogBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes only the target user rows and stored request/response blobs', async () => {
    const first = await insertLog(targetUser);
    const second = await insertLog(targetUser);
    const other = await insertLog(otherUser);

    const outcome = await handleApiRequestLogs({
      request: { user_id: targetUser } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteApiRequestLogBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteApiRequestLogBlobsMock).toHaveBeenCalledWith(
      expect.arrayContaining([apiRequestLogBlobKey(first), apiRequestLogBlobKey(second)])
    );
    expect(deleteApiRequestLogBlobsMock.mock.calls[0]?.[0]).toHaveLength(2);

    const targetRows = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUser));
    expect(targetRows).toEqual([]);

    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, otherUser));
    expect(remaining).toEqual([{ id: other.id }]);
  });

  it('keeps rows when blob deletion fails so a retry can finish the batch', async () => {
    const row = await insertLog(targetUser);
    deleteApiRequestLogBlobsMock.mockRejectedValueOnce(new Error('storage unavailable'));

    const outcome = await handleApiRequestLogs({
      request: { user_id: targetUser } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'api_request_logs_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUser));
    expect(remaining).toEqual([{ id: row.id }]);
  });

  it('does not leak storage errors or canary markers in retry outcomes', async () => {
    const row = await insertLog(targetUser);
    const consoleSpies = [
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
    ];
    deleteApiRequestLogBlobsMock.mockRejectedValueOnce(
      new Error('canary@example.com synthetic-canary-marker')
    );

    try {
      const outcome = await handleApiRequestLogs({
        request: { user_id: targetUser } as UserDeletionRequest,
        step: stepWithProgress(),
        context: handlerContext(),
      });

      expect(outcome).toEqual({
        kind: 'retry',
        errorCode: 'api_request_logs_delete_failed',
        httpStatusClass: 'error',
        progress: {},
      });
      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain('canary@example.com');
      expect(serialized).not.toContain('synthetic-canary-marker');
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of consoleSpies) {
        spy.mockRestore();
      }
    }

    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUser));
    expect(remaining).toEqual([{ id: row.id }]);
  });

  it('returns continue when time is low and resumes paginated batches', async () => {
    const seededCount = 251;
    await db.insert(api_request_log_2).values(
      Array.from({ length: seededCount }, () => ({
        id: syntheticUuid(),
        created_at: '2026-01-01T00:00:00.000Z',
        kilo_user_id: targetUser,
        requested_model: 'test/model',
      }))
    );

    const lowTimeOutcome = await handleApiRequestLogs({
      request: { user_id: targetUser } as UserDeletionRequest,
      step: stepWithProgress({ processed_count: 3 }),
      context: handlerContext(1_000),
    });

    expect(lowTimeOutcome).toEqual({ kind: 'continue', progress: { processed_count: 3 } });
    expect(deleteApiRequestLogBlobsMock).not.toHaveBeenCalled();
    const pausedRows = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUser));
    expect(pausedRows).toHaveLength(seededCount);

    const resumedOutcome = await handleApiRequestLogs({
      request: { user_id: targetUser } as UserDeletionRequest,
      step: stepWithProgress({ processed_count: 3 }),
      context: handlerContext(),
    });

    expect(resumedOutcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 3 + seededCount },
    });
    expect(deleteApiRequestLogBlobsMock).toHaveBeenCalledTimes(2);
    expect(deleteApiRequestLogBlobsMock.mock.calls[0]?.[0]).toHaveLength(250);
    expect(deleteApiRequestLogBlobsMock.mock.calls[1]?.[0]).toHaveLength(1);

    const remaining = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetUser));
    expect(remaining).toEqual([]);
  });
});
