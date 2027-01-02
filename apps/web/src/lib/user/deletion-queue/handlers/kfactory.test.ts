import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  USER_DELETION_PROVIDER_TIMEOUT_MS,
  USER_DELETION_RESOURCE_BATCH_SIZE,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import {
  kfactoryPgConfig,
  kfactorySafeErrorFields,
  openKFactoryDatabase,
  type KFactoryDatabase,
} from '@/lib/kfactory/database';
import {
  countKFactoryOwnerBlobRows,
  decodeKFactoryErasureCursor,
  encodeKFactoryErasureCursor,
  eraseKFactoryOwnerData,
  listKFactoryOwnerBlobBatch,
  type KFactoryErasureBlobRow,
  type KFactoryErasureCursor,
} from '@/lib/kfactory/erasure';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleKfactoryData } from '@/lib/user/deletion-queue/handlers/kfactory';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/database', () => ({
  ...jest.requireActual('@/lib/kfactory/database'),
  openKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/erasure', () => {
  const actual = jest.requireActual('@/lib/kfactory/erasure');
  return {
    ...actual,
    listKFactoryOwnerBlobBatch: jest.fn(),
    countKFactoryOwnerBlobRows: jest.fn(),
    eraseKFactoryOwnerData: jest.fn(),
  };
});

const readServerSecretMock = jest.mocked(readServerSecret);
const kfactoryBlobStoreMock = jest.mocked(kfactoryBlobStore);
const openKFactoryDatabaseMock = jest.mocked(openKFactoryDatabase);
const listBatchMock = jest.mocked(listKFactoryOwnerBlobBatch);
const countRowsMock = jest.mocked(countKFactoryOwnerBlobRows);
const eraseOwnerMock = jest.mocked(eraseKFactoryOwnerData);

const fakeDb = {} as KFactoryDatabase;
const workspaceOwnerId = 'user:synthetic-owner';
const legacyOwnerId = 'synthetic-owner';
const erasedOwnerIds = [workspaceOwnerId, legacyOwnerId] as const;
const poolEnd = jest.fn().mockResolvedValue(undefined);

function testRow(
  kind: KFactoryErasureBlobRow['kind'],
  id: string,
  createdAt: string
): KFactoryErasureBlobRow {
  return {
    kind,
    id,
    objectKey: `${kind === 'content' ? 'content' : 'instructions'}/${id}`,
    createdAt,
  };
}

function testCursor(row: KFactoryErasureBlobRow): KFactoryErasureCursor {
  return { kind: row.kind, createdAt: row.createdAt, id: row.id };
}

function createStore() {
  const calls: string[] = [];
  const deleteMock = jest.fn(async (key: string) => {
    calls.push(`delete:${key}`);
  });
  const store: KFactoryBlobStore = {
    put: jest.fn(async () => undefined),
    get: jest.fn(async () => null),
    delete: deleteMock,
  };
  return { store, calls, deleteMock };
}

