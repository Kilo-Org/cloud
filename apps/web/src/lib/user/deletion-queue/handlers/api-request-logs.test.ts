import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { api_request_log_2 } from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { apiRequestLogBlobKey } from '@kilocode/web-shared/lib/r2/api-request-log';
import { USER_DELETION_API_REQUEST_LOG_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleApiRequestLogs } from '@/lib/user/deletion-queue/handlers/api-request-logs';

type DeleteCall = { keys: string[]; bucket: string; abortSignal?: AbortSignal };
type DeleteResult = { Errors?: { Key?: string; Code?: string }[] } | undefined;

const mockR2Objects = new Map<string, string>();
let deleteCalls: DeleteCall[] = [];
let deleteHandler: ((keys: string[], call: DeleteCall) => Promise<DeleteResult>) | undefined;

const mockR2Send = jest.fn(
  async (
    command: {
      constructor: { name: string };
      input: { Bucket: string; Delete?: { Objects?: { Key?: string }[] } };
    },
    options?: { abortSignal?: AbortSignal }
  ): Promise<DeleteResult> => {
    if (command.constructor.name !== 'DeleteObjectsCommand') {
      throw new Error(`Unexpected R2 command ${command.constructor.name}`);
    }
    const keys = (command.input.Delete?.Objects ?? [])
      .map(object => object.Key)
      .filter((key): key is string => typeof key === 'string');
    const call: DeleteCall = {
      keys,
      bucket: command.input.Bucket,
      ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {}),
    };
    deleteCalls.push(call);
    const result = deleteHandler ? await deleteHandler(keys, call) : undefined;
    for (const key of keys) mockR2Objects.delete(key);
    return result;
  }
);

jest.mock('@kilocode/web-shared/lib/r2/create-client', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/r2/create-client');
  return { ...actual, createR2Client: jest.fn(() => ({ send: mockR2Send })) };
});

