import '@/tests/setup/mock-device-session-realtime';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  APPLE_CLIENT_ID: 'web-client',
  APPLE_APP_BUNDLE_ID: '',
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: jest.fn(),
}));
jest.mock('@/lib/auth/apple-jwks', () => ({
  ...jest.requireActual('@/lib/auth/apple-jwks'),
  verifyAppleJwtWithJwks: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/web-session-revocation');
  return { ...actual, revokeWebSessions: jest.fn(actual.revokeWebSessions) };
});

import { inspect } from 'node:util';
import { NextRequest } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import type jwt from 'jsonwebtoken';
import {
  auth_audit_logs,
  device_auth_requests,
  device_refresh_tokens,
  device_sessions,
  kilocode_users,
  pending_auth_links,
  user_auth_provider,
} from '@kilocode/db/schema';
import { captureException } from '@sentry/nextjs';
import { authAuditEmailHash } from '@/lib/auth/auth-audit';
import { isDeviceSessionActive } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { verifyAppleJwtWithJwks } from '@/lib/auth/apple-jwks';
import { revokeWebSessions } from '@kilocode/web-shared/lib/web-session-revocation';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { POST } from './route';

const mockVerifyAppleJwtWithJwks = jest.mocked(verifyAppleJwtWithJwks);
const mockRevokeWebSessions = jest.mocked(revokeWebSessions);
const mockCaptureException = jest.mocked(captureException);

const linkCreatedAt = '2023-11-14T22:13:19.000Z';

const SUB = 'apple-sub-001';

// The app-wide `jsonwebtoken` augmentation (types/next-auth.d.ts) requires
// kiloUserId/version on JwtPayload; Apple's payload has neither, so cast fixtures.
const applePayload = (fields: Record<string, unknown>) => fields as unknown as jwt.JwtPayload;

const ROUTE_URL = 'http://localhost/api/auth/apple-notifications';

function applePost() {
  const formData = new FormData();
  formData.set('payload', 'fake-apple-jwt');
  return new NextRequest(ROUTE_URL, {
    method: 'POST',
    body: formData,
  });
}

function rawPost(init: { body?: string; contentType?: string; contentLength?: string }) {
  const headers = new Headers();
  if (init.contentType !== undefined) headers.set('content-type', init.contentType);
  // A string body does not populate content-length, so a request that must carry
  // one sets it here.
  if (init.contentLength !== undefined) headers.set('content-length', init.contentLength);
  return new NextRequest(ROUTE_URL, { method: 'POST', headers, body: init.body });
}

/** A POST whose body arrives as a stream, so it carries no content-length. */
function streamedPost(contentType: string, chunks: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new NextRequest(ROUTE_URL, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body,
    duplex: 'half',
  });
}

async function insertAppleProvider(userId: string, sub: string) {
  await db.insert(user_auth_provider).values({
    kilo_user_id: userId,
    provider: 'apple',
    provider_account_id: sub,
    email: 'apple-user@example.com',
    avatar_url: 'https://example.com/apple-avatar.png',
    created_at: linkCreatedAt,
  });
}

async function providerRow(sub: string) {
  const rows = await db
    .select()
    .from(user_auth_provider)
    .where(
      and(eq(user_auth_provider.provider, 'apple'), eq(user_auth_provider.provider_account_id, sub))
    );
  return rows[0];
}

async function userWebPepper(userId: string) {
  const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, userId));
  return row?.web_session_pepper ?? null;
}

async function sessionRow(sessionId: string) {
  const [row] = await db.select().from(device_sessions).where(eq(device_sessions.id, sessionId));
  return row;
}

async function refreshTokenRow(tokenHash: string) {
  const [row] = await db
    .select()
    .from(device_refresh_tokens)
    .where(eq(device_refresh_tokens.token_hash, tokenHash));
  return row;
}

