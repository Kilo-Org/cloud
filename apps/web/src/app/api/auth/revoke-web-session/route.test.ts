import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

import { and, eq } from 'drizzle-orm';
import { auth_audit_logs, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { NextResponse } from 'next/server';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';
import { POST } from './route';

const mockAuth = jest.mocked(getUserFromAuth);

let events: AuthActionEvent[];

// The tracked test environment serves UTS browser sessions, which queues a UTS end for every
// account. These cases audit the legacy revocation, whose pepper rotation is the whole sign-out
// where no UTS end is queued.
const savedSessions = process.env.UTS_BROWSER_SESSIONS;

beforeEach(() => {
  events = [];
  delete process.env.UTS_BROWSER_SESSIONS;
  setAuthActionSinkForTest(event => events.push(event));
});

afterEach(() => {
  setAuthActionSinkForTest(null);
  if (savedSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = savedSessions;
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
    const [row] = await db
      .select({ pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(row?.pepper).toBeNull();
  });
});