describe('handleApiRequestLogs', () => {
  let envRestore: { restore(): void } | undefined;

  beforeEach(async () => {
    jest.clearAllMocks();
    globalThis.__kilocodeServerSecretRead = undefined;
    mockR2Objects.clear();
    deleteCalls = [];
    deleteHandler = undefined;
    envRestore = jest.replaceProperty(process, 'env', {
      ...process.env,
      R2_ACCOUNT_ID: 'test-account',
      R2_API_REQUEST_LOG_ACCESS_KEY_ID: 'TESTLOGKEYID',
      R2_API_REQUEST_LOG_SECRET_ACCESS_KEY: 'test-secret',
      R2_API_REQUEST_LOG_BUCKET_NAME: 'test-request-log',
    });
    await cleanupDbForTest();
  });

  afterEach(() => {
    envRestore?.restore();
  });

  function requestFor(ownerId: string | null): UserDeletionRequest {
    return {
      id: `request-${ownerId ?? 'missing'}`,
      user_id: ownerId,
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
    } as UserDeletionRequest;
  }

  function step(progress = {}): UserDeletionStep {
    return {
      step_key: UserDeletionStepKey.ApiRequestLogs,
      progress_json: progress,
    } as UserDeletionStep;
  }

  function handlerContext(overrides: Partial<DeletionHandlerContext> = {}): DeletionHandlerContext {
    return {
      requestId: 'request',
      stepKey: UserDeletionStepKey.ApiRequestLogs,
      claimToken: 'claim',
      deadlineAt: Date.now() + 60_000,
      remainingMs: () => 60_000,
      signal: new AbortController().signal,
      ...overrides,
    };
  }

  async function insertLog(userId: string, createdAt?: string) {
    const [row] = await db
      .insert(api_request_log_2)
      .values({
        id: randomUUID(),
        created_at: createdAt ?? new Date().toISOString(),
        kilo_user_id: userId,
        requested_model: 'test/model',
      })
      .returning();
    if (!row) throw new Error('Expected API request log row');
    return row;
  }

  async function insertLogs(userId: string, count: number) {
    await db.execute(sql`
      INSERT INTO ${api_request_log_2} (id, created_at, kilo_user_id, requested_model)
      SELECT gen_random_uuid(), now() - (series * interval '1 second'), ${userId}, 'test/model'
      FROM generate_series(1, ${count}) AS series
    `);
  }

  it('returns configuration_missing when API request log storage is not configured', async () => {
    delete process.env.R2_API_REQUEST_LOG_BUCKET_NAME;
    await expect(
      handleApiRequestLogs({
        request: requestFor(`config-${randomUUID()}`),
        step: step(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });

    process.env.R2_API_REQUEST_LOG_BUCKET_NAME = 'test-request-log';
    delete process.env.R2_API_REQUEST_LOG_ACCESS_KEY_ID;
    await expect(
      handleApiRequestLogs({
        request: requestFor(`config-${randomUUID()}`),
        step: step(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(deleteCalls).toHaveLength(0);
  });

  it('returns not_applicable when the user has no API request logs', async () => {
    await expect(
      handleApiRequestLogs({
        request: requestFor(`empty-${randomUUID()}`),
        step: step(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
    expect(deleteCalls).toHaveLength(0);
  });

  it('deletes only the target user rows and blobs in bounded batches', async () => {
    const targetId = `target-${randomUUID()}`;
    const otherId = `other-${randomUUID()}`;
    const otherRows = [await insertLog(otherId), await insertLog(otherId)];
    await insertLogs(targetId, USER_DELETION_API_REQUEST_LOG_BATCH_SIZE + 2);
    const targetKeys = (
      await db
        .select({ id: api_request_log_2.id, created_at: api_request_log_2.created_at })
        .from(api_request_log_2)
        .where(eq(api_request_log_2.kilo_user_id, targetId))
    ).map(apiRequestLogBlobKey);
    const otherKeys = otherRows.map(apiRequestLogBlobKey);
    for (const key of [...targetKeys, ...otherKeys]) mockR2Objects.set(key, 'stored body');

    const outcome = await handleApiRequestLogs({
      request: requestFor(targetId),
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: targetKeys.length },
    });
    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls[0]?.keys).toHaveLength(USER_DELETION_API_REQUEST_LOG_BATCH_SIZE);
    expect(deleteCalls[1]?.keys).toHaveLength(2);
    for (const call of deleteCalls) {
      expect(call.bucket).toBe('test-request-log');
      expect(call.abortSignal).toBeInstanceOf(AbortSignal);
    }
    expect(deleteCalls.flatMap(call => call.keys).sort()).toEqual([...targetKeys].sort());
    for (const key of targetKeys) {
      expect(mockR2Objects.has(key)).toBe(false);
    }
    for (const key of otherKeys) {
      expect(mockR2Objects.has(key)).toBe(true);
    }

    const remaining = await db.select().from(api_request_log_2);
    expect(remaining.map(row => row.id).sort()).toEqual(otherRows.map(row => row.id).sort());
  });

  it('keeps rows when blob deletion fails and completes on retry', async () => {
    const targetId = `retry-${randomUUID()}`;
    const row = await insertLog(targetId);
    const key = apiRequestLogBlobKey(row);
    mockR2Objects.set(key, 'stored body');
    deleteHandler = async () => {
      throw new Error('R2 unavailable');
    };

    const first = await handleApiRequestLogs({
      request: requestFor(targetId),
      step: step(),
      context: handlerContext(),
    });
    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      httpStatusClass: 'error',
    });
    expect(JSON.stringify(first)).not.toContain(targetId);
    const afterFailure = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetId));
    expect(afterFailure).toHaveLength(1);
    expect(mockR2Objects.has(key)).toBe(true);

    deleteHandler = undefined;
    const retry = await handleApiRequestLogs({
      request: requestFor(targetId),
      step: step(),
      context: handlerContext(),
    });
    expect(retry).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    const remaining = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetId));
    expect(remaining).toEqual([]);
    expect(mockR2Objects.has(key)).toBe(false);
  });

  it('does not treat a thrown not-found error as idempotent blob deletion success', async () => {
    const targetId = `not-found-error-${randomUUID()}`;
    const row = await insertLog(targetId);
    const key = apiRequestLogBlobKey(row);
    mockR2Objects.set(key, 'stored body');
    deleteHandler = async () => {
      const error = new Error('The specified bucket was not found');
      error.name = 'NotFound';
      throw error;
    };

    const outcome = await handleApiRequestLogs({
      request: requestFor(targetId),
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'api_request_log_blob_delete_failed',
      httpStatusClass: 'error',
    });
    const remaining = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetId));
    expect(remaining).toHaveLength(1);
    expect(mockR2Objects.has(key)).toBe(true);
  });

  it('treats already-missing R2 objects as idempotent success', async () => {
    const targetId = `missing-object-${randomUUID()}`;
    const row = await insertLog(targetId);
    const key = apiRequestLogBlobKey(row);
    deleteHandler = async () => ({ Errors: [{ Key: key, Code: 'NoSuchKey' }] });

    const outcome = await handleApiRequestLogs({
      request: requestFor(targetId),
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    const remaining = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetId));
    expect(remaining).toEqual([]);
  });

  it('maps statement timeouts to a redacted retry outcome', async () => {
    const targetId = `timeout-${randomUUID()}`;
    await insertLog(targetId);
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(Object.assign(new Error('statement timeout'), { code: '57014' }));
    try {
      const outcome = await handleApiRequestLogs({
        request: requestFor(targetId),
        step: step(),
        context: handlerContext(),
      });
      expect(outcome).toEqual({
        kind: 'retry',
        errorCode: 'api_request_log_delete_timeout',
        httpStatusClass: 'timeout',
      });
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('returns continue without doing work when the deadline is too close', async () => {
    const targetId = `deadline-${randomUUID()}`;
    await insertLog(targetId);
    const controller = new AbortController();
    controller.abort();

    await expect(
      handleApiRequestLogs({
        request: requestFor(targetId),
        step: step(),
        context: handlerContext({ signal: controller.signal }),
      })
    ).resolves.toMatchObject({ kind: 'continue' });
    await expect(
      handleApiRequestLogs({
        request: requestFor(targetId),
        step: step(),
        context: handlerContext({ remainingMs: () => 1_000 }),
      })
    ).resolves.toMatchObject({ kind: 'continue' });
    expect(deleteCalls).toHaveLength(0);
    const rows = await db
      .select()
      .from(api_request_log_2)
      .where(eq(api_request_log_2.kilo_user_id, targetId));
    expect(rows).toHaveLength(1);
  });
});
