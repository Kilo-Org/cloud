import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { POST } from './route';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import { KILO_TOKEN_MAX_LIFETIME_SECONDS } from '@kilocode/worker-utils/kilo-token';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  cliSessions,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  getUserFromAuth,
  requireStaffAuthorityForRequest,
} from '@kilocode/web-shared/lib/user/server';
import type * as AuthModule from '@kilocode/web-shared/lib/user/server';
import type * as CliSessionsModule from '@/lib/r2/cli-sessions';
import { generateSignedUploadUrl } from '@/lib/r2/cli-sessions';
import { and, eq } from 'drizzle-orm';

const mockHeaders = jest.fn<Promise<Headers>, []>();
jest.mock('next/headers', () => ({ headers: () => mockHeaders(), cookies: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  const query = {
    ...actual.readDb.query,
    kilocode_users: {
      findFirst: async () => {
        throw new Error('Replica account read unavailable');
      },
    },
  };
  return {
    ...actual,
    readDb: new Proxy(actual.readDb, {
      get(target, property) {
        return property === 'query' ? query : Reflect.get(target, property, target);
      },
    }),
  };
});

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/r2/cli-sessions', () => ({
  ...jest.requireActual<typeof CliSessionsModule>('@/lib/r2/cli-sessions'),
  generateSignedUploadUrl: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedRequireStaffAuthority = jest.mocked(requireStaffAuthorityForRequest);
const mockedGenerateSignedUploadUrl = jest.mocked(generateSignedUploadUrl);

function makeRequest(
  body: { session_id?: string; blob_type?: string; content_length?: number },
  headers: Record<string, string> = {}
) {
  const url = new URL('http://localhost:3000/api/upload-cli-session-blob-v2');
  return new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
  });
}

async function insertSession(userId: string, organizationId: string | null = null) {
  const [session] = await db
    .insert(cliSessions)
    .values({
      kilo_user_id: userId,
      title: 'Test Session',
      created_on_platform: 'test',
      organization_id: organizationId,
    })
    .returning({ session_id: cliSessions.session_id });
  return session;
}

