// @jest-needs-db
import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { PUT } from './route';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  resolveOrganizationAccessAndFetchOrg,
  StaffRequestRefusal,
} from '@kilocode/web-shared/routers/organizations/utils';
import { getIndexStorage } from '@/lib/code-indexing/storage';
import { createFlexibleAIAttributionTracker } from '@/lib/ai-attribution-service';
import { MilvusIndexStorage } from '@/lib/code-indexing/milvus-storage';
import { EmbeddingService } from '@/lib/embeddings/embedding-providers';
import { db } from '@kilocode/web-shared/lib/drizzle';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  CODE_INDEXING_ENABLED_USER_IDS: 'allowlisted-user',
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  resolveOrganizationAccessAndFetchOrg: jest.fn(),
}));

jest.mock('@/lib/code-indexing/availability.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/code-indexing/availability.server'),
  isCodeIndexingEnabled: () => true,
}));

jest.mock('@/lib/code-indexing/storage', () => ({ getIndexStorage: jest.fn() }));
jest.mock('@/lib/ai-attribution-service', () => ({
  createFlexibleAIAttributionTracker: jest.fn(),
}));
jest.mock('@/lib/code-indexing/posthog-tracking', () => ({ trackCodeIndexingUpsert: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedResolveOrganizationAccessAndFetchOrg = jest.mocked(
  resolveOrganizationAccessAndFetchOrg
);
const mockedGetIndexStorage = jest.mocked(getIndexStorage);

const ORGANIZATION_ID = '6f1c2b8e-0d3a-4b8e-9a51-1c2d3e4f5a6b';
const FIXED_FAILURE = 'An error occurred while processing the file';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function contentWithChunks(chunkCount: number): string {
  const line = 'x'.repeat(2000);
  return `${Array.from({ length: chunkCount * 4 }, () => line).join('\n')}\n`;
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(predicate()).toBe(true);
}

function admitUpload(): void {
  mockedGetUserFromAuth.mockResolvedValue({
    authFailedResponse: null,
    user: { id: 'member-1', is_admin: false },
    credential: 'human_bearer',
  } as never);
  mockedResolveOrganizationAccessAndFetchOrg.mockResolvedValue({
    access: { kind: 'member', role: 'owner' },
    user: { id: 'member-1', is_admin: false },
    organization: {
      id: ORGANIZATION_ID,
      settings: { code_indexing_enabled: true },
    },
  } as never);
  jest.mocked(createFlexibleAIAttributionTracker).mockReturnValue({
    processChunk: jest.fn(),
    getStats: async () => ({ totalLines: 1, totalAiLines: 1, retentionScore: 0 }),
  });
}

function upload(
  organizationId: string | null = ORGANIZATION_ID,
  content = 'export const a = 1;\n'
): NextRequest {
  // Build the multipart bytes directly instead of passing FormData: cancelling a FormData-backed
  // Request body mid-stream raises an asynchronous stream-controller error in Node 24.
  const boundary = '----kilo-upsert-by-file-test';
  const fields: [string, string][] = [];
  if (organizationId !== null) fields.push(['organizationId', organizationId]);
  fields.push(['projectId', 'acme/app'], ['filePath', 'src/a.ts'], ['fileHash', 'hash-1']);
  const encoder = new TextEncoder();
  const parts = fields.map(line =>
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${line[0]}"\r\n\r\n${line[1]}\r\n`
    )
  );
  parts.push(
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.ts"\r\nContent-Type: application/octet-stream\r\n\r\n`
    ),
    encoder.encode(content),
    encoder.encode(`\r\n--${boundary}--\r\n`)
  );
  const body = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return new NextRequest('http://localhost:3000/api/code-indexing/upsert-by-file', {
    method: 'PUT',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
}

describe('PUT /api/code-indexing/upsert-by-file', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('answers an unauthenticated request with the auth refusal and reads nothing', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401 }
      ),
    } as never);

    const response = await PUT(upload());

    expect(response.status).toBe(401);
    expect(mockedResolveOrganizationAccessAndFetchOrg).not.toHaveBeenCalled();
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('refuses a UTS upload that changes the bound organization in the multipart body', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'fixture-account' },
      userBearerFamily: 'uts',
      organizationId: 'd142fe1b-24b6-4b70-b503-002fd0867a3c',
    } as never);

    const response = await PUT(upload());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedResolveOrganizationAccessAndFetchOrg).not.toHaveBeenCalled();
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('admits organization staff as a write of this request and passes its refusal through before any index change', async () => {
    const admin = { id: 'admin-1', is_admin: true };
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: admin,
      credential: 'session',
    } as never);
    mockedResolveOrganizationAccessAndFetchOrg.mockRejectedValue(
      new TRPCError({
        code: 'FORBIDDEN',
        message: 'Admin access required',
        cause: new StaffRequestRefusal(
          NextResponse.json({ success: false, error: 'MFA_REQUIRED' }, { status: 403 }),
          undefined
        ),
      })
    );

    const response = await PUT(upload());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'MFA_REQUIRED' });
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedResolveOrganizationAccessAndFetchOrg).toHaveBeenCalledWith(
      expect.objectContaining({
        user: admin,
        restAuth: expect.objectContaining({ user: admin }),
        auditSurface: 'rest',
        auditMethod: 'PUT',
        headersList: expect.any(Headers),
      }),
      ORGANIZATION_ID,
      expect.objectContaining({ auditReason: 'organization_fetch' })
    );
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('answers a staff bearer without the personal entitlement with the documented 403', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'admin-1', is_admin: true },
      credential: 'human_bearer',
    } as never);

    const response = await PUT(upload(null));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Code indexing is not enabled for this account',
      message: 'Code indexing is not enabled for this account',
    });
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('answers an organization with indexing switched off with the documented 403', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
    } as never);
    mockedResolveOrganizationAccessAndFetchOrg.mockResolvedValue({
      access: { kind: 'member', role: 'owner' },
      user: { id: 'member-1', is_admin: false },
      organization: {
        id: ORGANIZATION_ID,
        settings: { code_indexing_enabled: false },
      },
    } as never);

    const response = await PUT(upload());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Code indexing is not enabled for this organization',
      message: 'Code indexing is not enabled for this organization',
    });
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('answers an organization with no explicit indexing setting with the documented 403', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
    } as never);
    mockedResolveOrganizationAccessAndFetchOrg.mockResolvedValue({
      access: { kind: 'member', role: 'owner' },
      user: { id: 'member-1', is_admin: false },
      organization: { id: ORGANIZATION_ID, settings: {} },
    } as never);

    const response = await PUT(upload());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Code indexing is not enabled for this organization',
      message: 'Code indexing is not enabled for this organization',
    });
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('rejects a malformed organization id with 400 before membership lookup', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
    } as never);

    const response = await PUT(upload('not-a-uuid'));

    expect(response.status).toBe(400);
    expect(mockedResolveOrganizationAccessAndFetchOrg).not.toHaveBeenCalled();
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test.each([
    { name: 'omitted', organizationId: null },
    { name: 'empty', organizationId: '' },
  ])(
    'refuses a legacy organization-scoped upload with $name organizationId before touching the index',
    async ({ organizationId }) => {
      mockedGetUserFromAuth.mockResolvedValue({
        authFailedResponse: null,
        user: { id: 'allowlisted-user', is_admin: false },
        credential: 'human_bearer',
        signedOrganizationId: ORGANIZATION_ID,
      } as never);
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const response = await PUT(upload(organizationId));

        expect(response.status).toBe(403);
        expect(consoleError).not.toHaveBeenCalled();
        expect(captureException).not.toHaveBeenCalled();
        expect(mockedResolveOrganizationAccessAndFetchOrg).not.toHaveBeenCalled();
        expect(mockedGetIndexStorage).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
      }
    }
  );

  test('refuses a legacy organization-scoped upload naming another organization before membership lookup', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
      signedOrganizationId: ORGANIZATION_ID,
    } as never);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await PUT(upload('6f1c2b8e-0d3a-4b8e-9a51-1c2d3e4f5a6c'));

      expect(response.status).toBe(403);
      expect(consoleError).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(mockedResolveOrganizationAccessAndFetchOrg).not.toHaveBeenCalled();
      expect(mockedGetIndexStorage).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  test.each([
    ['just over the file limit', 1024 * 1024 + 1],
    ['over the request bound', 2 * 1024 * 1024],
  ])('refuses a file %s and keeps its indexed chunks', async (_label, size) => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
    } as never);

    const response = await PUT(upload(ORGANIZATION_ID, 'x'.repeat(size)));

    expect(response.status).toBe(413);
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('keeps 500 for an unexpected failure', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
    } as never);
    mockedResolveOrganizationAccessAndFetchOrg.mockRejectedValue(new Error('database unavailable'));

    const response = await PUT(upload());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Internal Server Error',
      message: FIXED_FAILURE,
    });
    expect(mockedGetIndexStorage).not.toHaveBeenCalled();
  });

  test('does not expose an embedding SDK error in the response, logs, or Sentry', async () => {
    const marker = 'synthetic-embedding-provider-detail';
    const sdkError = Object.assign(new Error(marker, { cause: new Error(marker) }), {
      body: marker,
      status: 429,
    });
    const embeddings = new EmbeddingService('mistral');
    const storage = new MilvusIndexStorage(embeddings);
    const embedMany = jest.spyOn(embeddings, 'embedMany').mockRejectedValue(sdkError);
    const deleteByFilePath = jest.spyOn(storage, 'deleteByFilePath').mockResolvedValue(undefined);
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: { id: 'member-1', is_admin: false },
      credential: 'human_bearer',
    } as never);
    mockedResolveOrganizationAccessAndFetchOrg.mockResolvedValue({
      access: { kind: 'member', role: 'owner' },
      user: { id: 'member-1', is_admin: false },
      organization: {
        id: ORGANIZATION_ID,
        settings: { code_indexing_enabled: true },
      },
    } as never);
    mockedGetIndexStorage.mockReturnValue(storage);
    jest.mocked(createFlexibleAIAttributionTracker).mockReturnValue({
      processChunk: jest.fn(),
      getStats: async () => ({ totalLines: null, totalAiLines: null, retentionScore: null }),
    });

    const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await PUT(upload());

      expect(embedMany).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: 'Internal Server Error',
        message: FIXED_FAILURE,
      });
      expect(consoleLog).not.toHaveBeenCalled();
      expect(consoleError.mock.calls).toEqual([['[code-indexing-upsert-by-file]', FIXED_FAILURE]]);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(new Error(FIXED_FAILURE), {
        extra: { url: 'http://localhost:3000/api/code-indexing/upsert-by-file', method: 'PUT' },
      });
      expect(jest.mocked(captureException).mock.calls[0][0]).not.toHaveProperty('cause');
    } finally {
      consoleLog.mockRestore();
      consoleError.mockRestore();
      embedMany.mockRestore();
      deleteByFilePath.mockRestore();
    }
  });

  test('overlaps the next embedding with the prior upsert, bounds in-flight work, and keeps writes ordered', async () => {
    admitUpload();
    const upsertDeferreds = [deferred<number>(), deferred<number>(), deferred<number>()];
    const calls: string[] = [];
    const prepareBatches: number[] = [];
    const upsertOrder: number[] = [];
    let upsertIndex = 0;
    const session = {
      deleteByFilePath: jest.fn(async () => {
        calls.push('delete');
      }),
      prepareBatch: jest.fn(async () => {
        const index = prepareBatches.length;
        prepareBatches.push(index);
        calls.push(`prepare-${index}`);
        return { data: [], chunkCount: 4 };
      }),
      upsertPrepared: jest.fn(() => {
        const index = upsertIndex++;
        upsertOrder.push(index);
        calls.push(`upsert-${index}`);
        return upsertDeferreds[index].promise;
      }),
    };
    mockedGetIndexStorage.mockReturnValue({
      createUploadSession: () => session,
    } as never);
    const insert = jest.spyOn(db, 'insert');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const responsePromise = PUT(upload(ORGANIZATION_ID, contentWithChunks(12)));

      await waitUntil(() => prepareBatches.length === 2);
      expect(calls[0]).toBe('delete');
      expect(calls.slice(0, 3)).toEqual(['delete', 'prepare-0', 'upsert-0']);
      expect(prepareBatches).toEqual([0, 1]);
      expect(upsertOrder).toEqual([0]);

      await flushAsync();
      expect(prepareBatches).toEqual([0, 1]);
      expect(upsertOrder).toEqual([0]);

      upsertDeferreds[0].resolve(4);
      await waitUntil(() => prepareBatches.length === 3 && upsertOrder.length === 2);
      expect(upsertOrder).toEqual([0, 1]);
      expect(calls).toEqual([
        'delete',
        'prepare-0',
        'upsert-0',
        'prepare-1',
        'upsert-1',
        'prepare-2',
      ]);

      upsertDeferreds[1].resolve(4);
      await waitUntil(() => upsertOrder.length === 3);
      upsertDeferreds[2].reject(new Error('synthetic upsert failure'));

      const response = await responsePromise;
      expect(response.status).toBe(500);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      insert.mockRestore();
      consoleError.mockRestore();
    }
  });

  test('drains an in-flight upsert before failing and never writes a success manifest when the next embedding fails', async () => {
    admitUpload();
    const prepareSecond = deferred<{ data: []; chunkCount: number }>();
    const firstUpsert = deferred<number>();
    const prepareBatch = jest
      .fn()
      .mockResolvedValueOnce({ data: [], chunkCount: 4 })
      .mockReturnValueOnce(prepareSecond.promise);
    const upsertPrepared = jest.fn(() => firstUpsert.promise);
    const session = {
      deleteByFilePath: jest.fn(async () => {}),
      prepareBatch,
      upsertPrepared,
    };
    mockedGetIndexStorage.mockReturnValue({
      createUploadSession: () => session,
    } as never);
    const insert = jest.spyOn(db, 'insert');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      let settled = false;
      const responsePromise = PUT(upload(ORGANIZATION_ID, contentWithChunks(8))).then(response => {
        settled = true;
        return response;
      });

      await waitUntil(() => prepareBatch.mock.calls.length === 2);
      prepareSecond.reject(new Error('synthetic embedding failure'));
      await flushAsync();

      expect(settled).toBe(false);
      expect(upsertPrepared).toHaveBeenCalledTimes(1);

      firstUpsert.resolve(4);
      const response = await responsePromise;
      expect(response.status).toBe(500);
      expect(upsertPrepared).toHaveBeenCalledTimes(1);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      insert.mockRestore();
      consoleError.mockRestore();
    }
  });

  test('stops scheduling writes and drains a pending embedding when an earlier upsert fails', async () => {
    admitUpload();
    const prepareSecond = deferred<{ data: []; chunkCount: number }>();
    const firstUpsert = deferred<number>();
    const prepareBatch = jest
      .fn()
      .mockResolvedValueOnce({ data: [], chunkCount: 4 })
      .mockReturnValueOnce(prepareSecond.promise);
    const upsertPrepared = jest.fn(() => firstUpsert.promise);
    const session = {
      deleteByFilePath: jest.fn(async () => {}),
      prepareBatch,
      upsertPrepared,
    };
    mockedGetIndexStorage.mockReturnValue({
      createUploadSession: () => session,
    } as never);
    const insert = jest.spyOn(db, 'insert');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      let settled = false;
      const responsePromise = PUT(upload(ORGANIZATION_ID, contentWithChunks(8))).then(response => {
        settled = true;
        return response;
      });

      await waitUntil(() => prepareBatch.mock.calls.length === 2);
      firstUpsert.reject(new Error('synthetic upsert failure'));
      await flushAsync();

      expect(settled).toBe(false);
      expect(upsertPrepared).toHaveBeenCalledTimes(1);

      prepareSecond.resolve({ data: [], chunkCount: 4 });
      const response = await responsePromise;
      expect(response.status).toBe(500);
      expect(upsertPrepared).toHaveBeenCalledTimes(1);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      insert.mockRestore();
      consoleError.mockRestore();
    }
  });
});
