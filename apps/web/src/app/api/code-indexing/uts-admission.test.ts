import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { KILO_API_INDEXING_SCOPES } from '@kilocode/uts-contracts';
import { KILO_API_BEARER_ACCEPT_ENV } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type { User } from '@kilocode/db/schema';
import { GET as enabledGet } from './enabled/route';
import { GET as manifestGet } from './manifest/route';
import { POST as searchPost } from './search/route';
import { POST as deletePost } from './delete/route';
import { PUT as upsertPut } from './upsert-by-file/route';

let currentHeaders = new Headers();

jest.mock('next/headers', () => ({
  headers: () => Promise.resolve(currentHeaders),
  cookies: jest.fn(),
}));

jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: async () => null,
}));

// The verifier is real (Ed25519, key set, signed revocation feed); only its transport is local.
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

jest.mock('@/lib/code-indexing/availability.server', () => ({
  CODE_INDEXING_GONE_MESSAGE: 'Managed code indexing is no longer available.',
  isCodeIndexingEnabled: () => true,
  codeIndexingGoneResponse: () => Response.json({ error: 'gone' }, { status: 410 }),
}));

jest.mock('@/lib/code-indexing/storage', () => {
  const calls = {
    manifests: [] as unknown[],
    searches: [] as unknown[],
    deletes: [] as unknown[],
    batches: [] as unknown[],
  };
  const uploaded = new Map<string, string>();
  return {
    __uploaded: uploaded,
    __calls: calls,
    getIndexStorage: () => ({
      getManifest: async (params: {
        organizationId?: string;
        projectId?: string;
        gitBranch?: string;
      }) => {
        calls.manifests.push(params);
        return {
          organizationId: params.organizationId,
          projectId: params.projectId,
          gitBranch: params.gitBranch,
          files: Object.fromEntries(
            [...uploaded].map(([filePath, fileHash]) => [fileHash, filePath])
          ),
          totalFiles: uploaded.size,
          lastUpdated: new Date().toISOString(),
          totalLines: uploaded.size,
          totalAILines: 0,
          percentageOfAILines: 0,
        };
      },
      search: async (params: unknown) => {
        calls.searches.push(params);
        return [];
      },
      delete: async (params: unknown) => {
        calls.deletes.push(params);
        const deleted = uploaded.size;
        uploaded.clear();
        return deleted;
      },
      deleteByFilePath: async () => {},
      processBatch: async (batch: { filePath: string; fileHash: string }[]) => {
        calls.batches.push(batch);
        for (const chunk of batch) uploaded.set(chunk.filePath, chunk.fileHash);
      },
    }),
  };
});

jest.mock('@/lib/code-indexing/posthog-tracking', () => ({
  trackCodeIndexingUpsert: jest.fn(),
  trackCodeIndexingDelete: jest.fn(),
  trackCodeIndexingManifest: jest.fn(),
  trackCodeIndexingSearch: jest.fn(),
}));

jest.mock('@/lib/ai-attribution-service', () => ({
  createFlexibleAIAttributionTracker: () => ({
    processChunk: () => {},
    getStats: () => ({ totalLines: 1, totalAiLines: 0 }),
  }),
}));

const mockVerifierState = jest.fn();
const mockStorageCalls = jest.requireMock<{
  __calls: {
    manifests: unknown[];
    searches: unknown[];
    deletes: unknown[];
    batches: unknown[];
  };
}>('@/lib/code-indexing/storage').__calls;
const mockUploaded = jest.requireMock<{ __uploaded: Map<string, string> }>(
  '@/lib/code-indexing/storage'
).__uploaded;

let fixture: UtsFixture;
let feed: UtsFixtureFeed;
let user: User;
let organization: { id: string };
const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];

beforeAll(async () => {
  fixture = await createUtsFixture(Object.values(KILO_API_INDEXING_SCOPES));
});

beforeEach(async () => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts';
  feed = { list: emptyRevocationList(), available: true };
  currentHeaders = new Headers();
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(fixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
  user = await insertTestUser({ api_token_pepper: randomUUID() });
  organization = await createTestOrganization(
    `indexing-${randomUUID()}`,
    user.id,
    0,
    { code_indexing_enabled: true },
    false
  );
  for (const list of Object.values(mockStorageCalls)) list.length = 0;
  mockUploaded.clear();
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
});

async function token(scope: string, org?: string): Promise<string> {
  return await fixture.token({
    sub: user.id,
    scope,
    sid: randomUUID(),
    ...(org === undefined ? {} : { org }),
  });
}

function enabledRequest(query: string, tokenValue: string): NextRequest {
  const request = new NextRequest(`http://localhost:3000/api/code-indexing/enabled${query}`, {
    headers: { authorization: `Bearer ${tokenValue}` },
  });
  currentHeaders = request.headers;
  return request;
}

