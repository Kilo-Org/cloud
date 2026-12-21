import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { POST } from './route';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import { signTestApiToken } from '@kilocode/web-shared/tests/helpers/api-token.helper';
import { KILO_TOKEN_MAX_LIFETIME_SECONDS } from '@kilocode/worker-utils/kilo-token';
import { kilocode_users, cliSessions } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type * as AuthModule from '@kilocode/web-shared/lib/user/server';
import type * as CliSessionsModule from '@/lib/r2/cli-sessions';
import { generateSignedUploadUrl } from '@/lib/r2/cli-sessions';
import { eq } from 'drizzle-orm';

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
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(cliSessions);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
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

  test('uses one conditional update without a select and never signs on 404', async () => {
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
      expect(selectSpy).not.toHaveBeenCalled();
      expect(transactionSpy).toHaveBeenCalledTimes(1);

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
      expect(selectSpy).not.toHaveBeenCalled();
      expect(transactionSpy).toHaveBeenCalledTimes(2);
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
});
