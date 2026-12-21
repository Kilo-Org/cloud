import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { POST } from './route';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  cliSessions,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type * as CliSessionsModule from '@/lib/r2/cli-sessions';
import { generateSignedUploadUrl } from '@/lib/r2/cli-sessions';
import { eq } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/r2/cli-sessions', () => ({
  ...jest.requireActual<typeof CliSessionsModule>('@/lib/r2/cli-sessions'),
  generateSignedUploadUrl: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGenerateSignedUploadUrl = jest.mocked(generateSignedUploadUrl);

function makeRequest(body: { session_id?: string; blob_type?: string; content_length?: number }) {
  const url = new URL('http://localhost:3000/api/upload-cli-session-blob-v2');
  return new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('POST /api/upload-cli-session-blob-v2', () => {
  beforeEach(() => {
    mockedGetUserFromAuth.mockReset();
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
      headers: { 'Content-Type': 'application/json' },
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

  test('authorizes the session tenant before a conditional update and never signs on 404', async () => {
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
      expect(transactionSpy).toHaveBeenCalledTimes(1);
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

  test('returns 200 with signed_url when successful', async () => {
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
        content_length: 2048,
      })
    );

    expect(response.status).toBe(200);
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

  describe('organization tenant authorization', () => {
    async function insertSession(userId: string, organizationId: string | null) {
      const [session] = await db
        .insert(cliSessions)
        .values({
          kilo_user_id: userId,
          organization_id: organizationId,
          title: 'Test Session',
          created_on_platform: 'test',
        })
        .returning({ session_id: cliSessions.session_id });
      return session;
    }

    async function expectDenied(
      sessionId: string,
      response: NextResponse,
      status: number,
      error: string
    ) {
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
      expect(mockedGenerateSignedUploadUrl).not.toHaveBeenCalled();
      const [session] = await db
        .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
        .from(cliSessions)
        .where(eq(cliSessions.session_id, sessionId));
      expect(session.task_metadata_blob_url).toBeNull();
    }

    test('allows an active organization member to upload an organization session blob', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Upload blob org', user.id, 0);
      const session = await insertSession(user.id, organization.id);
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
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
      const [updated] = await db
        .select({ task_metadata_blob_url: cliSessions.task_metadata_blob_url })
        .from(cliSessions)
        .where(eq(cliSessions.session_id, session.session_id));
      expect(updated.task_metadata_blob_url).toBe(
        `sessions/${session.session_id}/task_metadata.json`
      );
    });

    test('refuses an offboarded member of the session organization', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Upload blob org', user.id, 0);
      const session = await insertSession(user.id, organization.id);
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organization.id));
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      await expectDenied(
        session.session_id,
        response,
        401,
        'You do not have access to this organization'
      );
    });

    test('refuses a member of a soft-deleted organization', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Deleted upload org', user.id, 0);
      const session = await insertSession(user.id, organization.id);
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      await expectDenied(session.session_id, response, 404, 'Organization not found');
    });

    test('refuses a browser session that violates the live organization SSO policy', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('SSO upload org', user.id, 0);
      const session = await insertSession(user.id, organization.id);
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: `sso-${crypto.randomUUID()}.example.test`,
      });
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
        webSessionId: 'test-browser-session',
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      await expectDenied(
        session.session_id,
        response,
        403,
        'This organization requires SSO sign-in'
      );
    });

    test('refuses an organization-scoped token on a personal session', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Bound upload org', user.id, 0);
      const session = await insertSession(user.id, null);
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

      await expectDenied(
        session.session_id,
        response,
        403,
        'Organization does not match the credential'
      );
    });

    test('refuses an organization-scoped token on another organization session', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Upload org A', user.id, 0);
      const boundOrganization = await createTestOrganization('Upload org B', user.id, 0);
      const session = await insertSession(user.id, organization.id);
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

      await expectDenied(
        session.session_id,
        response,
        403,
        'Organization does not match the credential'
      );
    });

    test('refuses a personal-only delegated token on an organization session', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Personal-only upload org', user.id, 0);
      const session = await insertSession(user.id, organization.id);
      mockedGetUserFromAuth.mockResolvedValue({
        user,
        authFailedResponse: null,
        utsPersonalScopeOnly: true,
      });

      const response = await POST(
        makeRequest({
          session_id: session.session_id,
          blob_type: 'task_metadata',
          content_length: 1024,
        })
      );

      await expectDenied(
        session.session_id,
        response,
        403,
        'Organization does not match the credential'
      );
    });

    test('allows an organization-scoped token to upload to its own organization session', async () => {
      const user = await insertTestUser();
      const organization = await createTestOrganization('Bound upload org', user.id, 0);
      const member = await insertTestUser();
      await addUserToOrganization(organization.id, member.id, 'member');
      const session = await insertSession(member.id, organization.id);
      mockedGetUserFromAuth.mockResolvedValue({
        user: member,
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
});
