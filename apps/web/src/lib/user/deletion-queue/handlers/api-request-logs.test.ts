import { eq } from 'drizzle-orm';
import { captureException, captureMessage } from '@sentry/nextjs';
import { ai_gateway_request_logging_opt_ins, api_request_log_2 } from '@kilocode/db/schema';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { RequestLoggingOptInsSchema } from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';
import {
  ApiRequestLogConfigurationError,
  apiRequestLogBlobKey,
  deleteApiRequestLogBlobs,
} from '@kilocode/web-shared/lib/r2/api-request-log';
import { markStsTransportLoadFailure } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';

const mockPostHogCapture = jest.fn();
const mockCapturePostHogBatch = jest.fn();
const mockOtelSpanStart = jest.fn();
const mockOtelLogEmit = jest.fn();

jest.mock('@kilocode/web-shared/lib/r2/api-request-log', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/api-request-log');
  return { ...actual, deleteApiRequestLogBlobs: jest.fn() };
});
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: jest.fn(() => ({ capture: mockPostHogCapture })),
  capturePostHogBatch: (...args: unknown[]) => mockCapturePostHogBatch(...args),
  flushPostHog: jest.fn(),
}));
jest.mock('@opentelemetry/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@opentelemetry/api');
  return {
    ...actual,
    trace: {
      ...(actual.trace as Record<string, unknown>),
      getTracer: () => ({ startSpan: mockOtelSpanStart, startActiveSpan: mockOtelSpanStart }),
    },
  };
});
jest.mock('@opentelemetry/api-logs', () => ({
  logs: { getLogger: () => ({ emit: mockOtelLogEmit }) },
}));

const deleteBlobsMock = jest.mocked(deleteApiRequestLogBlobs);
const captureExceptionMock = jest.mocked(captureException);
const captureMessageMock = jest.mocked(captureMessage);
const postHogClientMock = jest.mocked(PostHogClient);