describe('handleKfactoryData', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    readServerSecretMock.mockResolvedValue('factory');
    openKFactoryDatabaseMock.mockReturnValue({
      db: fakeDb as unknown as ReturnType<typeof openKFactoryDatabase>['db'],
      pool: { end: poolEnd } as unknown as ReturnType<typeof openKFactoryDatabase>['pool'],
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns not_applicable for an authoritative absence without reading secrets', async () => {
    const outcome = await handleKfactoryData({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(readServerSecretMock).not.toHaveBeenCalled();
    expect(openKFactoryDatabaseMock).not.toHaveBeenCalled();
  });

  it('fails closed when configuration is missing in production', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    readServerSecretMock.mockRejectedValue(
      Object.assign(new Error('missing secret'), { reason: 'missing' })
    );
    try {
      const outcome = await handleKfactoryData({
        request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
        step: step({}),
        context: handlerContext(),
      });

      expect(outcome).toEqual({
        kind: 'needs_attention',
        errorCode: 'configuration_missing',
        progress: {},
      });
      expect(openKFactoryDatabaseMock).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it('retries a transient STS secret read failure', async () => {
    readServerSecretMock.mockRejectedValue(new Error('sts transport down'));

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'secret_read_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(openKFactoryDatabaseMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when missing configuration is unprovisioned outside production', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env });
    delete process.env.FACTORY_BLOB_STORE_ID;
    delete process.env.FACTORY_DATABASE_URL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    readServerSecretMock.mockResolvedValue('');
    try {
      const outcome = await handleKfactoryData({
        request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
        step: step({}),
        context: handlerContext(),
      });

      expect(outcome).toEqual({ kind: 'not_applicable' });
      expect(openKFactoryDatabaseMock).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it('treats an unprovisioned Vercel preview as not_applicable despite NODE_ENV production', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    delete process.env.FACTORY_BLOB_STORE_ID;
    delete process.env.FACTORY_DATABASE_URL;
    readServerSecretMock.mockResolvedValue('');
    try {
      const outcome = await handleKfactoryData({
        request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
        step: step({}),
        context: handlerContext(),
      });

      expect(outcome).toEqual({ kind: 'not_applicable' });
      expect(openKFactoryDatabaseMock).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it('deletes private blob objects before erasing owner database rows', async () => {
    const content = testRow(
      'content',
      '00000000-0000-4000-8000-000000000011',
      '2026-01-01T00:00:00.000000Z'
    );
    const instruction = testRow(
      'instructions',
      '00000000-0000-4000-8000-000000000012',
      '2026-01-02T00:00:00.000000Z'
    );
    const { store, calls } = createStore();
    kfactoryBlobStoreMock.mockResolvedValue(store);
    listBatchMock.mockResolvedValueOnce({
      rows: [content, instruction],
      lastCursor: testCursor(instruction),
    });
    listBatchMock.mockResolvedValueOnce({ rows: [] });
    countRowsMock.mockResolvedValue(2);
    eraseOwnerMock.mockImplementation(async () => {
      calls.push('erase');
      return 2;
    });

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(calls).toEqual([
      `delete:${content.objectKey}`,
      `delete:${instruction.objectKey}`,
      'erase',
      'erase',
    ]);
    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: {
        processed_count: 2,
        cursor: encodeKFactoryErasureCursor(testCursor(instruction)),
      },
    });
    expect(poolEnd).toHaveBeenCalled();
  });

  it('retries on blob deletion failure without erasing rows or emitting synthetic canary text', async () => {
    const canary = 'SYNTHETIC_CANARY_KFACTORY_CONTENT_DO_NOT_EMIT';
    const row = testRow(
      'content',
      '00000000-0000-4000-8000-000000000021',
      '1970-01-01T00:00:00.000000Z'
    );
    row.objectKey = `content/${canary}`;
    const deleteMock = jest.fn().mockRejectedValue(new Error(`blob delete failed ${canary}`));
    kfactoryBlobStoreMock.mockResolvedValue({
      put: async () => undefined,
      get: async () => null,
      delete: deleteMock,
    });
    listBatchMock.mockResolvedValueOnce({ rows: [row], lastCursor: testCursor(row) });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(eraseOwnerMock).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toContain(canary);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleLog).not.toHaveBeenCalled();
    expect(poolEnd).toHaveBeenCalled();
  });

  it('stops deleting blobs between rows when the handler deadline is exhausted', async () => {
    const first = testRow(
      'content',
      '00000000-0000-4000-8000-000000000032',
      '1970-01-01T00:00:00.000000Z'
    );
    const second = testRow(
      'content',
      '00000000-0000-4000-8000-000000000033',
      '1970-01-01T00:00:00.000000Z'
    );
    const { store, deleteMock } = createStore();
    kfactoryBlobStoreMock.mockResolvedValue(store);
    listBatchMock.mockResolvedValueOnce({
      rows: [first, second],
      lastCursor: testCursor(second),
    });

    let remainingCalls = 0;
    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(() => {
        remainingCalls += 1;
        return remainingCalls <= 3 ? 60_000 : 0;
      }),
    });

    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith(first.objectKey);
    expect(eraseOwnerMock).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: 'continue', progress: {} });
    expect(poolEnd).toHaveBeenCalled();
  });

  it('tracks the cursor across continue ticks and resumes blob deletion', async () => {
    const row = testRow(
      'content',
      '00000000-0000-4000-8000-000000000031',
      '1970-01-01T00:00:00.000000Z'
    );
    const { store } = createStore();
    kfactoryBlobStoreMock.mockResolvedValue(store);
    listBatchMock.mockResolvedValueOnce({ rows: [row], lastCursor: testCursor(row) });
    listBatchMock.mockResolvedValueOnce({ rows: [] });
    countRowsMock.mockResolvedValue(1);
    eraseOwnerMock.mockResolvedValue(1);

    let remainingCalls = 0;
    const first = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(() => {
        remainingCalls += 1;
        return remainingCalls <= 3 ? 60_000 : 0;
      }),
    });

    expect(first).toEqual({
      kind: 'continue',
      progress: {
        processed_count: 1,
        cursor: encodeKFactoryErasureCursor(testCursor(row)),
      },
    });
    expect(eraseOwnerMock).not.toHaveBeenCalled();

    const savedProgress = first.kind === 'continue' ? first.progress : undefined;
    const second = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step(savedProgress ?? {}),
      context: handlerContext(),
    });

    expect(listBatchMock).toHaveBeenNthCalledWith(
      2,
      fakeDb,
      erasedOwnerIds,
      decodeKFactoryErasureCursor(encodeKFactoryErasureCursor(testCursor(row))),
      USER_DELETION_RESOURCE_BATCH_SIZE
    );
    expect(eraseOwnerMock).toHaveBeenCalledTimes(2);
    expect(eraseOwnerMock).toHaveBeenNthCalledWith(1, fakeDb, workspaceOwnerId);
    expect(eraseOwnerMock).toHaveBeenNthCalledWith(2, fakeDb, legacyOwnerId);
    expect(countRowsMock).toHaveBeenCalledWith(fakeDb, erasedOwnerIds);
    expect(second).toEqual({
      kind: 'succeeded',
      progress: {
        processed_count: 1,
        cursor: encodeKFactoryErasureCursor(testCursor(row)),
      },
    });
  });

  it('returns not_applicable when no content rows or blobs exist and erase deletes nothing', async () => {
    listBatchMock.mockResolvedValue({ rows: [] });
    countRowsMock.mockResolvedValue(0);
    eraseOwnerMock.mockResolvedValue(0);

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
    expect(eraseOwnerMock).toHaveBeenCalledTimes(2);
    expect(listBatchMock).toHaveBeenCalledWith(
      fakeDb,
      erasedOwnerIds,
      undefined,
      USER_DELETION_RESOURCE_BATCH_SIZE
    );
  });

  it('yields between the Personal and legacy owner erasures when the time budget runs low', async () => {
    listBatchMock.mockResolvedValue({ rows: [], lastCursor: undefined });
    countRowsMock.mockResolvedValue(0);
    let remaining = 60_000;
    eraseOwnerMock.mockImplementation(async (_db, ownerId) => {
      if (ownerId === workspaceOwnerId) remaining = 0;
      return 1;
    });

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(() => remaining),
    });

    expect(outcome).toEqual({
      kind: 'continue',
      progress: { page_offset: 1, scanned_count: 1 },
    });
    expect(eraseOwnerMock).toHaveBeenCalledTimes(1);
    expect(eraseOwnerMock).toHaveBeenCalledWith(fakeDb, workspaceOwnerId);

    const savedProgress = outcome.kind === 'continue' ? outcome.progress : undefined;
    eraseOwnerMock.mockClear();
    listBatchMock.mockClear();
    countRowsMock.mockClear();

    const resumed = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step(savedProgress ? { ...savedProgress } : {}),
      context: handlerContext(),
    });

    expect(listBatchMock).not.toHaveBeenCalled();
    expect(countRowsMock).not.toHaveBeenCalled();
    expect(eraseOwnerMock).toHaveBeenCalledTimes(1);
    expect(eraseOwnerMock).toHaveBeenCalledWith(fakeDb, legacyOwnerId);
    expect(resumed).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 2 },
    });
  });

  it('keeps blob progress when resuming after a partial owner erasure', async () => {
    const row = testRow(
      'content',
      '00000000-0000-4000-8000-000000000061',
      '1970-01-01T00:00:00.000000Z'
    );
    const { store } = createStore();
    kfactoryBlobStoreMock.mockResolvedValue(store);
    listBatchMock.mockResolvedValueOnce({ rows: [row], lastCursor: testCursor(row) });
    listBatchMock.mockResolvedValueOnce({ rows: [] });
    countRowsMock.mockResolvedValue(1);
    let remaining = 60_000;
    eraseOwnerMock.mockImplementation(async (_db, ownerId) => {
      if (ownerId === workspaceOwnerId) {
        remaining = 0;
        return 5;
      }
      return 7;
    });

    const first = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(() => remaining),
    });

    expect(first).toEqual({
      kind: 'continue',
      progress: { processed_count: 1, page_offset: 1, scanned_count: 5 },
    });

    const savedProgress = first.kind === 'continue' ? first.progress : undefined;
    eraseOwnerMock.mockClear();
    listBatchMock.mockClear();
    countRowsMock.mockClear();

    const resumed = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step(savedProgress ? { ...savedProgress } : {}),
      context: handlerContext(),
    });

    expect(eraseOwnerMock).toHaveBeenCalledTimes(1);
    expect(eraseOwnerMock).toHaveBeenCalledWith(fakeDb, legacyOwnerId);
    expect(resumed).toEqual({
      kind: 'succeeded',
      progress: { processed_count: 1 },
    });
  });

  it('deletes legacy bare-owner blobs and rows alongside the Personal workspace', async () => {
    const legacyRow = testRow(
      'content',
      '00000000-0000-4000-8000-000000000051',
      '2025-12-31T00:00:00.000000Z'
    );
    const personalRow = testRow(
      'instructions',
      '00000000-0000-4000-8000-000000000052',
      '2026-01-01T00:00:00.000000Z'
    );
    const { store, deleteMock } = createStore();
    kfactoryBlobStoreMock.mockResolvedValue(store);
    listBatchMock.mockResolvedValueOnce({
      rows: [legacyRow, personalRow],
      lastCursor: testCursor(personalRow),
    });
    listBatchMock.mockResolvedValueOnce({ rows: [] });
    countRowsMock.mockResolvedValue(2);
    eraseOwnerMock.mockResolvedValueOnce(2).mockResolvedValueOnce(3);

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(listBatchMock).toHaveBeenCalledWith(
      fakeDb,
      erasedOwnerIds,
      undefined,
      USER_DELETION_RESOURCE_BATCH_SIZE
    );
    expect(deleteMock).toHaveBeenCalledWith(legacyRow.objectKey);
    expect(deleteMock).toHaveBeenCalledWith(personalRow.objectKey);
    expect(eraseOwnerMock).toHaveBeenNthCalledWith(1, fakeDb, workspaceOwnerId);
    expect(eraseOwnerMock).toHaveBeenNthCalledWith(2, fakeDb, legacyOwnerId);
    expect(countRowsMock).toHaveBeenCalledWith(fakeDb, erasedOwnerIds);
    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: {
        processed_count: 2,
        cursor: encodeKFactoryErasureCursor(testCursor(personalRow)),
      },
    });
  });

  it('re-scans when the final uncursored count finds an owner row missed by the cursor', async () => {
    const row = testRow(
      'content',
      '00000000-0000-4000-8000-000000000041',
      '1970-01-01T00:00:00.000000Z'
    );
    const { store } = createStore();
    kfactoryBlobStoreMock.mockResolvedValue(store);
    listBatchMock.mockResolvedValueOnce({ rows: [row], lastCursor: testCursor(row) });
    listBatchMock.mockResolvedValue({ rows: [] });
    countRowsMock.mockResolvedValue(2);

    const outcome = await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 0 } });
    expect(eraseOwnerMock).not.toHaveBeenCalled();
  });

  it('opens the KFactory pool with the deletion provider connect timeout for Neon cold starts', async () => {
    listBatchMock.mockResolvedValue({ rows: [] });
    countRowsMock.mockResolvedValue(0);
    eraseOwnerMock.mockResolvedValue(0);

    await handleKfactoryData({
      request: { user_id: 'synthetic-owner' } as UserDeletionRequest,
      step: step({}),
      context: handlerContext(),
    });

    expect(openKFactoryDatabaseMock).toHaveBeenCalledWith('factory', {
      connectionTimeoutMillis: USER_DELETION_PROVIDER_TIMEOUT_MS,
    });
  });

  it.each(['list_blobs', 'count_blobs', 'erase_owner_data'] as const)(
    'logs sanitized SQLSTATE diagnostics on %s failure without emitting canary text',
    async phase => {
      const canary = 'SYNTHETIC_CANARY_KFACTORY_SQL_DO_NOT_EMIT';
      const cause = Object.assign(new pg.DatabaseError(`function missing ${canary}`, 0, 'error'), {
        code: '42883',
      });
      const wrapped = new DrizzleQueryError(`SELECT '${canary}'`, [canary], cause);

      if (phase === 'list_blobs') {
        listBatchMock.mockRejectedValueOnce(wrapped);
      } else {
        listBatchMock.mockResolvedValue({ rows: [] });
      }
      if (phase === 'count_blobs') {
        countRowsMock.mockRejectedValueOnce(wrapped);
      } else if (phase === 'erase_owner_data') {
        countRowsMock.mockResolvedValue(0);
        eraseOwnerMock.mockRejectedValueOnce(wrapped);
      }

      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const outcome = await handleKfactoryData({
        request: { user_id: `owner-${canary}` } as UserDeletionRequest,
        step: step({}),
        context: handlerContext(),
      });

      expect(outcome).toEqual({
        kind: 'retry',
        errorCode: 'kfactory_erasure_failed',
        httpStatusClass: 'error',
        progress: {},
      });
      expect(warn).toHaveBeenCalledWith('KFactory erasure failed', {
        phase,
        errorName: 'DrizzleQueryError',
        code: '42883',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(canary);
      expect(JSON.stringify(outcome)).not.toContain(canary);
    }
  );
});

