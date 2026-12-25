import { inArray } from 'drizzle-orm';
import {
  ai_gateway_request_logging_opt_ins,
  api_request_log_2,
  type UserDeletionRequest,
  type UserDeletionStep,
} from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { deleteApiRequestLogBlobs } from '@kilocode/web-shared/lib/r2/api-request-log';
import type * as ApiRequestLogR2 from '@kilocode/web-shared/lib/r2/api-request-log';
import { handleApiRequestLog } from '@/lib/user/deletion-queue/handlers/api-request-log';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual<typeof ApiRequestLogR2>(
    '@kilocode/web-shared/lib/r2/api-request-log'
  );
  return { ...actual, deleteApiRequestLogBlobs: jest.fn() };
});

const mockedDeleteBlobs = jest.mocked(deleteApiRequestLogBlobs);
const USER_ID = '00000000-0000-4000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000102';
const CANARY = 'CANARY_PII_REQUEST_BODY_9f3a7c';

function syntheticUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function requestFor(userId = USER_ID): UserDeletionRequest {
  return {
    id: syntheticUuid(900),
    user_id: userId,
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  } as UserDeletionRequest;
}

function contextFor(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: syntheticUuid(900),
    stepKey: UserDeletionStepKey.ApiRequestLog,
    claimToken: 'claim-token',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function stepFor(): UserDeletionStep {
  return { progress_json: {} } as UserDeletionStep;
}

async function insertLogs(userId: string, count: number, startIndex = 1) {
  const rows = Array.from({ length: count }, (_, offset) => ({
    id: syntheticUuid(startIndex + offset),
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString(),
    kilo_user_id: userId,
    requested_model: CANARY,
  }));
  await db.insert(api_request_log_2).values(rows);
  return rows;
}

const validOptIn = (id: string, targetType: 'account' | 'organization', targetId: string) => ({
  id,
  target_type: targetType,
  target_id: targetId,
  reason: 'support investigation',
  errors_only: false,
  added_by_email: 'admin@example.com',
  added_at: '2026-01-01T00:00:00.000Z',
  expires_at: '2099-01-01T00:00:00.000Z',
});

describe('handleApiRequestLog', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    mockedDeleteBlobs.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns not_applicable when the user has no request logs', async () => {
    const outcome = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(mockedDeleteBlobs).not.toHaveBeenCalled();
  });

  it('removes a user account opt-in and reports progress when no request logs exist', async () => {
    await db.insert(ai_gateway_request_logging_opt_ins).values({
      opt_ins: [
        validOptIn(syntheticUuid(1), 'account', USER_ID),
        validOptIn(syntheticUuid(2), 'account', OTHER_USER_ID),
      ],
    });

    const outcome = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });
    const [optInsRow] = await db.select().from(ai_gateway_request_logging_opt_ins);
    expect(optInsRow?.opt_ins).toEqual([
      expect.objectContaining({ target_type: 'account', target_id: OTHER_USER_ID }),
    ]);
    expect(mockedDeleteBlobs).not.toHaveBeenCalled();
  });

  it('deletes request logs and the user opt-in even when the opt-in ledger has malformed entries', async () => {
    await insertLogs(USER_ID, 1);
    await db.insert(ai_gateway_request_logging_opt_ins).values({
      opt_ins: [
        { id: 'invalid' },
        validOptIn(syntheticUuid(1), 'account', USER_ID),
        validOptIn(syntheticUuid(2), 'account', OTHER_USER_ID),
      ],
    });
    mockedDeleteBlobs.mockResolvedValue();

    const outcome = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toMatchObject({
      kind: 'succeeded',
      progress: { processed_count: 2 },
    });
    expect(await db.select().from(api_request_log_2)).toHaveLength(0);
    const [optInsRow] = await db.select().from(ai_gateway_request_logging_opt_ins);
    expect(optInsRow?.opt_ins).toEqual([
      { id: 'invalid' },
      expect.objectContaining({ target_type: 'account', target_id: OTHER_USER_ID }),
    ]);
    expect(mockedDeleteBlobs).toHaveBeenCalledTimes(1);
  });

  it('deletes stored blobs before rows, preserves other users, and removes only account opt-ins', async () => {
    const rows = await insertLogs(USER_ID, 2);
    await insertLogs(OTHER_USER_ID, 1, 50);
    await db.insert(ai_gateway_request_logging_opt_ins).values({
      opt_ins: [
        validOptIn(syntheticUuid(1), 'account', USER_ID),
        validOptIn(syntheticUuid(2), 'account', OTHER_USER_ID),
        validOptIn(syntheticUuid(3), 'organization', USER_ID),
      ],
    });
    let rowsStillPresentDuringBlobDelete = 0;
    mockedDeleteBlobs.mockImplementation(async () => {
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(
          inArray(
            api_request_log_2.id,
            rows.map(row => row.id)
          )
        );
      rowsStillPresentDuringBlobDelete = remaining.length;
    });
    const consoleSpies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(method =>
      jest.spyOn(console, method).mockImplementation(() => undefined)
    );
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const outcome = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toMatchObject({
      kind: 'succeeded',
      progress: { processed_count: 3 },
    });
    expect(rowsStillPresentDuringBlobDelete).toBe(2);
    expect(await db.select().from(api_request_log_2)).toHaveLength(1);
    const [optInsRow] = await db.select().from(ai_gateway_request_logging_opt_ins);
    expect(optInsRow?.opt_ins).toEqual([
      expect.objectContaining({ target_type: 'account', target_id: OTHER_USER_ID }),
      expect.objectContaining({ target_type: 'organization', target_id: USER_ID }),
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const spy of consoleSpies) {
      expect(spy.mock.calls.flat().join(' ')).not.toContain(CANARY);
    }
  });

  it('retries after a blob storage failure without deleting the log rows', async () => {
    await insertLogs(USER_ID, 1);
    mockedDeleteBlobs.mockRejectedValueOnce(new Error('storage unavailable'));

    const first = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(first).toMatchObject({ kind: 'retry', errorCode: 'api_request_log_blob_delete_failed' });
    expect(await db.select().from(api_request_log_2)).toHaveLength(1);

    mockedDeleteBlobs.mockResolvedValueOnce();
    const second = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(second).toMatchObject({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(await db.select().from(api_request_log_2)).toHaveLength(0);
  });

  it('continues in bounded batches', async () => {
    const total = USER_DELETION_RESOURCE_BATCH_SIZE + 1;
    await insertLogs(USER_ID, total);
    mockedDeleteBlobs.mockResolvedValue();

    const outcome = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toMatchObject({
      kind: 'succeeded',
      progress: { processed_count: total },
    });
    expect(mockedDeleteBlobs).toHaveBeenCalledTimes(2);
    expect(await db.select().from(api_request_log_2)).toHaveLength(0);
  });

  it('returns continue before deleting when little time remains', async () => {
    await insertLogs(USER_ID, 1);

    const outcome = await handleApiRequestLog({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(5_000),
    });

    expect(outcome.kind).toBe('continue');
    expect(mockedDeleteBlobs).not.toHaveBeenCalled();
    expect(await db.select().from(api_request_log_2)).toHaveLength(1);
  });

  it('reports authoritative absence without touching storage', async () => {
    const outcome = await handleApiRequestLog({
      request: {
        ...requestFor(),
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      },
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(mockedDeleteBlobs).not.toHaveBeenCalled();
  });
});