function handlerContext(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: crypto.randomUUID(),
    stepKey: UserDeletionStepKey.ApiRequestLogs,
    claimToken: crypto.randomUUID(),
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function handlerInput(userId: string | null, progressJson = {}) {
  return {
    request: { user_id: userId } as UserDeletionRequest,
    step: {
      step_key: UserDeletionStepKey.ApiRequestLogs,
      status: UserDeletionStepStatus.Running,
      progress_json: progressJson,
    } as UserDeletionStep,
    context: handlerContext(),
  };
}

function logRow(userId: string, overrides: Partial<typeof api_request_log_2.$inferInsert> = {}) {
  return {
    id: crypto.randomUUID(),
    kilo_user_id: userId,
    requested_model: 'test/model',
    ...overrides,
  };
}

function optIn(target_type: 'account' | 'organization', target_id: string) {
  return {
    id: crypto.randomUUID(),
    target_type,
    target_id,
    reason: `opt-in for ${target_id}`,
    errors_only: false,
    added_by_email: 'admin@example.com',
    added_at: '2026-01-01T00:00:00.000Z',
    expires_at: '2099-01-01T00:00:00.000Z',
  };
}

describe('handleApiRequestLogs', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    deleteBlobsMock.mockReset();
    deleteBlobsMock.mockResolvedValue(undefined);
    captureExceptionMock.mockClear();
    captureMessageMock.mockClear();
    postHogClientMock.mockClear();
    mockCapturePostHogBatch.mockClear();
    mockPostHogCapture.mockClear();
    mockOtelSpanStart.mockClear();
    mockOtelLogEmit.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns not_applicable without touching blob storage when the user has no logs or opt-ins', async () => {
    const user = await insertTestUser();

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('returns the absence outcome for requests without a user id', async () => {
    const outcome = await handleApiRequestLogs({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.ApiRequestLogs,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'not_applicable',
      errorCode: 'authoritative_absence',
    });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('deletes every user log row, stored body, and account opt-in while preserving other users', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser({ google_user_email: 'other-logs@example.com' });
    const targetOptIn = optIn('account', user.id);
    const otherOptIn = optIn('account', other.id);
    const orgOptIn = optIn('organization', 'org-1');
    const allOptIns = [targetOptIn, otherOptIn, orgOptIn];
    await db
      .insert(ai_gateway_request_logging_opt_ins)
      .values({ opt_ins: allOptIns })
      .onConflictDoUpdate({
        target: ai_gateway_request_logging_opt_ins.id,
        set: { opt_ins: allOptIns },
      });

    const rows: Array<{ id: string; created_at: string }> = [];
    for (let index = 0; index < 12; index++) {
      const createdAt = `2026-02-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`;
      const [row] = await db
        .insert(api_request_log_2)
        .values(logRow(user.id, { created_at: createdAt }))
        .returning();
      if (!row) throw new Error('Expected inserted log row');
      rows.push(row);
    }
    const otherRow = logRow(other.id);
    await db.insert(api_request_log_2).values(otherRow);

    const rowsPresentDuringBlobDelete: number[] = [];
    const accountOptInsPresentDuringBlobDelete: number[] = [];
    deleteBlobsMock.mockImplementation(async () => {
      const remaining = await db
        .select({ id: api_request_log_2.id })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, user.id));
      rowsPresentDuringBlobDelete.push(remaining.length);
      const [optInsRow] = await db.select().from(ai_gateway_request_logging_opt_ins);
      accountOptInsPresentDuringBlobDelete.push(
        RequestLoggingOptInsSchema.parse(optInsRow?.opt_ins ?? []).filter(
          entry => entry.target_type === 'account' && entry.target_id === user.id
        ).length
      );
    });

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 12 },
    });
    // Two bounded batches of 10 and 2; DB rows stay until after each blob delete,
    // and the account opt-in is already removed before the first storage call.
    expect(rowsPresentDuringBlobDelete).toEqual([12, 2]);
    expect(accountOptInsPresentDuringBlobDelete).toEqual([0, 0]);
    expect(deleteBlobsMock).toHaveBeenCalledTimes(2);
    const deletedKeys = deleteBlobsMock.mock.calls.flatMap(([keys]) => keys);
    expect(deletedKeys.sort()).toEqual(rows.map(apiRequestLogBlobKey).sort());

    const remainingUserRows = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, user.id));
    expect(remainingUserRows).toHaveLength(0);
    const remainingOtherRows = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, other.id));
    expect(remainingOtherRows.map(row => row.id)).toEqual([otherRow.id]);

    const [optInsRow] = await db.select().from(ai_gateway_request_logging_opt_ins);
    expect(optInsRow?.opt_ins).toEqual([otherOptIn, orgOptIn]);
  });

  it('preserves log rows when blob deletion fails so a retry can remove them without orphaning objects', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));
    deleteBlobsMock.mockRejectedValueOnce(
      Object.assign(new Error('storage down'), { $metadata: {} })
    );

    const first = await handleApiRequestLogs(handlerInput(user.id));

    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_storage_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);

    const retry = await handleApiRequestLogs(handlerInput(user.id));
    expect(retry).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(0);
  });

  it('classifies missing storage configuration as needs_attention and keeps rows', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));
    deleteBlobsMock.mockRejectedValueOnce(
      new ApiRequestLogConfigurationError(
        'R2_API_REQUEST_LOG_BUCKET_NAME environment variable is required'
      )
    );

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });
    expect(
      await db.select().from(api_request_log_2).where(eq(api_request_log_2.kilo_user_id, user.id))
    ).toHaveLength(1);
  });

  it('retries transient secret read failures with a fixed code', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));
    const failure = Object.assign(new Error('sts transport down'), {});
    markStsTransportLoadFailure(failure);
    deleteBlobsMock.mockRejectedValueOnce(failure);

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'secret_read_failed',
      httpStatusClass: 'error',
      progress: {},
    });
  });

  it('continues without storage work when too little time remains', async () => {
    const user = await insertTestUser();
    await db.insert(api_request_log_2).values(logRow(user.id));

    const outcome = await handleApiRequestLogs({
      request: { user_id: user.id } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.ApiRequestLogs,
        status: UserDeletionStepStatus.Running,
        progress_json: { processed_count: 4 },
      } as UserDeletionStep,
      context: handlerContext(0),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 4 } });
    expect(deleteBlobsMock).not.toHaveBeenCalled();
  });

  it('never emits synthetic canary markers to logs, Sentry, or returned errors', async () => {
    const canary = 'CANARY_API_LOG_MARKER_DO_NOT_EMIT';
    const user = await insertTestUser();
    await db
      .insert(api_request_log_2)
      .values(logRow(user.id, { requested_model: canary, session_id: canary }));
    const canaryOptIns = [optIn('account', user.id)];
    await db
      .insert(ai_gateway_request_logging_opt_ins)
      .values({ opt_ins: canaryOptIns })
      .onConflictDoUpdate({
        target: ai_gateway_request_logging_opt_ins.id,
        set: { opt_ins: canaryOptIns },
      });
    deleteBlobsMock.mockRejectedValueOnce(new Error(`storage failure for ${canary}`));

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const outcome = await handleApiRequestLogs(handlerInput(user.id));

    const serializedOutcome = JSON.stringify(outcome);
    const emitted = [
      serializedOutcome,
      ...consoleSpy.mock.calls.flat(),
      ...warnSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
      ...captureExceptionMock.mock.calls.flat(),
      ...captureMessageMock.mock.calls.flat(),
      ...mockPostHogCapture.mock.calls.flat(),
      ...mockCapturePostHogBatch.mock.calls.flat(),
      ...mockOtelSpanStart.mock.calls.flat(),
      ...mockOtelLogEmit.mock.calls.flat(),
    ].map(String);
    for (const text of emitted) {
      expect(text).not.toContain(canary);
    }
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(captureMessageMock).not.toHaveBeenCalled();
    expect(postHogClientMock).not.toHaveBeenCalled();
    expect(mockPostHogCapture).not.toHaveBeenCalled();
    expect(mockCapturePostHogBatch).not.toHaveBeenCalled();
    expect(mockOtelSpanStart).not.toHaveBeenCalled();
    expect(mockOtelLogEmit).not.toHaveBeenCalled();
    // A plain storage error without AWS metadata is not an STS secret-read failure.
    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_storage_failed',
      httpStatusClass: 'error',
      progress: {},
    });
  });
});
