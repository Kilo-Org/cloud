jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/r2/api-request-log'
  );
  return {
    ...actual,
    deleteApiRequestLogBlobs: jest.fn(),
  };
});

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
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
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

const BATCH_SIZE = 10;
const CANARY = 'CANARY_API_REQUEST_LOG_9f2c1e';

function requestFor(userId: string | null): UserDeletionRequest {
  return {
    user_id: userId,
    cloud_subject_resolution: userId
      ? UserDeletionCloudSubjectResolution.CurrentUser
      : UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
  } as UserDeletionRequest;
}

function stepFor(progress: Record<string, unknown> = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    status: UserDeletionStepStatus.Running,
    progress_json: progress,
  } as UserDeletionStep;
}

function contextWithRemaining(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

async function insertLogRow(userId: string, createdAt: string) {
  const [row] = await db
    .insert(api_request_log_2)
    .values({
      id: randomUUID(),
      created_at: createdAt,
      kilo_user_id: userId,
      requested_model: 'test/model',
    })
    .returning();
  if (!row) throw new Error('expected inserted api request log row');
  return row;
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    await db.delete(api_request_log_2).where(sql`true`);
    jest.mocked(deleteApiRequestLogBlobs).mockReset().mockResolvedValue();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('deletes only the target user rows and their blobs', async () => {
    const target = `user-${randomUUID()}`;
    const other = `other-${randomUUID()}`;
    const targetRow = await insertLogRow(target, '2026-01-01T00:00:00.000Z');
    const otherRow = await insertLogRow(other, '2026-01-02T00:00:00.000Z');

    const outcome = await handleApiRequestLogs({
      request: requestFor(target),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(jest.mocked(deleteApiRequestLogBlobs).mock.calls).toEqual([
      [[apiRequestLogBlobKey(targetRow)]],
    ]);
    expect(await db.select().from(api_request_log_2)).toEqual([otherRow]);
  });

  it('returns not_applicable when the user has no request logs', async () => {
    const outcome = await handleApiRequestLogs({
      request: requestFor(`user-${randomUUID()}`),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteApiRequestLogBlobs).not.toHaveBeenCalled();
  });

  it('returns the absence outcome without touching storage or rows', async () => {
    await insertLogRow(`user-${randomUUID()}`, '2026-01-01T00:00:00.000Z');

    const outcome = await handleApiRequestLogs({
      request: requestFor(null),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(deleteApiRequestLogBlobs).not.toHaveBeenCalled();
    expect(await db.select().from(api_request_log_2)).toHaveLength(1);
  });

  it('continues when time is low without starting a batch', async () => {
    const target = `user-${randomUUID()}`;
    await insertLogRow(target, '2026-01-01T00:00:00.000Z');

    const outcome = await handleApiRequestLogs({
      request: requestFor(target),
      step: stepFor(),
      context: contextWithRemaining(1_000),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: {} });
    expect(deleteApiRequestLogBlobs).not.toHaveBeenCalled();
  });

  it('processes rows in bounded batches and preserves progress across calls', async () => {
    const target = `user-${randomUUID()}`;
    for (let index = 0; index < BATCH_SIZE + 2; index += 1) {
      await insertLogRow(target, `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`);
    }

    const outcome = await handleApiRequestLogs({
      request: requestFor(target),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: BATCH_SIZE + 2 },
    });
    expect(deleteApiRequestLogBlobs).toHaveBeenCalledTimes(2);
    expect(await db.select().from(api_request_log_2)).toHaveLength(0);
  });

  it('rolls back and retries without exposing error details or canary markers', async () => {
    const target = `user-${randomUUID()}`;
    await insertLogRow(target, '2026-01-01T00:00:00.000Z');
    jest
      .mocked(deleteApiRequestLogBlobs)
      .mockRejectedValue(new Error(`storage failed for ${CANARY} owner=${target}`));

    const outcome = await handleApiRequestLogs({
      request: requestFor(target),
      step: stepFor(),
      context: contextWithRemaining(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_erasure_failed',
      httpStatusClass: 'error',
    });
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
    expect(JSON.stringify(outcome)).not.toContain(target);
    expect(await db.select().from(api_request_log_2)).toHaveLength(1);
  });
});
