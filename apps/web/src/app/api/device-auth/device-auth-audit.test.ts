import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@vercel/firewall', () => ({
  checkRateLimit: jest.fn(async () => ({ rateLimited: false })),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

import { and, eq, sql } from 'drizzle-orm';
import { checkRateLimit } from '@vercel/firewall';
import {
  auth_audit_logs,
  device_auth_requests,
  kilocode_users,
  legacy_device_auth_issuance,
  magic_link_tokens,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  getUserFromAuth,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import { createDeviceAuthRequest, DEVICE_AUTH_REFUSAL_CODES } from '@/lib/device-auth/device-auth';
import { createPendingLink } from '@/lib/auth/pending-link';
import {
  consumeSignInMethodChangeCode,
  createSignInMethodChangeCode,
} from '@/lib/auth/sign-in-method-change-email-code';
import { SIGN_IN_METHOD_CHANGE_CODE_LOCKOUT_MINUTES } from '@/lib/auth/sign-in-method-change-codes';
import { createDeviceAuthViewerToken } from '@/lib/device-auth/device-auth-viewer-token';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';
import { POST as approve } from './tokens/route';
import { DELETE as denyOrCancel, GET as poll } from './codes/[code]/route';
import { POST as redeem } from './token/route';

const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockAuth = jest.mocked(getUserFromAuth);
const mockCheckRateLimit = jest.mocked(checkRateLimit);

let events: AuthActionEvent[];

beforeEach(() => {
  events = [];
  setAuthActionSinkForTest(event => events.push(event));
});

afterEach(() => {
  setAuthActionSinkForTest(null);
});

async function signedInUser(): Promise<User> {
  const user = await insertTestUser({
    google_user_email: `device-audit-${crypto.randomUUID()}@example.com`,
  });
  mockSession.mockResolvedValue({ user, authFailedResponse: null } as never);
  mockAuth.mockResolvedValue({ user, authFailedResponse: null } as never);
  return user;
}

function approveRequest(
  code: string,
  pendingLinkProof?: { pending_link_code: string; pending_link_challenge_id: string }
) {
  return new Request(`${APP_URL}/api/device-auth/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(APP_URL).origin },
    body: JSON.stringify({
      code,
      ...(pendingLinkProof && { add_pending_link: true, ...pendingLinkProof }),
    }),
  });
}

async function authRowsFor(userId: string) {
  return db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
}

/** The row id of a stored pairing, which the audit row names. */
async function requestRowId(userCode: string) {
  const [row] = await db
    .select({ id: device_auth_requests.id })
    .from(device_auth_requests)
    .where(eq(device_auth_requests.user_code, userCode));
  return row?.id;
}

describe('device authorization audit rows', () => {
  it('records an approval with the request id and none of its secrets', async () => {
    const user = await signedInUser();
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.20' });

    const response = await approve(approveRequest(pairing.userCode));

    expect(response.status).toBe(200);
    const rows = await authRowsFor(user.id);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.approve',
        outcome: 'success',
        user_id: user.id,
        method: null,
        failure_reason: null,
        metadata: { deviceAuthRequestId: await requestRowId(pairing.userCode) },
      }),
    ]);
    const recorded = JSON.stringify({ rows, events });
    expect(recorded).not.toContain(pairing.userCode);
    expect(recorded).not.toContain(pairing.code);
    expect(recorded).not.toContain(pairing.deviceCode);
  });

  it('records an approval of a code that matches no request as a failure', async () => {
    const user = await signedInUser();

    const response = await approve(approveRequest('ZZZZ-ZZZZ'));

    expect(response.status).toBe(404);
    expect(await authRowsFor(user.id)).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.approve',
        outcome: 'failure',
        user_id: user.id,
        failure_reason: 'request_not_found',
        metadata: null,
      }),
    ]);
  });

  it('records a denial with the request id', async () => {
    const user = await signedInUser();
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.21' });

    const response = await denyOrCancel(
      new Request(`${APP_URL}/api/device-auth/codes/${pairing.userCode}`, {
        method: 'DELETE',
        headers: {
          'x-device-auth-viewer-token': await createDeviceAuthViewerToken(
            pairing.userCode,
            user.id
          ),
        },
      }),
      { params: Promise.resolve({ code: pairing.userCode }) }
    );

    expect(response.status).toBe(200);
    expect(await authRowsFor(user.id)).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.deny',
        outcome: 'success',
        user_id: user.id,
        failure_reason: null,
        metadata: { deviceAuthRequestId: await requestRowId(pairing.userCode) },
      }),
    ]);
  });

  it('records a denial with a viewer token minted for another account as a failure', async () => {
    const user = await signedInUser();
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.22' });

    const response = await denyOrCancel(
      new Request(`${APP_URL}/api/device-auth/codes/${pairing.userCode}`, {
        method: 'DELETE',
        headers: {
          'x-device-auth-viewer-token': await createDeviceAuthViewerToken(
            pairing.userCode,
            'another-user'
          ),
        },
      }),
      { params: Promise.resolve({ code: pairing.userCode }) }
    );

    expect(response.status).toBe(403);
    expect(await authRowsFor(user.id)).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.deny',
        outcome: 'failure',
        user_id: user.id,
        failure_reason: 'viewer_token_user_mismatch',
      }),
    ]);
  });

  it('keeps a redemption refused before it names an account out of the table', async () => {
    const response = await redeem(
      new Request(`${APP_URL}/api/device-auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supportsRefresh: true }),
      })
    );

    expect(response.status).toBe(400);
    expect(
      await db
        .select()
        .from(auth_audit_logs)
        .where(
          and(
            eq(auth_audit_logs.action, 'auth.device_auth.redeem'),
            eq(auth_audit_logs.failure_reason, 'invalid_request')
          )
        )
    ).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.redeem',
        outcome: 'failure',
        userId: null,
        failureReason: 'invalid_request',
        auditLogId: null,
        stored: false,
        persisted: false,
        route: '/api/device-auth/token',
      }),
    ]);
  });

  it('keeps a rate-limited denial by a known account out of the table', async () => {
    const user = await signedInUser();
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.23' });
    jest.mocked(checkRateLimit).mockResolvedValueOnce({ rateLimited: true } as never);

    const response = await denyOrCancel(
      new Request(`${APP_URL}/api/device-auth/codes/${pairing.userCode}`, {
        method: 'DELETE',
        headers: {
          'x-device-auth-viewer-token': await createDeviceAuthViewerToken(
            pairing.userCode,
            user.id
          ),
        },
      }),
      { params: Promise.resolve({ code: pairing.userCode }) }
    );

    expect(response.status).toBe(429);
    expect(await authRowsFor(user.id)).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.deny',
        outcome: 'failure',
        userId: user.id,
        failureReason: 'rate_limited',
        stored: false,
        persisted: false,
      }),
    ]);
  });

  /** A cancel by the device itself: the poll secret, no viewer token. */
  function cancelFromDevice(pollSecret: string) {
    return denyOrCancel(
      new Request(`${APP_URL}/api/device-auth/codes/${pollSecret}`, { method: 'DELETE' }),
      { params: Promise.resolve({ code: pollSecret }) }
    );
  }

  async function cancelRows() {
    return db
      .select()
      .from(auth_audit_logs)
      .where(eq(auth_audit_logs.action, 'auth.device_auth.cancel'));
  }

  it('keeps existing device codes readable and redeemable only after approval', async () => {
    const user = await signedInUser();
    const pending = await createDeviceAuthRequest({});
    const approvedPoll = await createDeviceAuthRequest({});
    const approvedPost = await createDeviceAuthRequest({});
    expect((await approve(approveRequest(approvedPoll.userCode))).status).toBe(200);
    expect((await approve(approveRequest(approvedPost.userCode))).status).toBe(200);

    const pollFromDevice = (code: string) =>
      poll(new Request(`${APP_URL}/api/device-auth/codes/${code}`), {
        params: Promise.resolve({ code }),
      });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      RETIRE_LEGACY_DEVICE_ISSUANCE: 'on',
    });
    try {
      const approval = approveRequest(pending.userCode);
      expect((await approve(approval)).status).toBe(410);
      expect(approval.bodyUsed).toBe(false);
      const status = await pollFromDevice(pending.code);
      expect(status.status).toBe(202);
      expect(await status.text()).toBe('{"status":"pending"}');
      expect((await cancelFromDevice(pending.code)).status).toBe(200);

      const legacyPoll = await pollFromDevice(approvedPoll.code);
      expect(legacyPoll.status).toBe(200);
      expect(await legacyPoll.json()).toMatchObject({
        status: 'approved',
        userId: user.id,
        token: expect.any(String),
      });
      const legacyPost = await redeem(
        new Request(`${APP_URL}/api/device-auth/token`, {
          method: 'POST',
          body: JSON.stringify({ deviceCode: approvedPost.deviceCode }),
        })
      );
      expect(legacyPost.status).toBe(200);
      expect(await legacyPost.json()).toMatchObject({ token: expect.any(String) });
    } finally {
      env.restore();
    }
  });

  async function pendingLinkApproval() {
    const user = await signedInUser();
    const webSessionId = crypto.randomUUID();
    mockSession.mockResolvedValue({ user, webSessionId, authFailedResponse: null });
    const { secret } = await createPendingLink({
      kiloUserId: user.id,
      kind: 'existing_account',
      identity: {
        google_user_email: user.google_user_email,
        google_user_name: 'Test User',
        google_user_image_url: '',
        hosted_domain: '@@github@@',
        provider: 'github',
        provider_account_id: 'device-auth-cutover-fixture',
        display_name: null,
      },
      emailCodeAllowed: true,
    });
    const pending = await createDeviceAuthRequest({ pendingLinkToken: secret });
    const proof = await createSignInMethodChangeCode({
      userId: user.id,
      email: user.google_user_email,
      change: 'link',
      provider: 'github',
      webSessionId,
    });
    if (proof.status !== 'created') throw new Error(`Expected a code, got ${proof.status}`);
    return { user, pending, proof, webSessionId };
  }

  it('rejects an approval queued behind cutover with the deployment selector off', async () => {
    const { pending, proof } = await pendingLinkApproval();
    const before = await createDeviceAuthRequest({});
    const wrongCode = proof.code === '000000' ? '000001' : '000000';
    const wrong = await approve(
      approveRequest(pending.userCode, {
        pending_link_challenge_id: proof.challengeId,
        pending_link_code: wrongCode,
      })
    );
    expect(await wrong.json()).toMatchObject({
      error: DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid,
    });
    expect((await approve(approveRequest(before.userCode))).status).toBe(200);

    const barrier = eq(legacy_device_auth_issuance.id, 1);
    const closing = Promise.withResolvers<number>();
    const allowCommit = Promise.withResolvers<void>();
    const activate = db.transaction(async tx => {
      await tx.update(legacy_device_auth_issuance).set({ retired: true }).where(barrier);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      const [connection] = rows;
      if (!connection) throw new Error('No activation backend');
      closing.resolve(connection.pid);
      await allowCommit.promise;
    });
    const started = Promise.race([closing.promise, activate.then(() => closing.promise)]);
    const approval = started.then(() =>
      approve(
        approveRequest(pending.userCode, {
          pending_link_challenge_id: proof.challengeId,
          pending_link_code: proof.code,
        })
      )
    );
    try {
      const activationPid = await started;
      let queued = false;
      for (let i = 0; i < 1000 && !queued; i++) {
        const { rowCount } = await db.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${activationPid} = ANY(pg_blocking_pids(pid))
        `);
        queued = (rowCount ?? 0) > 0;
      }
      expect(queued).toBe(true);
      allowCommit.resolve();
      await activate;

      const response = await approval;
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: 'LEGACY_CREDENTIAL_ISSUANCE_RETIRED' });
      const [challenge] = await db
        .select({ attempts: magic_link_tokens.attempts, consumedAt: magic_link_tokens.consumed_at })
        .from(magic_link_tokens)
        .where(eq(magic_link_tokens.challenge_id, proof.challengeId));
      expect(challenge).toEqual({ attempts: 1, consumedAt: null });
      const redeemCode = (deviceCode: string) =>
        redeem(
          new Request(`${APP_URL}/api/device-auth/token`, {
            method: 'POST',
            body: JSON.stringify({ deviceCode }),
          })
        );
      expect((await redeemCode(pending.deviceCode)).status).toBe(202);
      expect((await redeemCode(before.deviceCode)).status).toBe(200);
      expect((await redeemCode(before.deviceCode)).status).toBe(410);
    } finally {
      allowCommit.resolve();
      await Promise.allSettled([activate, approval]);
      await db.update(legacy_device_auth_issuance).set({ retired: false }).where(barrier);
    }
  });

  it.each(['expired', 'blocked'] as const)(
    'leaves proof unconsumed when an approval waits and the %s state wins',
    async state => {
      const { user, pending, proof } = await pendingLinkApproval();
      const account = eq(kilocode_users.id, user.id);
      const code = eq(magic_link_tokens.challenge_id, proof.challengeId);
      const locked = Promise.withResolvers<number>();
      const changeState = Promise.withResolvers<void>();
      const blocker = db.transaction(async tx => {
        await tx
          .select({ id: kilocode_users.id })
          .from(kilocode_users)
          .where(account)
          .for('update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        const [connection] = rows;
        if (!connection) throw new Error('No account lock backend');
        locked.resolve(connection.pid);
        await changeState.promise;
        if (state === 'expired') {
          await tx
            .update(magic_link_tokens)
            .set({ expires_at: sql`clock_timestamp()` })
            .where(code);
        } else {
          await tx.update(kilocode_users).set({ blocked_reason: 'test block' }).where(account);
        }
      });
      const started = Promise.race([locked.promise, blocker.then(() => locked.promise)]);
      const approval = started.then(() =>
        approve(
          approveRequest(pending.userCode, {
            pending_link_challenge_id: proof.challengeId,
            pending_link_code: proof.code,
          })
        )
      );
      try {
        const pid = await started;
        let waitingForUser = false;
        for (let i = 0; i < 1000 && !waitingForUser; i++) {
          const { rowCount } = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%kilocode_users%' AND ${pid} = ANY(pg_blocking_pids(pid))
          `);
          waitingForUser = (rowCount ?? 0) > 0;
        }
        expect(waitingForUser).toBe(true);
        changeState.resolve();
        await blocker;

        const response = await approval;
        expect(response.status).toBe(state === 'expired' ? 400 : 403);
        expect(await response.json()).toMatchObject({
          error:
            state === 'expired'
              ? DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid
              : DEVICE_AUTH_REFUSAL_CODES.approverUnavailable,
        });
        const [challenge] = await db
          .select({
            attempts: magic_link_tokens.attempts,
            consumedAt: magic_link_tokens.consumed_at,
          })
          .from(magic_link_tokens)
          .where(code);
        expect(challenge).toEqual({ attempts: 0, consumedAt: null });
        const [pairing] = await db
          .select({ status: device_auth_requests.status })
          .from(device_auth_requests)
          .where(eq(device_auth_requests.user_code, pending.userCode));
        expect(pairing?.status).toBe('pending');
      } finally {
        changeState.resolve();
        await Promise.allSettled([blocker, approval]);
      }
    }
  );

  it('keeps the account locked when older attempts age out between the count and lockout write', async () => {
    const { user, proof, webSessionId } = await pendingLinkApproval();
    const binding = {
      userId: user.id,
      email: user.google_user_email,
      change: 'link',
      provider: 'github',
      webSessionId,
    } as const;
    const wrongCode = proof.code === '000000' ? '000001' : '000000';

    await db.transaction(async tx => {
      // Advance this connection's clock on the wrong-attempt write, after the
      // count. No wall-clock wait or scheduling assumption is needed.
      await tx.execute(sql`
        CREATE SCHEMA test_attempt_clock;
        CREATE FUNCTION test_attempt_clock.statement_timestamp() RETURNS timestamptz
          LANGUAGE sql STABLE AS $$ SELECT current_setting('test.attempt_clock')::timestamptz $$;
        CREATE FUNCTION test_attempt_clock.advance() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM set_config('test.attempt_clock',
              (current_setting('test.attempt_clock')::timestamptz + interval '2 seconds')::text, true);
            RETURN NEW;
          END;
        $$;
        CREATE TRIGGER test_advance_attempt_clock BEFORE UPDATE OF attempts ON magic_link_tokens
          FOR EACH ROW EXECUTE FUNCTION test_attempt_clock.advance();
        SELECT set_config('test.attempt_clock', clock_timestamp()::text, true);
        SET LOCAL search_path TO test_attempt_clock, pg_catalog, public;
      `);
      await tx.insert(magic_link_tokens).values({
        token_hash: crypto.randomUUID(),
        email: binding.email,
        purpose: 'sign_in_method_change',
        attempts: 4,
        created_at: sql`statement_timestamp() - interval '1 hour'`,
        expires_at: sql`statement_timestamp() - make_interval(mins => ${SIGN_IN_METHOD_CHANGE_CODE_LOCKOUT_MINUTES}) + interval '1 second'`,
      });

      await expect(
        consumeSignInMethodChangeCode(binding, wrongCode, proof.challengeId, tx)
      ).resolves.toBe('locked_now');
      await expect(
        consumeSignInMethodChangeCode(binding, proof.code, proof.challengeId, tx)
      ).resolves.toBe('locked');
      await tx.execute(sql`DROP SCHEMA test_attempt_clock CASCADE`);
    });
  });

  it('keeps a device cancel out of the table, as one log line, and records nothing for a repeat', async () => {
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.24' });

    expect((await cancelFromDevice(pairing.code)).status).toBe(200);
    // The request is already cancelled, so a repeat changes nothing.
    expect((await cancelFromDevice(pairing.code)).status).toBe(200);

    expect(await cancelRows()).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.cancel',
        outcome: 'success',
        userId: null,
        stored: false,
        persisted: false,
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain(pairing.code);
  });

  it('fails a legacy device poll closed when the firewall limiter cannot answer', async () => {
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.25' });
    const pollFromDevice = () =>
      poll(
        new Request(`${APP_URL}/api/device-auth/codes/${pairing.code}`, {
          headers: { authorization: 'Bearer poll-secret', cookie: 'session=poll-secret' },
        }),
        { params: Promise.resolve({ code: pairing.code }) }
      );

    mockCheckRateLimit.mockRejectedValueOnce(new Error('firewall unavailable'));
    const refused = await pollFromDevice();

    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    // The refused poll never reached the lookup, so an allowed poll still
    // finds the request pending instead of consumed.
    expect((await pollFromDevice()).status).toBe(202);
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.redeem',
        method: 'legacy_poll',
        outcome: 'failure',
        failureReason: 'rate_limit_unavailable',
      }),
    ]);
  });

  it('never forwards credential headers to the firewall on a device token poll', async () => {
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.26' });
    mockCheckRateLimit.mockClear();

    const response = await redeem(
      new Request(`${APP_URL}/api/device-auth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer super-secret-token',
          cookie: 'session=super-secret-cookie',
          'x-real-ip': '203.0.113.9',
        },
        body: JSON.stringify({ deviceCode: pairing.deviceCode }),
      })
    );

    expect(response.status).toBe(202);
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1);
    const call = mockCheckRateLimit.mock.calls[0];
    const options = call?.[1] as unknown as Record<string, unknown> | undefined;
    expect(call?.[0]).toBe('device-auth-deny');
    expect(options).not.toHaveProperty('request');
    expect(options?.headers).toEqual({
      host: new URL(APP_URL).host,
      'x-real-ip': '203.0.113.9',
      'x-forwarded-for': '',
    });
    expect(JSON.stringify(options)).not.toContain('super-secret-token');
    expect(JSON.stringify(options)).not.toContain('super-secret-cookie');
  });

  it('fails a device approval closed when the firewall limiter cannot answer', async () => {
    const user = await signedInUser();
    const pairing = await createDeviceAuthRequest({ ipAddress: '198.51.100.27' });

    mockCheckRateLimit.mockRejectedValueOnce(new Error('firewall unavailable'));
    const refused = await approve(approveRequest(pairing.userCode));

    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
    expect(events).toEqual([
      expect.objectContaining({
        action: 'auth.device_auth.approve',
        outcome: 'failure',
        userId: user.id,
        failureReason: 'rate_limit_unavailable',
      }),
    ]);
    // The refused approval never reached the request, so it can still approve.
    expect((await approve(approveRequest(pairing.userCode))).status).toBe(200);
  });
});
