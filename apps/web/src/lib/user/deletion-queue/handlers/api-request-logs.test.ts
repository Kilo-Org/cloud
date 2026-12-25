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
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  StsSecretReadConfigError,
  markStsTransportLoadFailure,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type * as ApiRequestLogR2 from '@kilocode/web-shared/lib/r2/api-request-log';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual<typeof ApiRequestLogR2>(
    '@kilocode/web-shared/lib/r2/api-request-log'
  );
  return { ...actual, deleteApiRequestLogBlobs: jest.fn() };
});

import {
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);

function logRow(
  kiloUserId: string,
  id = crypto.randomUUID(),
  created_at = '2026-01-01T00:00:00.000Z'
) {
  return {
    id,
    created_at,
    kilo_user_id: kiloUserId,
    requested_model: 'test/model',
  };
}

function requestFor(userId: string | null, resolution?: UserDeletionCloudSubjectResolution) {
  return {
    user_id: userId,
    cloud_subject_resolution: resolution ?? UserDeletionCloudSubjectResolution.CurrentUser,
  } as UserDeletionRequest;
}

function stepFor(progress_json: UserDeletionTaskProgress = {}) {
  return {
    step_key: UserDeletionStepKey.ApiRequestLogs,
    progress_json,
  } as UserDeletionStep;
}

function context(remaining = 60_000): DeletionHandlerContext {
  return {
    requestId: crypto.randomUUID(),
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: 'claim',
    deadlineAt: Date.now() + remaining,
    remainingMs: () => remaining,
    signal: new AbortController().signal,
  };
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsMock.mockReset().mockResolvedValue(undefined);
  });

  it('returns not_applicable when the user has no request logs', async () => {
    const user = await insertTestUser();

    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes the user rows and their R2 blobs before the rows, leaving other users untouched', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const first = logRow(user.id, crypto.randomUUID(), '2026-01-01T00:00:00.000Z');
    const second = logRow(user.id, crypto.randomUUID(), '2026-01-02T00:00:00.000Z');
    const otherRow = logRow(other.id, crypto.randomUUID(), '2026-01-03T00:00:00.000Z');
    await db.insert(api_request_log_2).values([second, otherRow, first]);

    let rowsAtBlobDelete = 0;
    deleteBlobsMock.mockImplementation(async () => {
      rowsAtBlobDelete = (
        await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
      ).length;
    });

    const outcome = await handleApiRequestLogs({
      request: requestFor(user.id),
      step: stepFor(),
      context: context(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleteBlobsMock).toHaveBeenCalledTimes(1);
    expect(deleteBlobsMock).toHaveBeenCalledWith(
      [apiRequestLogBlobKey(first), apiRequestLogBlobKey(second)],
      { signal: expect.any(AbortSignal) }
    );
    expect(rowsAtBlobDelete).toBe(2);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, other.id))
    ).toHaveLength(1);
  });

  it('returns retry and keeps rows when blob deletion fails, then succeeds on retry', async () => {
    const user = await insertTestUser();
    const row = logRow(user.id);
    await db.insert(api_request_log_2).values(row);
    deleteBlobsMock.mockRejectedValueOnce(new Error('R2 unavailable'));

    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);

    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
  });

  it('reports missing blob configuration as configuration_missing without deleting rows', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));
    deleteBlobsMock.mockRejectedValueOnce(
      new Error('R2_API_REQUEST_LOG_BUCKET_NAME environment variable is required')
    );

    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);
  });

  it('processes bounded batches and resumes to completion', async () => {
    const user = await insertTestUser();
    const rows = Array.from({ length: USER_DELETION_RESOURCE_BATCH_SIZE + 1 }, (_, index) =>
      logRow(
        user.id,
        crypto.randomUUID(),
        new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
      )
    );
    await db.insert(api_request_log_2).values(rows);

    const first = await handleApiRequestLogs({
      request: requestFor(user.id),
      step: stepFor(),
      context: context(),
    });
    expect(first).toEqual({
      kind: 'continue',
      progress: { processed_count: USER_DELETION_RESOURCE_BATCH_SIZE },
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);

    const progress = 'progress' in first ? first.progress : undefined;
    const second = await handleApiRequestLogs({
      request: requestFor(user.id),
      step: stepFor(progress),
      context: context(),
    });
    expect(second).toEqual({
      kind: 'succeeded',
      progress: { processed_count: USER_DELETION_RESOURCE_BATCH_SIZE + 1 },
    });
  });

  it('classifies STS configuration and load failures without deleting rows', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));

    deleteBlobsMock.mockRejectedValueOnce(
      new StsSecretReadConfigError('STS_URL is not the STS issuer of this deployment environment')
    );
    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    const loadFailure = new Error('STS transport module did not load');
    markStsTransportLoadFailure(loadFailure);
    deleteBlobsMock.mockRejectedValueOnce(loadFailure);
    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'retry',
      errorCode: 'secret_read_failed',
      httpStatusClass: 'error',
      progress: {},
    });

    deleteBlobsMock.mockRejectedValueOnce(
      Object.assign(new Error('Failed to delete object'), { name: 'AccessDenied' })
    );
    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);
  });

  it('keeps transient and redirect blob statuses retryable while stopping on permanent auth failures', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));

    for (const status of [301, 302, 307, 308, 404, 409, 423, 425]) {
      deleteBlobsMock.mockRejectedValueOnce(
        Object.assign(new Error('Failed to delete object'), {
          $metadata: { httpStatusCode: status },
        })
      );
      await expect(
        handleApiRequestLogs({
          request: requestFor(user.id),
          step: stepFor(),
          context: context(),
        })
      ).resolves.toEqual({
        kind: 'retry',
        errorCode: 'api_request_log_blob_delete_failed',
        httpStatusClass: 'error',
        progress: {},
      });
    }

    for (const status of [401, 403, 405, 411]) {
      deleteBlobsMock.mockRejectedValueOnce(
        Object.assign(new Error('Failed to delete object'), {
          $metadata: { httpStatusCode: status },
        })
      );
      await expect(
        handleApiRequestLogs({
          request: requestFor(user.id),
          step: stepFor(),
          context: context(),
        })
      ).resolves.toEqual({
        kind: 'needs_attention',
        errorCode: 'configuration_missing',
        progress: {},
      });
    }

    deleteBlobsMock.mockRejectedValueOnce(
      Object.assign(new Error('Failed to delete object'), {
        Code: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      })
    );
    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);
  });

  it('returns continue after blob deletion when little time remains before the database delete', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));
    let remaining = 20_000;
    const handlerContext = { ...context(remaining), remainingMs: () => remaining };
    deleteBlobsMock.mockImplementation(async () => {
      remaining = 5_000;
    });

    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor(),
        context: handlerContext,
      })
    ).resolves.toEqual({ kind: 'continue', progress: {} });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);
  });

  it('preserves prior progress when no rows remain and skips absent users', async () => {
    const user = await insertTestUser();
    await expect(
      handleApiRequestLogs({
        request: requestFor(user.id),
        step: stepFor({ processed_count: 4 }),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: { processed_count: 4 } });

    await expect(
      handleApiRequestLogs({
        request: requestFor(null, UserDeletionCloudSubjectResolution.AuthoritativeAbsence),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });

    await expect(
      handleApiRequestLogs({
        request: requestFor(null, UserDeletionCloudSubjectResolution.Unresolved),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' });
  });
});
