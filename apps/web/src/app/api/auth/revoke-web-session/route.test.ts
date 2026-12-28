import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

import { and, eq } from 'drizzle-orm';
import {
  auth_audit_logs,
  kilocode_users,
  passkey_credentials,
  session_step_up_proofs,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { isWebSessionRevoked } from '@kilocode/web-shared/lib/web-session-revocation';
import { NextResponse } from 'next/server';
import {
  authAuditEmailHash,
  setAuthActionSinkForTest,
  type AuthActionEvent,
} from '@/lib/auth/auth-audit';
import { POST } from './route';

async function insertProofForSession(userId: string, webSessionId: string) {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: userId,
      credential_id: `local-revoke-credential-${crypto.randomUUID()}`,
      public_key: 'unused',
    })
    .returning();
  const [proof] = await db
    .insert(session_step_up_proofs)
    .values({
      kilo_user_id: userId,
      session_id_hash: hashWebSessionId(webSessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credential!.id,
      purpose: 'session',
      verified_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
    .returning();
  return proof!;
}

const mockAuth = jest.mocked(getUserFromAuth);

let events: AuthActionEvent[];

// An unregistered Vercel deployment serves no UTS browser sign-in, so no UTS end is queued for
// any account. These cases audit the legacy revocation, whose pepper rotation is the whole
// sign-out.
const savedDeployment = {
  vercel: process.env.VERCEL,
  environment: process.env.VERCEL_ENV,
  target: process.env.VERCEL_TARGET_ENV,
};

beforeEach(() => {
  events = [];
  mockAuth.mockClear();
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_TARGET_ENV = 'preview';
  setAuthActionSinkForTest(event => events.push(event));
});

afterEach(() => {
  setAuthActionSinkForTest(null);
  if (savedDeployment.vercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = savedDeployment.vercel;
  if (savedDeployment.environment === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedDeployment.environment;
  if (savedDeployment.target === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = savedDeployment.target;
});

function revokeRequest(body?: unknown) {
  return new Request(`${APP_URL}/api/auth/revoke-web-session`, {
    method: 'POST',
    headers: {
      'sec-fetch-site': 'same-origin',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('POST /api/auth/revoke-web-session audit', () => {
  it('records a sign-out with no session as the log line only', async () => {
    mockAuth.mockResolvedValue({ user: null, authFailedResponse: null } as never);

    const response = await POST(revokeRequest());

    expect(response.status).toBe(200);
    expect(
      await db
        .select()
        .from(auth_audit_logs)
        .where(
          and(
            eq(auth_audit_logs.action, 'auth.sign_out'),
            eq(auth_audit_logs.failure_reason, 'no_session')
          )
        )
    ).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.sign_out',
        outcome: 'failure',
        userId: null,
        failureReason: 'no_session',
        stored: false,
        persisted: false,
        route: '/api/auth/revoke-web-session',
      }),
    ]);
  });

  it('records a sign-out of a session as a row', async () => {
    const user = await insertTestUser();
    mockAuth.mockResolvedValue({ user, authFailedResponse: null } as never);

    expect((await POST(revokeRequest())).status).toBe(200);

    expect(
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).toEqual([
      expect.objectContaining({ action: 'auth.sign_out', outcome: 'success', method: 'web' }),
    ]);
    expect(events).toEqual([expect.objectContaining({ stored: true, persisted: true })]);
  });

  it('answers 503 with Retry-After and revokes nothing when the session could not be checked', async () => {
    mockAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Session check unavailable' },
        { status: 503, headers: { 'Retry-After': '7' } }
      ),
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const response = await POST(revokeRequest());

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.sign_out',
        outcome: 'failure',
        userId: null,
        failureReason: 'session_check_unavailable',
      }),
    ]);
  });

  it('stores the audit subject when refusing a resolved UTS browser session on the legacy route', async () => {
    const user = await insertTestUser();
    mockAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
    } as never);

    const response = await POST(revokeRequest({ expectedUserId: user.id }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'browser_action_unavailable' });
    expect(
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).toEqual([
      expect.objectContaining({
        action: 'auth.sign_out',
        outcome: 'failure',
        failure_reason: 'browser_action_unavailable',
        user_id: user.id,
        subject_email_hash: await authAuditEmailHash(user.google_user_email!),
      }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        userId: user.id,
        failureReason: 'browser_action_unavailable',
        stored: true,
        persisted: true,
      }),
    ]);
  });

  it('stores the audit subject when a blacklisted-account session is refused', async () => {
    const user = await insertTestUser();
    mockAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Access denied (R0)' },
        { status: 403 }
      ),
      authorizationRefused: true,
      refusalReason: 'email_domain_blocked',
      refusedAccount: { id: user.id, email: user.google_user_email },
    } as never);

    const response = await POST(revokeRequest({ expectedUserId: user.id }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, revoked: false });
    expect(
      await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
    ).toEqual([
      expect.objectContaining({
        action: 'auth.sign_out',
        outcome: 'failure',
        failure_reason: 'email_domain_blocked',
        user_id: user.id,
        subject_email_hash: await authAuditEmailHash(user.google_user_email!),
      }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        userId: user.id,
        failureReason: 'email_domain_blocked',
        stored: true,
        persisted: true,
      }),
    ]);
  });

  it('answers session_changed without revoking when the cookie now names another account', async () => {
    const user = await insertTestUser();
    mockAuth.mockResolvedValue({ user, authFailedResponse: null } as never);

    const response = await POST(revokeRequest({ expectedUserId: 'synthetic-other-account' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'session_changed' });
    const rows = await db
      .select()
      .from(auth_audit_logs)
      .where(eq(auth_audit_logs.user_id, user.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'auth.sign_out',
        outcome: 'failure',
        failure_reason: 'session_changed',
        user_id: user.id,
      }),
    ]);
    expect(rows.filter(row => row.outcome === 'success')).toEqual([]);
  });

  it('a session-less revocation is not reported as a revoked session', async () => {
    mockAuth.mockResolvedValue({ user: null, authFailedResponse: null } as never);

    const response = await POST(revokeRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, revoked: false });
    expect(response.headers.get('Clear-Site-Data')).toBeNull();
  });

  it('a session-less local sign-out settles and clears only the HTTP cache', async () => {
    mockAuth.mockResolvedValue({ user: null, authFailedResponse: null } as never);

    const response = await POST(
      revokeRequest({ expectedUserId: 'synthetic-account', localOnly: true })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, revoked: false });
    expect(response.headers.get('x-kilo-session-cleared')).toBe('1');
    expect(response.headers.get('Clear-Site-Data')).toBe('"cache"');
    // A late answer must not expire a newer tab's replacement cookie.
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('localOnly refuses session_changed on mismatch without touching cookies', async () => {
    const user = await insertTestUser();
    mockAuth.mockResolvedValue({ user, authFailedResponse: null } as never);

    const response = await POST(
      revokeRequest({ expectedUserId: 'synthetic-other-account', localOnly: true })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'session_changed' });
    expect(response.headers.get('x-kilo-session-cleared')).toBeNull();
    expect(response.headers.get('Clear-Site-Data')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    const [row] = await db
      .select({ pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(row?.pepper).toBeNull();
  });

  it('localOnly clears only this browser cookies without rotating the pepper', async () => {
    const user = await insertTestUser();
    mockAuth.mockResolvedValue({ user, authFailedResponse: null } as never);

    const response = await POST(revokeRequest({ expectedUserId: user.id, localOnly: true }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, revoked: true });
    expect(response.headers.get('x-kilo-session-cleared')).toBe('1');
    // Only the HTTP cache: `localStorage` preferences and other cookies stay.
    expect(response.headers.get('Clear-Site-Data')).toBe('"cache"');
    const [row] = await db
      .select({ pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(row?.pepper).toBeNull();
  });

  it('localOnly with a session id revokes that session and its step-up proofs only', async () => {
    const user = await insertTestUser();
    const webSessionId = crypto.randomUUID();
    const otherWebSessionId = crypto.randomUUID();
    const revokedProof = await insertProofForSession(user.id, webSessionId);
    const liveProof = await insertProofForSession(user.id, otherWebSessionId);
    mockAuth.mockResolvedValue({ user, authFailedResponse: null, webSessionId } as never);

    const response = await POST(revokeRequest({ expectedUserId: user.id, localOnly: true }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, revoked: true });
    expect(response.headers.get('x-kilo-session-cleared')).toBe('1');
    const [row] = await db
      .select({ pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(row?.pepper).toBeNull();
    await expect(isWebSessionRevoked(webSessionId)).resolves.toBe(true);
    await expect(isWebSessionRevoked(otherWebSessionId)).resolves.toBe(false);
    const proofs = await db
      .select({
        id: session_step_up_proofs.id,
        revokedReason: session_step_up_proofs.revoked_reason,
      })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.kilo_user_id, user.id));
    expect(proofs).toContainEqual(
      expect.objectContaining({ id: revokedProof.id, revokedReason: 'session_revoked' })
    );
    expect(proofs).toContainEqual(
      expect.objectContaining({ id: liveProof.id, revokedReason: null })
    );
  });

  it('returns 413 when the POST body exceeds the byte bound', async () => {
    const response = await POST(revokeRequest({ expectedUserId: 'x'.repeat(17 * 1024) }));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });
    expect(mockAuth).not.toHaveBeenCalled();
  });

  it('refuses an aborted body stream with 400 instead of treating it as an unbounded sign-out', async () => {
    const controller = new AbortController();
    controller.abort();
    const request = new Request(`${APP_URL}/api/auth/revoke-web-session`, {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expectedUserId: 'user-1' }),
      signal: controller.signal,
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(mockAuth).not.toHaveBeenCalled();
  });
});
