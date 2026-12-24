import type * as ApiRequestLogR2 from '@kilocode/web-shared/lib/r2/api-request-log';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual<typeof ApiRequestLogR2>(
    '@kilocode/web-shared/lib/r2/api-request-log'
  );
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
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

let userId: string;

beforeEach(() => {
  userId = `oauth/api-request-logs-${crypto.randomUUID()}`;
  deleteBlobsMock.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  await db.delete(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, userId));
  jest.restoreAllMocks();
});

async function insertLog(createdAt: string) {
  const [row] = await db
    .insert(api_request_log_2)
    .values({
      id: crypto.randomUUID(),
      created_at: createdAt,
      kilo_user_id: userId,
      requested_model: 'test/model',
    })
    .returning({
      id: api_request_log_2.id,
      created_at: api_request_log_2.created_at,
    });
  if (!row) throw new Error('Expected an inserted API request log row');
  return row;
}

async function remainingRows() {
  return db
    .select({ id: api_request_log_2.id })
    .from(api_request_log_2)
    .where(eq(api_request_log_2.kilo_user_id, userId));
}

function handlerArgs(progress: UserDeletionTaskProgress = {}) {
  const request = {
    id: 'request-id',
    user_id: userId,
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  } as UserDeletionRequest;
  const step = {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    progress_json: progress,
  } as UserDeletionStep;
  const context: DeletionHandlerContext = {
    requestId: request.id,
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim-token',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
  return { request, step, context };
}

describe('handleApiRequestLogs', () => {
  it('deletes stored bodies before removing every user-owned log row', async () => {
    const later = await insertLog('2026-01-02T00:00:00.000Z');
    const earlier = await insertLog('2026-01-01T00:00:00.000Z');
    deleteBlobsMock.mockImplementation(async () => {
      expect(await remainingRows()).toHaveLength(2);
    });

    const outcome = await handleApiRequestLogs(handlerArgs());

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock).toHaveBeenCalledWith([
      apiRequestLogBlobKey(earlier),
      apiRequestLogBlobKey(later),
    ]);
    expect(await remainingRows()).toHaveLength(0);
  });

  it('returns not_applicable when the user has no request logs', async () => {
    const outcome = await handleApiRequestLogs(handlerArgs());

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('retries when blob deletion fails and leaves rows until it succeeds', async () => {
    const row = await insertLog('2026-01-03T00:00:00.000Z');
    deleteBlobsMock
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce(undefined);

    const first = await handleApiRequestLogs(handlerArgs());
    expect(first).toMatchObject({
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      httpStatusClass: 'error',
    });
    expect(await remainingRows()).toHaveLength(1);

    const second = await handleApiRequestLogs(handlerArgs());
    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(await remainingRows()).toHaveLength(0);
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    expect(deleteBlobsMock).toHaveBeenNthCalledWith(1, [apiRequestLogBlobKey(row)]);
    expect(deleteBlobsMock).toHaveBeenNthCalledWith(2, [apiRequestLogBlobKey(row)]);
  });

  it('keeps synthetic canary identifiers out of outcomes and console diagnostics', async () => {
    const canary = `canary-user-${crypto.randomUUID()}`;
    userId = canary;
    await insertLog('2026-01-04T00:00:00.000Z');
    deleteBlobsMock.mockRejectedValue(new Error('storage unavailable'));
    const consoleSpies = [
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
      jest.spyOn(console, 'error').mockImplementation(() => undefined),
    ];

    const outcome = await handleApiRequestLogs(handlerArgs());

    expect(JSON.stringify(outcome)).not.toContain(canary);
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