describe('POST /api/auth/apple-notifications', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  it.each([
    ['consent-revoked', 1_700_000_000],
    ['account-delete', 1_700_000_000],
    ['account-deleted', 1_700_000_000_000],
  ] as const)(
    'revokes provider, web, and device sessions for a %s event',
    async (type, event_time) => {
      const user = await insertTestUser({ web_session_pepper: 'old-web-pepper' });
      const other = await insertTestUser();
      await insertAppleProvider(user.id, SUB);

      const [session] = await db
        .insert(device_sessions)
        .values({ kilo_user_id: user.id, user_agent: 'AppleRevokeTest/1.0' })
        .returning({ id: device_sessions.id });
      const [otherSession] = await db
        .insert(device_sessions)
        .values({ kilo_user_id: other.id, user_agent: 'AppleRevokeTest/1.0' })
        .returning({ id: device_sessions.id });

      const tokenHash = 'apple-revoke-token-hash';
      await db.insert(device_refresh_tokens).values({
        token_hash: tokenHash,
        device_session_id: session.id,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      });
      const consumedTokenHash = 'apple-revoke-consumed-token-hash';
      await db.insert(device_refresh_tokens).values({
        token_hash: consumedTokenHash,
        device_session_id: session.id,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        consumed_at: new Date().toISOString(),
      });

      const [approved] = await db
        .insert(device_auth_requests)
        .values({
          kilo_user_id: user.id,
          status: 'approved',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        })
        .returning({ id: device_auth_requests.id });
      const loadActive = async () => (await sessionRow(session.id))?.revoked_at === null;
      await expect(isDeviceSessionActive(session.id, user.id, loadActive)).resolves.toBe(true);

      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ events: JSON.stringify({ type, sub: SUB, event_time }) })
      );

      const response = await POST(applePost());

      expect(response.status).toBe(200);

      expect(await providerRow(SUB)).toBeUndefined();

      const webPepper = await userWebPepper(user.id);
      expect(webPepper).toEqual(expect.any(String));
      expect(webPepper).not.toBe('old-web-pepper');

      const revoked = await sessionRow(session.id);
      expect(revoked?.revoked_at).not.toBeNull();
      expect(revoked?.revoked_reason).toBe('apple_provider_revoked');
      await expect(isDeviceSessionActive(session.id, user.id, loadActive)).resolves.toBe(false);
      expect(
        await db.query.device_auth_requests.findFirst({
          where: eq(device_auth_requests.id, approved.id),
          columns: { status: true },
        })
      ).toEqual({ status: 'denied' });
      expect(jest.mocked(logExceptInTest).mock.calls.flat().join(' ')).not.toContain(SUB);

      expect(await refreshTokenRow(tokenHash)).toBeUndefined();
      expect(await refreshTokenRow(consumedTokenHash)).toBeDefined();

      const untouched = await sessionRow(otherSession.id);
      expect(untouched?.revoked_at).toBeNull();
    }
  );

  it('keeps a link created after the event and leaves its sessions active', async () => {
    const user = await insertTestUser({ web_session_pepper: 'old-web-pepper' });
    await insertAppleProvider(user.id, SUB);
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: { type: 'consent-revoked', sub: SUB, event_time: Date.parse(linkCreatedAt) - 1 },
      })
    );

    expect((await POST(applePost())).status).toBe(200);
    expect(await providerRow(SUB)).toBeDefined();
    expect(await userWebPepper(user.id)).toBe('old-web-pepper');
    expect((await sessionRow(session.id))?.revoked_at).toBeNull();
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
  });

  it('deletes an unconsumed pending link for the revoked Apple identity', async () => {
    const user = await insertTestUser();
    await db.insert(pending_auth_links).values({
      kilo_user_id: user.id,
      kind: 'existing_account',
      provider: 'apple',
      provider_account_id: SUB,
      email: 'apple-user@example.com',
      avatar_url: '',
      email_code_allowed: true,
      secret_hash: 'apple-pending-link-secret-hash',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: linkCreatedAt,
    });
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: JSON.stringify({ type: 'consent-revoked', sub: SUB, event_time: 1_700_000_000 }),
      })
    );

    expect((await POST(applePost())).status).toBe(200);
    const rows = await db
      .select()
      .from(pending_auth_links)
      .where(eq(pending_auth_links.provider_account_id, SUB));
    expect(rows).toHaveLength(0);
  });

  it.each([undefined, '{', { type: 'consent-revoked', sub: SUB, event_time: 'soon' }])(
    'rejects malformed or missing events (%p) as a client error',
    async events => {
      mockVerifyAppleJwtWithJwks.mockResolvedValue(applePayload({ events }));

      const response = await POST(applePost());

      expect(response.status).toBe(400);
      expect(mockRevokeWebSessions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    }
  );

  it('treats an unknown sub as a no-op', async () => {
    const user = await insertTestUser();
    await insertAppleProvider(user.id, 'apple-sub-other');

    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: JSON.stringify({ type: 'consent-revoked', sub: SUB, event_time: 1_700_000_000 }),
      })
    );

    const response = await POST(applePost());

    expect(response.status).toBe(200);
    expect(await providerRow('apple-sub-other')).toBeDefined();
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("records the unlink under the account's email, not the Apple identity's", async () => {
    const user = await insertTestUser();
    await insertAppleProvider(user.id, SUB);
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: JSON.stringify({ type: 'consent-revoked', sub: SUB, event_time: 1_700_000_000 }),
      })
    );

    expect((await POST(applePost())).status).toBe(200);

    expect(
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.unlink',
        outcome: 'success',
        method: 'apple',
        subject_email_hash: await authAuditEmailHash(user.google_user_email),
        metadata: { reason: 'consent_revoked' },
      }),
    ]);
  });

  it('keeps the unlink and its row when the email lookup for the row fails after commit', async () => {
    const user = await insertTestUser();
    await insertAppleProvider(user.id, SUB);
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: JSON.stringify({ type: 'account-delete', sub: SUB, event_time: 1_700_000_000 }),
      })
    );
    const selectFromPool = db.select.bind(db);
    const lookupError = new Error('read failed');
    const select = jest.spyOn(db, 'select').mockImplementation(fields => {
      if (fields && 'email' in fields && 'userId' in fields) throw lookupError;
      return selectFromPool(fields);
    });

    const response = await POST(applePost()).finally(() => select.mockRestore());

    expect(response.status).toBe(200);
    expect(await providerRow(SUB)).toBeUndefined();
    expect(
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.unlink',
        outcome: 'success',
        subject_email_hash: null,
        metadata: { reason: 'account_delete' },
      }),
    ]);
    expect(mockCaptureException).toHaveBeenCalledWith(lookupError, {
      tags: { operation: 'apple_unlink_audit_email' },
    });
  });

  it('waits for recovery without locking the provider before the account', async () => {
    const user = await insertTestUser();
    await insertAppleProvider(user.id, SUB);
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: JSON.stringify({ type: 'consent-revoked', sub: SUB, event_time: 1_700_000_000 }),
      })
    );
    let pending: Promise<Response> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.select().from(kilocode_users).where(eq(kilocode_users.id, user.id)).for('update');
        const {
          rows: [{ pid }],
        } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        pending = POST(applePost());
        let waiting = false;
        for (let attempt = 0; attempt < 2000 && !waiting; attempt++) {
          const { rows } = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
          `);
          waiting = rows.length > 0;
        }
        expect(waiting).toBe(true);
        // Recovery can still acquire the provider row while it owns the user.
        await tx
          .select()
          .from(user_auth_provider)
          .where(eq(user_auth_provider.provider_account_id, SUB))
          .for('update', { noWait: true });
      });
      expect((await pending)?.status).toBe(200);
      expect(await providerRow(SUB)).toBeUndefined();
    } finally {
      await pending;
    }
  });

  it('rolls back the provider delete and session revocation when a later statement throws', async () => {
    const user = await insertTestUser({ web_session_pepper: 'old-web-pepper' });
    await insertAppleProvider(user.id, SUB);

    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'AppleRollbackTest/1.0' })
      .returning({ id: device_sessions.id });

    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        events: JSON.stringify({ type: 'account-delete', sub: SUB, event_time: 1_700_000_000 }),
      })
    );
    mockRevokeWebSessions.mockRejectedValueOnce(
      Object.assign(new Error(`Failed query: update users...\nparams: ${SUB},old-web-pepper`), {
        name: 'DrizzleQueryError',
        query: 'update users set pepper = $2 where sub = $1',
        params: [SUB, 'old-web-pepper'],
        cause: Object.assign(new Error('Key contains private account data'), { code: '23505' }),
      })
    );

    const response = await POST(applePost());

    expect(response.status).toBe(500);
    const reported = inspect(mockCaptureException.mock.calls, { depth: null, showHidden: true });
    expect(reported).toContain('Failed query: update users set pepper');
    expect(reported).not.toContain(SUB);
    expect(reported).not.toContain('old-web-pepper');
    expect(logExceptInTest).toHaveBeenCalledWith('Apple notification error', {
      errorName: 'DrizzleQueryError',
      code: '23505',
    });
    expect(JSON.stringify(jest.mocked(logExceptInTest).mock.calls)).not.toContain(SUB);

    expect(await providerRow(SUB)).toBeDefined();
    expect(await userWebPepper(user.id)).toBe('old-web-pepper');
    expect((await sessionRow(session.id))?.revoked_at).toBeNull();
  });

  describe('JSON notifications', () => {
    it.each(['application/json', 'application/json; charset=utf-8'])(
      'unlinks Apple and revokes sessions for a %s payload',
      async contentType => {
        const user = await insertTestUser({ web_session_pepper: 'old-web-pepper' });
        await insertAppleProvider(user.id, SUB);
        const [session] = await db
          .insert(device_sessions)
          .values({ kilo_user_id: user.id })
          .returning({ id: device_sessions.id });
        mockVerifyAppleJwtWithJwks.mockResolvedValue(
          applePayload({
            events: JSON.stringify({
              type: 'consent-revoked',
              sub: SUB,
              event_time: 1_700_000_000,
            }),
          })
        );

        const response = await POST(
          rawPost({ contentType, body: JSON.stringify({ payload: 'fake-apple-jwt' }) })
        );

        expect(response.status).toBe(200);
        expect(mockVerifyAppleJwtWithJwks).toHaveBeenCalledWith('fake-apple-jwt', [
          'web-client',
          'com.kilocode.kiloapp',
        ]);
        expect(await providerRow(SUB)).toBeUndefined();
        expect(await userWebPepper(user.id)).not.toBe('old-web-pepper');
        expect((await sessionRow(session.id))?.revoked_reason).toBe('apple_provider_revoked');
      }
    );

    it('rejects malformed JSON without verifying or capturing', async () => {
      const response = await POST(
        rawPost({ contentType: 'application/json', body: '{"payload":' })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid JSON' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it.each([
      ['no payload', {}],
      ['a non-string payload', { payload: 42 }],
      ['an empty payload', { payload: '' }],
      ['a non-object body', ['fake-apple-jwt']],
    ])('rejects a JSON body with %s', async (_label, body) => {
      const response = await POST(
        rawPost({ contentType: 'application/json', body: JSON.stringify(body) })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Missing payload' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a streamed JSON body over the size limit', async () => {
      const response = await POST(
        streamedPost('application/json', [
          '{"payload":"',
          'a'.repeat(40 * 1024),
          'a'.repeat(40 * 1024),
          '"}',
        ])
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Payload too large' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });
  });

  describe('rejecting requests that are not a notification payload', () => {
    const OVER_LIMIT_FORM_BODY = `payload=${'a'.repeat(70 * 1024)}`;

    it('rejects an unsupported content type without verifying or capturing', async () => {
      const response = await POST(rawPost({ contentType: 'text/plain', body: 'fake-apple-jwt' }));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Unsupported content type' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a POST without a content type', async () => {
      const response = await POST(rawPost({}));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Unsupported content type' });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a form body that carries no payload field', async () => {
      const response = await POST(
        rawPost({ contentType: 'application/x-www-form-urlencoded', body: '' })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Missing payload' });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects an unparsable form body', async () => {
      const response = await POST(
        rawPost({ contentType: 'multipart/form-data', body: 'payload=x' })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid form data' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects Object.prototype property names as unsupported content types', async () => {
      const response = await POST(rawPost({ contentType: 'constructor', body: 'payload=x' }));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Unsupported content type' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a body over the size limit declared by content-length', async () => {
      const response = await POST(
        rawPost({
          contentType: 'application/x-www-form-urlencoded',
          body: OVER_LIMIT_FORM_BODY,
          contentLength: String(Buffer.byteLength(OVER_LIMIT_FORM_BODY)),
        })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Payload too large' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a declared length over the size limit before reading a short body', async () => {
      const response = await POST(
        rawPost({
          contentType: 'application/x-www-form-urlencoded',
          body: 'payload=fake-apple-jwt',
          contentLength: String(8 * 1024 * 1024),
        })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Payload too large' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a content-length that is not a byte count', async () => {
      const response = await POST(
        rawPost({
          contentType: 'application/x-www-form-urlencoded',
          body: 'payload=fake-apple-jwt',
          contentLength: '1e4',
        })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Payload too large' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('rejects a streamed body over the size limit without a content-length', async () => {
      const response = await POST(
        streamedPost('application/x-www-form-urlencoded', [
          'payload=',
          'a'.repeat(40 * 1024),
          'a'.repeat(40 * 1024),
        ])
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Payload too large' });
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('cancels the request body stream when Content-Length exceeds the limit', async () => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('payload=short'));
        },
        cancel() {
          cancelled = true;
        },
      });
      const response = await POST(
        new NextRequest(ROUTE_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(8 * 1024 * 1024),
          },
          body,
          duplex: 'half',
        })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Payload too large' });
      expect(cancelled).toBe(true);
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
    });

    it('fails closed with 400 Invalid body and cancels the stream when the request aborts', async () => {
      let cancelled = false;
      const controller = new AbortController();
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode('payload='));
        },
        cancel() {
          cancelled = true;
        },
      });
      const pending = POST(
        new NextRequest(ROUTE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          signal: controller.signal,
          duplex: 'half',
        })
      );
      controller.abort();
      const response = await pending;

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid body' });
      expect(cancelled).toBe(true);
      expect(mockVerifyAppleJwtWithJwks).not.toHaveBeenCalled();
    });

    it('processes a form payload with a charset parameter', async () => {
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({
          events: JSON.stringify({ type: 'email-enabled', sub: SUB, event_time: 1_700_000_000 }),
        })
      );

      const response = await POST(
        rawPost({
          contentType: 'application/x-www-form-urlencoded; charset=utf-8',
          body: 'payload=fake-apple-jwt',
        })
      );

      expect(response.status).toBe(200);
      expect(mockVerifyAppleJwtWithJwks).toHaveBeenCalledWith('fake-apple-jwt', [
        'web-client',
        'com.kilocode.kiloapp',
      ]);
      expect(mockCaptureException).not.toHaveBeenCalled();
    });
  });
});