function jsonRequest(
  url: string,
  body: unknown,
  tokenValue: string,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tokenValue}`,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function upsertRequest(tokenValue: string, bodyOrganizationId?: string): NextRequest {
  const form = new FormData();
  form.set('file', new File(['export const a = 1;\n'], 'a.ts'));
  form.set('organizationId', bodyOrganizationId ?? organization.id);
  form.set('projectId', 'project-1');
  form.set('filePath', 'src/a.ts');
  form.set('fileHash', 'hash-1');
  const url = new URL('http://localhost:3000/api/code-indexing/upsert-by-file');
  url.searchParams.set('organizationId', organization.id);
  const request = new NextRequest(url, {
    method: 'PUT',
    body: form,
    headers: { authorization: `Bearer ${tokenValue}` },
  });
  currentHeaders = request.headers;
  return request;
}

describe('code-indexing UTS admission', () => {
  test('enabled admits the exact operation scope for the signed organization', async () => {
    const response = await enabledGet(
      enabledRequest(
        `?organizationId=${organization.id}`,
        await token('kilo-api:indexing.enabled', organization.id)
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ enabled: true });
  });

  test('enabled refuses another operation scope and names the one it requires', async () => {
    const response = await enabledGet(
      enabledRequest(
        `?organizationId=${organization.id}`,
        await token('kilo-api:indexing.manifest', organization.id)
      )
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain('insufficient_scope');
    await expect(response.json()).resolves.toMatchObject({
      error: 'insufficient_scope',
      scope: 'kilo-api:indexing.enabled',
    });
  });

  test('enabled refuses a token bound to a different organization', async () => {
    const response = await enabledGet(
      enabledRequest(
        `?organizationId=${organization.id}`,
        await token('kilo-api:indexing.enabled', randomUUID())
      )
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'org_mismatch' });
  });

  test('enabled refuses an organization token on the personal index', async () => {
    const response = await enabledGet(
      enabledRequest('', await token('kilo-api:indexing.enabled', organization.id))
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'org_mismatch' });
  });

  test('manifest admits the exact operation scope and binds the organization', async () => {
    const response = await manifestGet(
      new NextRequest(
        `http://localhost:3000/api/code-indexing/manifest?organizationId=${organization.id}&projectId=project-1&gitBranch=main`,
        {
          headers: {
            authorization: `Bearer ${await token('kilo-api:indexing.manifest', organization.id)}`,
          },
        }
      )
    );

    expect(response.status).toBe(200);
    expect(mockStorageCalls.manifests).toEqual([
      { organizationId: organization.id, projectId: 'project-1', gitBranch: 'main' },
    ]);
  });

  test('manifest refuses a token without its operation scope', async () => {
    const response = await manifestGet(
      new NextRequest(
        `http://localhost:3000/api/code-indexing/manifest?organizationId=${organization.id}&projectId=project-1&gitBranch=main`,
        {
          headers: {
            authorization: `Bearer ${await token('kilo-api:indexing.search', organization.id)}`,
          },
        }
      )
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'insufficient_scope' });
  });

  test('search admits the exact operation scope and binds the organization', async () => {
    const response = await searchPost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/search',
        { organizationId: organization.id, projectId: 'project-1', query: 'fixture' },
        await token('kilo-api:indexing.search', organization.id)
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
    expect(mockStorageCalls.searches[0]).toMatchObject({ organizationId: organization.id });
  });

  test('delete admits the exact operation scope and binds the organization', async () => {
    const response = await deletePost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/delete',
        {
          organizationId: organization.id,
          projectId: 'project-1',
          gitBranch: 'main',
          filePaths: ['src/a.ts'],
        },
        await token('kilo-api:indexing.delete', organization.id),
        { 'x-pathname': '/api/code-indexing/delete' }
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, deletedFiles: 0 });
    expect(mockStorageCalls.deletes).toEqual([
      {
        organizationId: organization.id,
        projectId: 'project-1',
        gitBranch: 'main',
        filePaths: ['src/a.ts'],
      },
    ]);
  });

  test('delete refuses a changed organization before any index write', async () => {
    const response = await deletePost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/delete',
        {
          organizationId: randomUUID(),
          projectId: 'project-1',
          gitBranch: 'main',
          filePaths: ['src/a.ts'],
        },
        await token('kilo-api:indexing.delete', organization.id),
        { 'x-pathname': '/api/code-indexing/delete' }
      )
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'org_mismatch' });
    expect(mockStorageCalls.deletes).toEqual([]);
  });

  test('delete indexes the canonical organization namespace when the request spells it in another case', async () => {
    const response = await deletePost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/delete',
        {
          organizationId: organization.id.toUpperCase(),
          projectId: 'project-1',
          gitBranch: 'main',
          filePaths: ['src/a.ts'],
        },
        await token('kilo-api:indexing.delete', organization.id),
        { 'x-pathname': '/api/code-indexing/delete' }
      )
    );

    expect(response.status).toBe(200);
    expect(mockStorageCalls.deletes).toEqual([
      {
        organizationId: organization.id,
        projectId: 'project-1',
        gitBranch: 'main',
        filePaths: ['src/a.ts'],
      },
    ]);
  });

  test('search indexes the canonical organization namespace when the request spells it in another case', async () => {
    const response = await searchPost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/search',
        { organizationId: organization.id.toUpperCase(), projectId: 'project-1', query: 'fixture' },
        await token('kilo-api:indexing.search', organization.id)
      )
    );

    expect(response.status).toBe(200);
    expect(mockStorageCalls.searches[0]).toMatchObject({ organizationId: organization.id });
  });

  test('delete refuses an organization token naming another organization in any case', async () => {
    const other = await createTestOrganization(`indexing-other-${randomUUID()}`, user.id, 0, {
      code_indexing_enabled: true,
    });
    const response = await deletePost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/delete',
        {
          organizationId: other.id.toUpperCase(),
          projectId: 'project-1',
          gitBranch: 'main',
          filePaths: ['src/a.ts'],
        },
        await token('kilo-api:indexing.delete', organization.id),
        { 'x-pathname': '/api/code-indexing/delete' }
      )
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'org_mismatch' });
    expect(mockStorageCalls.deletes).toEqual([]);
  });

  test('delete answers an organization refusal without naming an invalid file list', async () => {
    const response = await deletePost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/delete',
        {
          organizationId: organization.id,
          projectId: 'project-1',
          gitBranch: 'main',
          filePaths: 42,
        },
        await token('kilo-api:indexing.delete'),
        { 'x-pathname': '/api/code-indexing/delete' }
      )
    );

    expect(response.status).toBe(403);
    const body = await response.text();
    expect(body).toContain('org_mismatch');
    expect(body).not.toContain('filePaths');
    expect(mockStorageCalls.deletes).toEqual([]);
  });

  test('upsert admits the exact operation scope and indexes into the signed organization', async () => {
    const response = await upsertPut(
      upsertRequest(await token('kilo-api:indexing.upsert', organization.id))
    );

    expect(response.status).toBe(200);
    expect(mockStorageCalls.batches.length).toBeGreaterThan(0);
    const firstBatch = mockStorageCalls.batches[0] as { organizationId: string }[];
    expect(firstBatch[0]?.organizationId).toBe(organization.id);
  });

  test('the managed sequence runs enabled, upsert, manifest, search and delete with five exact scopes', async () => {
    const enabled = await enabledGet(
      enabledRequest(
        `?organizationId=${organization.id}`,
        await token('kilo-api:indexing.enabled', organization.id)
      )
    );
    expect(enabled.status).toBe(200);

    const upserted = await upsertPut(
      upsertRequest(await token('kilo-api:indexing.upsert', organization.id))
    );
    expect(upserted.status).toBe(200);

    const manifest = await manifestGet(
      new NextRequest(
        `http://localhost:3000/api/code-indexing/manifest?organizationId=${organization.id}&projectId=project-1&gitBranch=main`,
        {
          headers: {
            authorization: `Bearer ${await token('kilo-api:indexing.manifest', organization.id)}`,
          },
        }
      )
    );
    expect(manifest.status).toBe(200);
    await expect(manifest.json()).resolves.toMatchObject({
      totalFiles: 1,
      files: { 'hash-1': 'src/a.ts' },
    });

    const searched = await searchPost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/search',
        { organizationId: organization.id, projectId: 'project-1', query: 'fixture' },
        await token('kilo-api:indexing.search', organization.id)
      )
    );
    expect(searched.status).toBe(200);

    const deleted = await deletePost(
      jsonRequest(
        'http://localhost:3000/api/code-indexing/delete',
        {
          organizationId: organization.id,
          projectId: 'project-1',
          gitBranch: 'main',
          filePaths: ['src/a.ts'],
        },
        await token('kilo-api:indexing.delete', organization.id),
        { 'x-pathname': '/api/code-indexing/delete' }
      )
    );
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toMatchObject({ success: true, deletedFiles: 1 });
  });

  test('upsert refuses a multipart organization that changes the signed one before any write', async () => {
    const response = await upsertPut(
      upsertRequest(await token('kilo-api:indexing.upsert', organization.id), randomUUID())
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: 'org_mismatch' });
    expect(mockStorageCalls.batches).toEqual([]);
    expect(mockStorageCalls.deletes).toEqual([]);
  });
});

describe('code-indexing UTS admission is off by default', () => {
  test('legacy-only mode never verifies the indexing scopes', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-only';

    const response = await enabledGet(
      enabledRequest(
        `?organizationId=${organization.id}`,
        await token('kilo-api:indexing.enabled', organization.id)
      )
    );

    expect(response.status).toBe(401);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});
