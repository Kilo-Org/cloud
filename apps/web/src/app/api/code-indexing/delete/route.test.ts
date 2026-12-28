import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  code_indexing_manifest,
  organization_audit_logs,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  ALLOWED_ADMIN_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { POST } from './route';

const mockAvailability = { enabled: true };

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: jest.fn(),
}));

jest.mock('@/lib/code-indexing/availability.server', () => ({
  CODE_INDEXING_GONE_MESSAGE: 'Managed code indexing is no longer available.',
  isCodeIndexingEnabled: () => mockAvailability.enabled,
  codeIndexingGoneResponse: () =>
    Response.json(
      { error: 'gone', message: 'Managed code indexing is no longer available.' },
      { status: 410 }
    ),
}));

// A fixed minimum the gate enforces; the real version comparison runs.
jest.mock('@kilocode/web-shared/lib/trpc/min-version', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/trpc/min-version'),
  getMinimumVersions: async () => ({ ios: '2.0.0', android: '2.0.0' }),
}));

type MilvusDelete = { collection_name: string; filter: string };

jest.mock('@/lib/code-indexing/milvus', () => {
  const deletes: MilvusDelete[] = [];
  return {
    getMilvusClient: () => ({
      delete: async (params: MilvusDelete) => {
        deletes.push(params);
      },
    }),
    __milvusDeletes: deletes,
  };
});

const milvusDeletes = () =>
  jest.requireMock<{ __milvusDeletes: MilvusDelete[] }>('@/lib/code-indexing/milvus')
    .__milvusDeletes;

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

const ROUTE = '/api/code-indexing/delete';

function createRequest(body?: string, headers: Record<string, string | undefined> = {}) {
  const requestHeaders = new Headers({
    'Content-Type': 'application/json',
    'sec-fetch-site': 'same-origin',
    'x-pathname': ROUTE,
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) requestHeaders.delete(name);
    else requestHeaders.set(name, value);
  }
  return new NextRequest(`http://localhost:3000${ROUTE}`, {
    method: 'POST',
    body,
    headers: requestHeaders,
  });
}

test('refuses a body over the byte bound without authenticating or deleting', async () => {
  mockAvailability.enabled = true;
  mockedGetUserFromAuth.mockClear();
  const deletesBefore = milvusDeletes().length;

  const response = await POST(
    createRequest(JSON.stringify({ projectId: 'project-1', filePaths: ['x'.repeat(1024 * 1024)] }))
  );

  expect(response.status).toBe(413);
  expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  expect(milvusDeletes()).toHaveLength(deletesBefore);
});

/** A browser session of `user`, as `getUserFromAuth` resolves it. */
function signInWithSession(user: User) {
  mockedGetUserFromAuth.mockResolvedValue({
    authFailedResponse: null,
    user,
    credential: 'session',
    webSessionId: 'test-web-session',
    webSessionPepper: user.web_session_pepper,
  } as never);
}

async function manifestFiles(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ filePath: code_indexing_manifest.file_path })
    .from(code_indexing_manifest)
    .where(eq(code_indexing_manifest.organization_id, organizationId));
  return rows.map(row => row.filePath).sort();
}