function fakeUtsBearer(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'EdDSA', typ: 'at+jwt' })}.${encode(payload)}.signature`;
}

function interceptUpdateBeforeExecution(runBeforeUpdate: () => Promise<void>) {
  // oxlint-disable-next-line drizzle/enforce-update-with-where -- test spy on db.update
  const originalUpdate = db.update.bind(db);
  const updateSpy = jest.spyOn(db, 'update').mockImplementation(((table: unknown) => {
    const query = (originalUpdate as unknown as (table: unknown) => unknown)(table) as {
      set: (...args: unknown[]) => unknown;
    };
    return new Proxy(query, {
      get(target, property) {
        if (property === 'set') {
          return (...args: unknown[]) => {
            const setQuery = target.set(...args) as { where: (...wargs: unknown[]) => unknown };
            return new Proxy(setQuery, {
              get(setTarget, setProperty) {
                if (setProperty === 'where') {
                  return (...wargs: unknown[]) => {
                    const whereQuery = setTarget.where(...wargs) as {
                      [key: string]: unknown;
                    };
                    return new Proxy(whereQuery, {
                      get(whereTarget, whereProperty) {
                        if (whereProperty === 'returning') {
                          return async (...rargs: unknown[]) => {
                            await runBeforeUpdate();
                            const returning = whereTarget.returning as (
                              ...args: unknown[]
                            ) => unknown;
                            return returning.apply(whereTarget, rargs);
                          };
                        }
                        const value = Reflect.get(whereTarget, whereProperty, whereTarget);
                        return typeof value === 'function' ? value.bind(whereTarget) : value;
                      },
                    });
                  };
                }
                const value = Reflect.get(setTarget, setProperty, setTarget);
                return typeof value === 'function' ? value.bind(setTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as unknown as typeof db.update);
  return { originalUpdate, updateSpy };
}

describe('POST /api/upload-cli-session-blob-v2', () => {
  beforeEach(() => {
    mockedGetUserFromAuth.mockReset();
    mockedRequireStaffAuthority.mockReset();
    mockedGenerateSignedUploadUrl.mockReset();
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  test('returns 401 when user is not authenticated', async () => {
    const authFailedResponse = NextResponse.json(failureResult('Unauthorized'), { status: 401 });

    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response).toBe(authFailedResponse);
  });

  test('refuses a cross-site cookie submission before authenticating it', async () => {
    const response = await POST(
      makeRequest({ blob_type: 'task_metadata' }, { 'sec-fetch-site': 'cross-site' })
    );

    expect(response.status).toBe(403);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  test('lets a bearer client through without browser headers and bounds its body', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    const bearer = (body: string) =>
      POST(
        new NextRequest('http://localhost:3000/api/upload-cli-session-blob-v2', {
          method: 'POST',
          body,
          headers: { authorization: 'Bearer synthetic-token' },
        })
      );

    expect((await bearer('{}')).status).toBe(400);
    expect((await bearer(JSON.stringify({ pad: 'x'.repeat(16 * 1024) }))).status).toBe(413);
  });

  test('returns 400 when body is not valid JSON', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const url = new URL('http://localhost:3000/api/upload-cli-session-blob-v2');
    const request = new NextRequest(url, {
      method: 'POST',
      body: 'not valid json',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid JSON body');
  });

  test('returns 400 when session_id is missing', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(makeRequest({ blob_type: 'task_metadata', content_length: 1024 }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 400 when blob_type is missing', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 400 when content_length is missing', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'task_metadata',
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 400 when content_length is not a positive integer', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'task_metadata',
        content_length: -1,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 400 when content_length is zero', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'task_metadata',
        content_length: 0,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 400 when content_length exceeds 5MB', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'task_metadata',
        content_length: 5 * 1024 * 1024 + 1,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 200 when content_length is exactly 5MB', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'Test Session',
        created_on_platform: 'test',
      })
      .returning({ session_id: cliSessions.session_id });

    const mockSignedUrl = 'https://r2.example.com/signed-upload-url';
    const mockKey = `sessions/${session.session_id}/task_metadata.json`;
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: mockSignedUrl,
      key: mockKey,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 5 * 1024 * 1024,
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.signed_url).toBe(mockSignedUrl);
  });

  test('returns 400 when blob_type is invalid', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'invalid_type',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 400 when session_id is not a valid UUID', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: 'not-a-uuid',
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid request body');
  });

  test('returns 404 when session does not exist', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const response = await POST(
      makeRequest({
        session_id: '00000000-0000-0000-0000-000000000000',
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body.error).toBe('Session not found');
  });

  test('returns 404 when session belongs to a different user', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();

    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: otherUser.id,
        title: 'Test Session',
        created_on_platform: 'test',
      })
      .returning({ session_id: cliSessions.session_id });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body.error).toBe('Session not found');
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();

    const [unchangedSession] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchangedSession.task_metadata_blob_url).toBeNull();
  });

  test('runs one conditional update for an owned session without opening a transaction', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const missingResponse = await POST(
        makeRequest({
          session_id: '00000000-0000-0000-0000-000000000000',
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(missingResponse.status).toBe(404);
      expect(await missingResponse.json()).toEqual({ error: 'Session not found' });
      expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
      expect(selectSpy).toHaveBeenCalledTimes(1);
      expect(transactionSpy).not.toHaveBeenCalled();

      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: user.id,
          title: 'Test Session',
          created_on_platform: 'test',
        })
        .returning({ session_id: cliSessions.session_id });

      const mockSignedUrl = 'https://r2.example.com/signed-upload-url';
      mockedGenerateSignedUploadUrl.mockResolvedValue({
        signedUrl: mockSignedUrl,
        key: `sessions/${session.session_id}/task_metadata.json`,
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        signed_url: mockSignedUrl,
        session_id: session.session_id,
        updated_at: expect.any(String),
      });
      expect(selectSpy).toHaveBeenCalledTimes(2);
      expect(transactionSpy).not.toHaveBeenCalled();
      expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  test('rolls back the blob_url update when signing fails', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'Test Session',
        created_on_platform: 'test',
      })
      .returning({ session_id: cliSessions.session_id });

    mockedGenerateSignedUploadUrl.mockRejectedValue(new Error('R2 signing failed'));

    await expect(
      POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      )
    ).rejects.toThrow('R2 signing failed');

    const [unchangedSession] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchangedSession.task_metadata_blob_url).toBeNull();
  });

  test('signs and persists an owned upload with a legacy bearer and no replica account read', async () => {
    const user = await insertTestUser({ api_token_pepper: 'current' });
    const token = signTestApiToken(user, undefined, {
      expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS,
    });
    mockHeaders.mockResolvedValueOnce(new Headers({ authorization: `Bearer ${token}` }));
    const auth = jest.requireActual<typeof AuthModule>('@kilocode/web-shared/lib/user/server');
    mockedGetUserFromAuth.mockImplementationOnce(auth.getUserFromAuth);

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'Test Session',
        created_on_platform: 'test',
      })
      .returning({ session_id: cliSessions.session_id });

    const mockSignedUrl = 'https://r2.example.com/signed-upload-url';
    const mockKey = `sessions/${session.session_id}/task_metadata.json`;
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: mockSignedUrl,
      key: mockKey,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 2048,
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body.signed_url).toBe(mockSignedUrl);
    expect(body.session_id).toBe(session.session_id);
    expect(body.updated_at).toBeDefined();

    const [updatedSession] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(updatedSession.task_metadata_blob_url).toBe(mockKey);

    expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledWith(
      session.session_id,
      user.id,
      'sessions',
      'task_metadata',
      2048
    );
  });

  test('passes content_length to generateSignedUploadUrl', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'Test Session',
        created_on_platform: 'test',
      })
      .returning({ session_id: cliSessions.session_id });

    const mockSignedUrl = 'https://r2.example.com/signed-upload-url';
    const mockKey = `sessions/${session.session_id}/api_conversation_history.json`;
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: mockSignedUrl,
      key: mockKey,
    });

    await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'api_conversation_history',
        content_length: 5000,
      })
    );

    expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledWith(
      session.session_id,
      user.id,
      'sessions',
      'api_conversation_history',
      5000
    );
  });

  test('works with all valid blob types', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
    });

    const [session] = await db
      .insert(cliSessions)
      .values({
        kilo_user_id: user.id,
        title: 'Test Session',
        created_on_platform: 'test',
      })
      .returning({ session_id: cliSessions.session_id });

    const mockSignedUrl = 'https://r2.example.com/signed-upload-url';

    const validBlobTypes = [
      'api_conversation_history',
      'task_metadata',
      'ui_messages',
      'git_state',
    ];

    for (const blobType of validBlobTypes) {
      const mockKey = `sessions/${session.session_id}/${blobType}.json`;
      mockedGenerateSignedUploadUrl.mockResolvedValue({
        signedUrl: mockSignedUrl,
        key: mockKey,
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: blobType,
          content_length: 1024,
        })
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.signed_url).toBe(mockSignedUrl);
      expect(body.session_id).toBe(session.session_id);
      expect(body.updated_at).toBeDefined();
    }
  });

  test('signs and persists an upload for an active organization member', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Active org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    const mockSignedUrl = 'https://r2.example.com/signed-upload-url';
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: mockSignedUrl,
      key: `sessions/${session.session_id}/task_metadata.json`,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(200);
    expect((await response.json()).signed_url).toBe(mockSignedUrl);
    expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
    const [updated] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(updated.task_metadata_blob_url).toBe(
      `sessions/${session.session_id}/task_metadata.json`
    );
  });

  test('signs and persists an upload for a member inheriting parent-organization access', async () => {
    const user = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createTestOrganization('Parent org', user.id, 0);
    const child = await createTestOrganization('Child org', childOwner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const session = await insertSession(user.id, child.id);
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(200);
    expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
  });

  test('rejects an offboarded member without updating the session or signing', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Offboarded org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, user.id)
        )
      );
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(401);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('rejects a session in a soft-deleted organization with 404 without signing', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Deleted org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(404);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('enforces the organization live SSO policy and rejects a non-SSO credential with 403', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('SSO org', user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${crypto.randomUUID()}.example.test`,
    });
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      webSessionId: crypto.randomUUID(),
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(403);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('fails closed with 503 when the organization SSO policy read fails', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('SSO outage org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      webSessionId: crypto.randomUUID(),
    });
    const originalSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      const fields = args[0];
      if (fields && typeof fields === 'object' && 'authorityRows' in fields) {
        throw new Error('SSO policy lookup failed');
      }
      return (originalSelect as (...input: unknown[]) => unknown)(...args);
    }) as unknown as typeof db.select);

    try {
      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(503);
      expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }

    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('returns 403 when a user API token uploads to an organization requiring SSO', async () => {
    const user = await insertTestUser({ api_token_pepper: 'current' });
    const organization = await createTestOrganization('SSO required org', user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${crypto.randomUUID()}.example.test`,
    });
    const session = await insertSession(user.id, organization.id);
    const auth = jest.requireActual<typeof AuthModule>('@kilocode/web-shared/lib/user/server');

    for (const extraPayload of [undefined, { organizationId: organization.id }]) {
      const token = signTestApiToken(user, extraPayload, {
        expiresIn: KILO_TOKEN_MAX_LIFETIME_SECONDS,
      });
      mockHeaders.mockResolvedValueOnce(new Headers({ authorization: `Bearer ${token}` }));
      mockedGetUserFromAuth.mockImplementationOnce(auth.getUserFromAuth);

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(403);
    }

    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('returns 503 when an API token upload encounters an organization SSO policy lookup error', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('SSO lookup error org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
    });
    const originalSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      const fields = args[0];
      if (fields && typeof fields === 'object' && 'authorityRows' in fields) {
        throw new Error('SSO policy lookup failed');
      }
      return (originalSelect as (...input: unknown[]) => unknown)(...args);
    }) as unknown as typeof db.select);

    try {
      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(503);
      expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }

    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('returns 200 when a user API token uploads to an organization without SSO requirements', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Non-SSO org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer',
    });
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(200);
    expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
  });

  test('keeps bot and verified non-interactive credentials exempt on an SSO-required organization session', async () => {
    const organizationOwner = await insertTestUser();
    const organization = await createTestOrganization('Workload org', organizationOwner.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${crypto.randomUUID()}.example.test`,
    });

    const admissionCases: {
      label: string;
      user?: { is_bot: boolean };
      credential: string;
      tokenSource?: string;
      cloudAgentAuthority?: unknown;
      cloudAgentRuntimeProxied?: boolean;
    }[] = [
      { label: 'bot', user: { is_bot: true }, credential: 'human_bearer' },
      {
        label: 'verified cloud agent authority',
        credential: 'delegated_workload',
        tokenSource: 'cloud-agent',
        cloudAgentAuthority: { ownerId: 'owner-1' },
      },
      {
        label: 'runtime-proxied cloud agent',
        credential: 'delegated_workload',
        tokenSource: 'cloud-agent',
        cloudAgentRuntimeProxied: true,
      },
    ];

    for (const admissionCase of admissionCases) {
      const member = await insertTestUser(admissionCase.user ?? {});
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const session = await insertSession(member.id, organization.id);
      mockedGetUserFromAuth.mockResolvedValueOnce({
        user: member,
        authFailedResponse: null,
        credential: admissionCase.credential,
        ...(admissionCase.tokenSource !== undefined && { tokenSource: admissionCase.tokenSource }),
        ...(admissionCase.cloudAgentAuthority !== undefined && {
          cloudAgentAuthority: admissionCase.cloudAgentAuthority,
        }),
        ...(admissionCase.cloudAgentRuntimeProxied !== undefined && {
          cloudAgentRuntimeProxied: admissionCase.cloudAgentRuntimeProxied,
        }),
      } as never);
      mockedGenerateSignedUploadUrl.mockResolvedValueOnce({
        signedUrl: 'https://r2.example.com/signed-upload-url',
        key: `sessions/${session.session_id}/task_metadata.json`,
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect({ label: admissionCase.label, status: response.status }).toEqual({
        label: admissionCase.label,
        status: 200,
      });
    }
  });

  test.each(['cloud-agent', 'kilo-chat'])(
    'refuses an unverified delegated_workload credential from %s on an SSO-required organization session',
    async tokenSource => {
      const organizationOwner = await insertTestUser();
      const organization = await createTestOrganization(
        'Unverified workload org',
        organizationOwner.id,
        0
      );
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: `sso-${crypto.randomUUID()}.example.test`,
      });

      const member = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: member.id,
        role: 'member',
      });
      const session = await insertSession(member.id, organization.id);
      mockedGetUserFromAuth.mockResolvedValueOnce({
        user: member,
        authFailedResponse: null,
        credential: 'delegated_workload',
        tokenSource,
      } as never);

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(403);
    }
  );

  test('rejects an organization-bound credential targeting a personal session with 403', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Bound org', user.id, 0);
    const session = await insertSession(user.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(403);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
  });

  test('allows an organization-bound credential to upload to a session in its organization', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Bound target org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
    });
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(200);
    expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
  });

  test('rejects an organization-bound credential targeting another organization session with 403', async () => {
    const user = await insertTestUser();
    const boundOrganization = await createTestOrganization('Bound org', user.id, 0);
    const otherOrganization = await createTestOrganization('Other org', user.id, 0);
    const session = await insertSession(user.id, otherOrganization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: boundOrganization.id,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(403);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
  });

  test('rejects a personal-only UTS credential targeting an organization session with 403', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Personal-only org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      userBearerFamily: 'uts',
      utsPersonalScopeOnly: true,
    });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response.status).toBe(403);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
  });

  test('forwards a UTS bearer signed organization into getUserFromAuth uts options', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('UTS org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    const token = fakeUtsBearer({ sub: user.id, org: organization.id });
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      userBearerFamily: 'uts',
      organizationId: organization.id,
      signedOrganizationId: organization.id,
    });
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });

    const response = await POST(
      makeRequest(
        {
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        },
        { authorization: `Bearer ${token}` }
      )
    );

    expect(response.status).toBe(200);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      requestPathname: '/api/upload-cli-session-blob-v2',
      uts: {
        scope: KILO_API_UTS_SCOPES.sessionsWrite,
        organizationId: organization.id,
      },
    });
  });

  test('signs the upload URL before the update and outside any transaction', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    const session = await insertSession(user.id);
    const events: string[] = [];
    const transactionSpy = jest.spyOn(db, 'transaction');
    mockedGenerateSignedUploadUrl.mockImplementation(async () => {
      events.push('sign');
      expect(transactionSpy).not.toHaveBeenCalled();
      return {
        signedUrl: 'https://r2.example.com/signed-upload-url',
        key: `sessions/${session.session_id}/task_metadata.json`,
      };
    });
    // oxlint-disable-next-line drizzle/enforce-update-with-where -- test spy on db.update
    const originalUpdate = db.update.bind(db);
    const updateSpy = jest.spyOn(db, 'update').mockImplementation(((table: unknown) => {
      events.push('update');
      return (originalUpdate as unknown as (table: unknown) => unknown)(table);
    }) as unknown as typeof db.update);

    try {
      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(200);
      expect(events).toEqual(['sign', 'update']);
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  test('returns 404 without returning a signed URL when the member is offboarded before the update', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Offboard race org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });
    const { updateSpy } = interceptUpdateBeforeExecution(async () => {
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, user.id)
          )
        );
    });

    try {
      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Session not found' });
      expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
    } finally {
      updateSpy.mockRestore();
    }

    const [unchanged] = await db
      .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
  });

  test('returns 404 without returning a signed URL when the session moves to another organization before the update', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Original org', user.id, 0);
    const otherOrganization = await createTestOrganization('Moved org', user.id, 0);
    const session = await insertSession(user.id, organization.id);
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });
    const { originalUpdate, updateSpy } = interceptUpdateBeforeExecution(async () => {
      await originalUpdate(cliSessions)
        .set({ organization_id: otherOrganization.id })
        .where(eq(cliSessions.session_id, session.session_id));
    });

    try {
      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Session not found' });
      expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
    } finally {
      updateSpy.mockRestore();
    }

    const [unchanged] = await db
      .select({
        task_metadata_blob_url: cliSessions.task_metadata_blob_url,
        organization_id: cliSessions.organization_id,
      })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(unchanged.task_metadata_blob_url).toBeNull();
    expect(unchanged.organization_id).toBe(otherOrganization.id);
  });

  test('returns 404 without returning a signed URL when the session is deleted before the update', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    const session = await insertSession(user.id);
    mockedGenerateSignedUploadUrl.mockResolvedValue({
      signedUrl: 'https://r2.example.com/signed-upload-url',
      key: `sessions/${session.session_id}/task_metadata.json`,
    });
    const { updateSpy } = interceptUpdateBeforeExecution(async () => {
      await db.delete(cliSessions).where(eq(cliSessions.session_id, session.session_id));
    });

    try {
      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Session not found' });
      expect(mockedGenerateSignedUploadUrl).toHaveBeenCalledTimes(1);
    } finally {
      updateSpy.mockRestore();
    }

    const rows = await db
      .select({ session_id: cliSessions.session_id })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, session.session_id));
    expect(rows).toHaveLength(0);
  });

  test('preserves a StaffRequestRefusal response for staff without membership', async () => {
    const staff = await insertTestUser({ is_admin: true });
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Staff org', owner.id, 0);
    const session = await insertSession(staff.id, organization.id);
    const refusal = NextResponse.json(failureResult('Staff admission refused'), { status: 403 });
    mockedRequireStaffAuthority.mockResolvedValue({
      user: staff,
      authFailedResponse: refusal,
    } as never);
    mockedGetUserFromAuth.mockResolvedValue({ user: staff, authFailedResponse: null });

    const response = await POST(
      makeRequest({
        session_id: session.session_id,
        blob_type: 'task_metadata',
        content_length: 1024,
      })
    );

    expect(response).toBe(refusal);
    expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
  });
});