describe('kfactoryPgConfig timeout override and kfactorySafeErrorFields', () => {
  it('defaults connect timeout to 2s and accepts positive finite overrides', () => {
    const parsed = new URL('postgres://neon.example/factory');
    parsed.username = 'fixture-user';
    parsed.password = 'fixture-password';
    const url = parsed.toString();
    expect(kfactoryPgConfig(url).connectionTimeoutMillis).toBe(2_000);
    expect(kfactoryPgConfig(url, { connectionTimeoutMillis: 8_000 }).connectionTimeoutMillis).toBe(
      8_000
    );
    expect(kfactoryPgConfig(url, { connectionTimeoutMillis: 0 }).connectionTimeoutMillis).toBe(
      2_000
    );
    expect(kfactoryPgConfig(url, { connectionTimeoutMillis: -50 }).connectionTimeoutMillis).toBe(
      2_000
    );
    expect(
      kfactoryPgConfig(url, { connectionTimeoutMillis: Number.NaN }).connectionTimeoutMillis
    ).toBe(2_000);
  });

  it('extracts sanitized SQLSTATE, errno, TLS codes, and pg timeout kinds across Drizzle cause chains', () => {
    const canary = 'SYNTHETIC_CANARY_NEVER_LOG';
    const pgTimeout = new Error('timeout exceeded when trying to connect');
    const drizzleTimeout = new DrizzleQueryError(`SELECT '${canary}'`, [canary], pgTimeout);
    expect(kfactorySafeErrorFields(drizzleTimeout)).toEqual({
      errorName: 'DrizzleQueryError',
      timeoutKind: 'connect_timeout',
    });

    const dbErr = Object.assign(new pg.DatabaseError(`permission denied ${canary}`, 0, 'error'), {
      code: '42501',
    });
    expect(kfactorySafeErrorFields(dbErr)).toEqual({
      errorName: 'DatabaseError',
      code: '42501',
    });

    expect(
      kfactorySafeErrorFields(new Error('Connection terminated due to connection timeout'))
    ).toEqual({
      errorName: 'Error',
      timeoutKind: 'connect_timeout',
    });
    expect(kfactorySafeErrorFields(new Error('Query read timeout'))).toEqual({
      errorName: 'Error',
      timeoutKind: 'query_timeout',
    });
    expect(
      kfactorySafeErrorFields(Object.assign(new Error(canary), { code: 'ETIMEDOUT' }))
    ).toEqual({
      errorName: 'Error',
      code: 'ETIMEDOUT',
    });
    expect(
      kfactorySafeErrorFields(Object.assign(new Error(canary), { code: 'CERT_HAS_EXPIRED' }))
    ).toEqual({
      errorName: 'Error',
      code: 'CERT_HAS_EXPIRED',
    });

    const unsafe = Object.assign(new Error(canary), {
      name: `Bad Name ${canary}`,
      code: canary,
    });
    unsafe.cause = unsafe;
    expect(kfactorySafeErrorFields(unsafe)).toEqual({ errorName: 'Error' });
    expect(kfactorySafeErrorFields('raw string secret')).toEqual({ errorName: 'NonErrorThrow' });
  });
});

function step(progress_json: UserDeletionTaskProgress): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.KfactoryData,
    status: UserDeletionStepStatus.Running,
    progress_json,
  } as UserDeletionStep;
}

function handlerContext(remainingMs: () => number = () => 60_000): DeletionHandlerContext {
  return {
    requestId: 'req-kfactory-data',
    stepKey: UserDeletionStepKey.KfactoryData,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs,
    signal: new AbortController().signal,
  };
}