describe('POST /api/code-indexing/delete', () => {
  let owner: User;
  let member: User;
  let admin: User;
  let organization: Organization;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    owner = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-rest-owner-${suffix}@example.com`,
    });
    member = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-rest-member-${suffix}@example.com`,
    });
    admin = await insertTestUser({
      id: randomUUID(),
      google_user_email: `code-index-rest-admin-${suffix}@example.com`,
      is_admin: true,
    });
    organization = await createTestOrganization(`Code Index REST ${suffix}`, owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockAvailability.enabled = true;
    milvusDeletes().length = 0;
    await db
      .delete(code_indexing_manifest)
      .where(inArray(code_indexing_manifest.organization_id, [organization.id, member.id]));
    await db
      .delete(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    await db.insert(code_indexing_manifest).values({
      organization_id: organization.id,
      kilo_user_id: owner.id,
      project_id: 'acme/app',
      git_branch: 'main',
      file_hash: randomUUID(),
      file_path: 'src/old.ts',
      chunk_count: 3,
    });
  });

  afterAll(async () => {
    await db
      .delete(code_indexing_manifest)
      .where(inArray(code_indexing_manifest.organization_id, [organization.id, member.id]));
  });

  test('refuses a cookie-authenticated sibling-origin delete before changing anything', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          filePaths: ['src/old.ts'],
        }),
        { origin: 'https://sibling.example', 'sec-fetch-site': 'same-site' }
      )
    );

    expect(response.status).toBe(403);
    expect(milvusDeletes()).toEqual([]);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test.each([
    ['an absent provenance', { 'sec-fetch-site': undefined }],
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site fetch', { 'sec-fetch-site': 'same-site' }],
    ['a foreign origin', { origin: 'https://evil.example', 'sec-fetch-site': undefined }],
    [
      'a contradictory same-origin fetch with a foreign origin',
      { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    ],
  ])('refuses a cookie-authenticated delete with %s', async (_label, headers) => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          filePaths: ['src/old.ts'],
        }),
        headers
      )
    );

    expect(response.status).toBe(403);
    expect(milvusDeletes()).toEqual([]);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test.each([
    ['text/plain', 'text/plain'],
    ['form encoding', 'application/x-www-form-urlencoded'],
    ['an absent content type', undefined],
  ])(
    'refuses a cookie-authenticated delete with %s before changing anything',
    async (_label, contentType) => {
      signInWithSession(member);

      const response = await POST(
        createRequest(
          JSON.stringify({
            organizationId: organization.id,
            projectId: 'acme/app',
            filePaths: ['src/old.ts'],
          }),
          { 'content-type': contentType }
        )
      );

      expect(response.status).toBe(415);
      expect(milvusDeletes()).toEqual([]);
      expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    }
  );

  test('accepts a cookie-authenticated JSON content type with charset', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: 'main',
          filePaths: ['src/old.ts'],
        }),
        { 'content-type': 'Application/JSON; charset=utf-8' }
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, deletedFiles: 1 });
    expect(await manifestFiles(organization.id)).toEqual([]);
  });

  test('keeps a bearer-authenticated delete exempt from browser provenance and content-type checks', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: member,
      credential: 'human_bearer',
    } as never);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: 'main',
          filePaths: ['src/old.ts'],
        }),
        {
          origin: 'https://evil.example',
          'sec-fetch-site': 'cross-site',
          'content-type': undefined,
        }
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, deletedFiles: 1 });
    expect(await manifestFiles(organization.id)).toEqual([]);
  });

  test('returns 400 for malformed JSON body', async () => {
    const response = await POST(createRequest('not-json{'));

    expect(response.status).toBe(400);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      error: 'Invalid JSON body',
      message: 'Invalid JSON body',
    });
  });

  test('returns 400 for an absent body', async () => {
    const response = await POST(createRequest());

    expect(response.status).toBe(400);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      error: 'Invalid JSON body',
      message: 'Invalid JSON body',
    });
  });

  test('keeps the 401 for a blocked account off the mobile client and changes nothing', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      refusalReason: 'account_blocked',
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Access denied (R1)' },
        { status: 403 }
      ),
    } as never);

    const response = await POST(
      createRequest(JSON.stringify({ organizationId: organization.id, projectId: 'acme/app' }))
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: 'User not authenticated - no user to set on context',
      message: 'User not authenticated - no user to set on context',
    });
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test('returns the UTS discovery challenge on an anonymous 401 and changes nothing', async () => {
    const challenge =
      'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource"';
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401, headers: { 'www-authenticate': challenge, 'cache-control': 'no-store' } }
      ),
      utsDiscoveryChallenge: true,
    });

    const response = await POST(
      createRequest(JSON.stringify({ organizationId: organization.id, projectId: 'acme/app' }))
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(challenge);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      error: 'User not authenticated - no user to set on context',
      message: 'User not authenticated - no user to set on context',
    });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({ uts: expect.any(Object) })
    );
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('returns a selected UTS session 503 unchanged, without deleting', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 60 },
      utsBrowserRefusal: true,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Session check unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' } }
      ),
    });

    const response = await POST(
      createRequest(JSON.stringify({ organizationId: organization.id, projectId: 'acme/app' }))
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Session check unavailable',
    });
    expect(milvusDeletes()).toEqual([]);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test('returns an unchecked legacy bearer 503 unchanged, without deleting', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 60 },
      authorizationRefused: true,
      credentialsRejected: false,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Account check unavailable' },
        { status: 503, headers: { 'retry-after': '60' } }
      ),
    } as never);

    const response = await POST(
      createRequest(JSON.stringify({ organizationId: organization.id, projectId: 'acme/app' }))
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Account check unavailable',
    });
    expect(milvusDeletes()).toEqual([]);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test('returns a selected UTS session 403 unchanged, with its body and headers', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      utsBrowserRefusal: true,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Browser session refused' },
        { status: 403, headers: { 'cache-control': 'no-store' } }
      ),
    });

    const response = await POST(
      createRequest(JSON.stringify({ organizationId: organization.id, projectId: 'acme/app' }))
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Browser session refused',
    });
    expect(milvusDeletes()).toEqual([]);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test('returns 400 for a body that fails validation', async () => {
    signInWithSession(member);

    const response = await POST(createRequest(JSON.stringify({ organizationId: organization.id })));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Validation failed' });
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test('returns 403 when a member requests a delete across branches', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          filePaths: ['src/old.ts'],
        })
      )
    );

    expect(response.status).toBe(403);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('returns 403 when a member requests a delete with more filePaths than the member limit', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: 'main',
          filePaths: [
            'src/old.ts',
            ...Array.from({ length: 20 }, (_, index) => `src/file-${index}.ts`),
          ],
        })
      )
    );

    expect(response.status).toBe(403);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('returns 403 when a member requests a delete with a blank gitBranch', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: '   ',
          filePaths: ['src/old.ts'],
        })
      )
    );

    expect(response.status).toBe(403);
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('returns 400 for filePaths beyond the hard delete cap', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: 'main',
          filePaths: Array.from({ length: 1001 }, (_, index) => `src/file-${index}.ts`),
        })
      )
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Validation failed' });
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
  });

  test('lets an owner delete more than the member filePaths limit with an audit log', async () => {
    signInWithSession(owner);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/large',
          gitBranch: 'main',
          filePaths: [
            'src/large.ts',
            ...Array.from({ length: 20 }, (_, index) => `src/file-${index}.ts`),
          ],
        })
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, deletedFiles: 0 });
    await expect(
      db
        .select({
          actorId: organization_audit_logs.actor_id,
          details: organization_audit_logs.details,
        })
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.action, 'organization.code_index.delete')
          )
        )
    ).resolves.toEqual([
      {
        actorId: owner.id,
        details: {
          id: 'codeIndex.deleteRequested',
          projectId: 'acme/large',
          gitBranch: 'main',
        },
      },
    ]);
  });

  test('lets an organization member delete files through its membership', async () => {
    signInWithSession(member);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          gitBranch: 'main',
          filePaths: ['src/old.ts', 'src/missing.ts'],
        })
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, deletedFiles: 1 });
    expect(await manifestFiles(organization.id)).toEqual([]);
  });

  test('keeps the ordinary { success: false } answer for an account without the entitlement', async () => {
    signInWithSession(member);

    const response = await POST(createRequest(JSON.stringify({ projectId: 'me/local' })));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: false, deletedFiles: 0 });
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('denies a non-member staff write without an approved support grant and changes nothing', async () => {
    signInWithSession(admin);

    const response = await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(() =>
        POST(
          createRequest(
            JSON.stringify({
              organizationId: organization.id,
              projectId: 'acme/app',
              filePaths: ['src/old.ts'],
            }),
            { ...ALLOWED_ADMIN_ADDRESS, 'sec-fetch-site': 'same-origin' }
          )
        )
      )
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: false, deletedFiles: 0 });
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  test('refuses a Cloud Agent authority as the tRPC adapter did and changes nothing', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      authFailedResponse: null,
      user: member,
      credential: 'session',
      cloudAgentAuthority: { ownerId: member.id },
    } as never);

    const response = await POST(
      createRequest(
        JSON.stringify({
          organizationId: organization.id,
          projectId: 'acme/app',
          filePaths: ['src/old.ts'],
        })
      )
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Cloud Agent authority denied',
      message: 'Cloud Agent authority denied',
    });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({ requestPathname: ROUTE })
    );
    expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    expect(milvusDeletes()).toHaveLength(0);
  });

  describe('mobile client', () => {
    const mobileHeaders = (version: string) => ({
      'x-kilo-client': 'mobile',
      'x-kilo-app-platform': 'ios',
      'x-kilo-app-version': version,
    });
    const body = () =>
      JSON.stringify({
        organizationId: organization.id,
        projectId: 'acme/app',
        gitBranch: 'main',
        filePaths: ['src/old.ts'],
      });

    test('refuses an app below the minimum version with the app update answer', async () => {
      signInWithSession(member);

      const response = await POST(createRequest(body(), mobileHeaders('1.9.9')));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'App update required',
        message: 'App update required',
      });
      expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
      expect(milvusDeletes()).toHaveLength(0);
    });

    test('refuses a blocked account with the 403 blocked answer, not the 401', async () => {
      mockedGetUserFromAuth.mockResolvedValue({
        user: null,
        refusalReason: 'account_blocked',
        authFailedResponse: NextResponse.json(
          { success: false, error: 'Access denied (R1)' },
          { status: 403 }
        ),
      } as never);

      const response = await POST(createRequest(body(), mobileHeaders('2.0.0')));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'Account access is blocked',
        message: 'Account access is blocked',
      });
      expect(await manifestFiles(organization.id)).toEqual(['src/old.ts']);
    });

    test('lets a current app delete files', async () => {
      signInWithSession(member);

      const response = await POST(createRequest(body(), mobileHeaders('2.0.0')));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true, deletedFiles: 1 });
      expect(await manifestFiles(organization.id)).toEqual([]);
    });
  });
});
