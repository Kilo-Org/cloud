import { eq, inArray } from 'drizzle-orm';
import {
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import { UserDeletionStepKey, UserDeletionStepStatus } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { deleteApiRequestLogBlobs } from '@kilocode/web-shared/lib/r2/api-request-log';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => ({
  apiRequestLogBlobKey: ({ id, created_at }: { id: string; created_at: string | Date }) => {
    const date = new Date(created_at).toISOString().slice(0, 10).replaceAll('-', '/');
    return `${date}/${id}.json`;
  },
  deleteApiRequestLogBlobs: jest.fn(),
}));

const deleteApiRequestLogBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

function blobKey(id: string, createdAt: string) {
  return `${createdAt.slice(0, 10).replaceAll('-', '/')}/${id}.json`;
}

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: 'req-api-request-logs',
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: crypto.randomUUID(),
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

function handlerInput(userId: string) {
  return {
    request: { user_id: userId } as UserDeletionRequest,
    step: {
      step_key: UserDeletionStepKey.ApiRequestLogs,
      status: UserDeletionStepStatus.Running,
      progress_json: {},
    } as UserDeletionStep,
    context: handlerContext(),
  };
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteApiRequestLogBlobsMock.mockReset();
    deleteApiRequestLogBlobsMock.mockResolvedValue(undefined);
  });

  it('deletes stored blobs before deleting only the target user rows', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser({ google_user_email: 'other-logs@example.com' });
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    const otherId = crypto.randomUUID();
    const rows = [
      {
        id: firstId,
        kilo_user_id: user.id,
        requested_model: 'model-a',
        created_at: '2026-01-02T00:00:00.000Z',
      },
      {
        id: secondId,
        kilo_user_id: user.id,
        requested_model: 'model-b',
        created_at: '2026-01-03T00:00:00.000Z',
      },
      {
        id: otherId,
        kilo_user_id: otherUser.id,
        requested_model: 'model-c',
        created_at: '2026-01-04T00:00:00.000Z',
      },
    ];
    await db.insert(api_request_log_2).values(rows);

    deleteApiRequestLogBlobsMock.mockImplementation(async keys => {
      expect(keys).toEqual([
        blobKey(firstId, rows[0]!.created_at),
        blobKey(secondId, rows[1]!.created_at),
      ]);
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(inArray(api_request_log_2.id, [firstId, secondId]));
      expect(remaining).toHaveLength(2);
    });

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteApiRequestLogBlobsMock).toHaveBeenCalledTimes(1);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, otherUser.id))
    ).toHaveLength(1);
  });

  it('keeps rows when blob storage fails and does not leak identifiers in the outcome', async () => {
    const user = await insertTestUser();
    const id = crypto.randomUUID();
    const createdAt = '2026-01-05T00:00:00.000Z';
    const canary = 'SYNTHETIC_CANARY_7f4e2c';
    await db.insert(api_request_log_2).values({
      id,
      kilo_user_id: user.id,
      requested_model: 'model-a',
      created_at: createdAt,
    });
    const key = blobKey(id, createdAt);
    deleteApiRequestLogBlobsMock.mockRejectedValue(
      new Error(`storage failed for ${canary} ${user.id} ${key}`)
    );

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    const serialized = JSON.stringify(outcome);
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(user.id);
    expect(serialized).not.toContain(id);
    expect(serialized).not.toContain(key);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.id, id))
    ).toHaveLength(1);
  });

  it('is idempotent when the user has no request logs', async () => {
    const user = await insertTestUser();

    const first = await handleApiRequestLogs(handlerInput(user.id));
    const second = await handleApiRequestLogs(handlerInput(user.id));

    expect(first).toEqual({ kind: 'succeeded' });
    expect(second).toEqual({ kind: 'succeeded' });
    expect(deleteApiRequestLogBlobsMock).not.toHaveBeenCalled();
  });
});
