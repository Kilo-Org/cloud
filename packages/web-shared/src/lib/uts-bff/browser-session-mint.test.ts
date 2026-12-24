import { describe, expect, jest, test } from '@jest/globals';
import { SignJWT } from 'jose';
import {
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_WEB_CLIENT_ID,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD_SCOPE,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import { mintFromRequestSession, type BrowserSessionSetup } from './browser-session';
import type { AccountTokenTarget, KiloWebOutcome } from './kilo-web-client';

const ISSUER = 'https://uts.example.test';
const HANDLE = 'A'.repeat(43);
const SID = '00000000-0000-4000-8000-000000000001';
const USER = 'user-1';
const DEADLINE = 2_000_000_000;
const TARGET: AccountTokenTarget = { scope: 'uts:pats.manage' };
const SIGNING_KEY = new Uint8Array(32);

const session = {
  handle: HANDLE,
  expiresAt: DEADLINE + 600,
  generation: SID,
  reservationLive: false,
  sso: null,
};

type MintedToken = { token: string; sessionDeadline: number | null };

async function token(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: audienceOfScope(TARGET.scope),
    sub: USER,
    client_id: KILO_WEB_CLIENT_ID,
    sid: SID,
    scope: TARGET.scope,
    iat: now,
    exp: now + 600,
    env: 'production',
    jti: '00000000-0000-4000-8000-000000000002',
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(SIGNING_KEY);
}

function setupWith(mint: () => Promise<KiloWebOutcome<MintedToken>>): BrowserSessionSetup {
  return {
    environment: 'production',
    issuer: ISSUER,
    redirectUri: 'https://app.example.test/api/auth/uts/callback',
    appOrigin: 'https://app.example.test',
    cookies: {
      session: '__Host-kilo-web-session',
      transaction: '__Host-kilo-web-tx',
    },
    client: { mintAccountTokenWithDeadline: mint } as unknown as BrowserSessionSetup['client'],
  };
}

test('refuses an unscoped session whose generation is null without calling UTS', async () => {
  const mint = jest.fn<() => Promise<KiloWebOutcome<MintedToken>>>();
  const outcome = await mintFromRequestSession({
    session: { ...session, generation: null },
    userId: USER,
    webSessionId: SID,
    target: TARGET,
    setup: setupWith(mint),
  });
  expect(outcome).toEqual({ kind: 'invalid_session' });
  expect(mint).not.toHaveBeenCalled();
});

test('refuses a session with a live authority reservation without calling UTS', async () => {
  const mint = jest.fn<() => Promise<KiloWebOutcome<MintedToken>>>();
  const outcome = await mintFromRequestSession({
    session: { ...session, reservationLive: true },
    userId: USER,
    webSessionId: SID,
    target: TARGET,
    setup: setupWith(mint),
  });
  expect(outcome).toEqual({ kind: 'invalid_session' });
  expect(mint).not.toHaveBeenCalled();
});

test('refuses an expired session without calling UTS', async () => {
  const mint = jest.fn<() => Promise<KiloWebOutcome<MintedToken>>>();
  const outcome = await mintFromRequestSession({
    session: { ...session, expiresAt: Math.floor(Date.now() / 1000) - 1 },
    userId: USER,
    webSessionId: SID,
    target: TARGET,
    setup: setupWith(mint),
  });
  expect(outcome).toEqual({ kind: 'invalid_session' });
  expect(mint).not.toHaveBeenCalled();
});

function issuedSetup(overrides: Record<string, unknown> = {}) {
  return setupWith(async () => ({
    kind: 'ok',
    value: { token: await token(overrides), sessionDeadline: DEADLINE },
  }));
}

describe('mintFromRequestSession', () => {
  test('issues the token and its expiry for the session the auth read resolved', async () => {
    const result = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: TARGET,
      setup: issuedSetup(),
    });
    if (result.kind !== 'issued') throw new Error(`expected issued, got ${result.kind}`);
    expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());
    expect(result.token).toMatch(/\./);
    expect(result.claims).toMatchObject({ sid: SID, sub: USER, scope: TARGET.scope });
    expect(result.expiresAt).toBe(new Date(result.claims.exp * 1000).toISOString());
  });

  test.each([undefined, 'different-cloud-session'])(
    'refuses a runtime token with cloud_session %s when it must name the requested session',
    async cloud_session => {
      const scope = 'cloud-agent-next:questions.answer';
      await expect(
        mintFromRequestSession({
          session,
          userId: USER,
          webSessionId: SID,
          target: { scope, cloudSession: 'requested-cloud-session' },
          setup: issuedSetup({ scope, aud: audienceOfScope(scope), cloud_session }),
        })
      ).resolves.toEqual({
        kind: 'refused',
        reason: 'unavailable',
        rejectedClaim: 'cloud_session',
      });
    }
  );

  test('issues from an issuer that predates the session deadline answer', async () => {
    const setup = setupWith(async () => ({
      kind: 'ok',
      value: { token: await token(), sessionDeadline: null },
    }));
    const result = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: TARGET,
      setup,
    });
    if (result.kind !== 'issued') throw new Error(`expected issued, got ${result.kind}`);
    expect(result.token).toMatch(/\./);
  });

  test('refuses a missing scoped session before minting', async () => {
    const mint = jest.fn();
    const setup = setupWith(mint as unknown as () => Promise<KiloWebOutcome<MintedToken>>);
    await expect(
      mintFromRequestSession({
        session: undefined,
        userId: USER,
        webSessionId: SID,
        target: TARGET,
        setup,
      })
    ).resolves.toEqual({ kind: 'invalid_session' });
    expect(mint).not.toHaveBeenCalled();
  });

  const malformedCases: Array<[string, Record<string, unknown>, string]> = [
    ['another web session', { sid: '00000000-0000-4000-8000-000000000009' }, 'sid'],
    ['another account', { sub: 'other-user' }, 'sub'],
    ['another scope', { scope: 'uts:bot-keys.manage' }, 'scope'],
    ['a delegated token', { act: { sub: 'cloud-agent-next' } }, 'act'],
    ['a bot token', { bot_user: true }, 'bot_user'],
  ];
  test.each(malformedCases)('refuses %s as unavailable', async (_name, overrides, claim) => {
    await expect(
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: TARGET,
        setup: issuedSetup(overrides),
      })
    ).resolves.toEqual({ kind: 'refused', reason: 'unavailable', rejectedClaim: claim });
  });

  test('refuses a token beyond the session deadline', async () => {
    const setup = setupWith(async () => ({
      kind: 'ok',
      value: { token: await token({ exp: DEADLINE + 1 }), sessionDeadline: DEADLINE },
    }));
    await expect(
      mintFromRequestSession({ session, userId: USER, webSessionId: SID, target: TARGET, setup })
    ).resolves.toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'session_deadline',
    });
  });

  test('refuses a rolled-back issuer mint only when the deadline is required', async () => {
    const setup = setupWith(async () => ({
      kind: 'ok',
      value: { token: await token(), sessionDeadline: null },
    }));
    await expect(
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: TARGET,
        setup,
        requireSessionDeadline: true,
      })
    ).resolves.toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'session_deadline',
    });
  });

  test('refuses an already-expired token before returning it', async () => {
    const now = Math.floor(Date.now() / 1000);
    const setup = setupWith(async () => ({
      kind: 'ok',
      value: {
        token: await token({ iat: now - 120, exp: now - 60 }),
        sessionDeadline: DEADLINE,
      },
    }));
    await expect(
      mintFromRequestSession({ session, userId: USER, webSessionId: SID, target: TARGET, setup })
    ).resolves.toEqual({ kind: 'refused', reason: 'unavailable', rejectedClaim: 'exp' });
  });

  test('maps UTS outcomes to the caller-facing kinds', async () => {
    const cases: Array<[KiloWebOutcome<MintedToken>, unknown]> = [
      [{ kind: 'invalid_session' }, { kind: 'invalid_session' }],
      [
        { kind: 'retryable', reason: 'rate_limited', retryAfterSeconds: 7 },
        { kind: 'retryable', retryAfterSeconds: 7, reason: 'rate_limited' },
      ],
      [
        { kind: 'failed', reason: 'refused', error: 'pats_disabled', httpStatus: 403 },
        { kind: 'refused', reason: 'denied', detail: 'refused', error: 'pats_disabled' },
      ],
      [
        { kind: 'failed', reason: 'refused', error: 'invalid_target', httpStatus: 400 },
        {
          kind: 'refused',
          reason: 'invalid_request',
          detail: 'refused',
          error: 'invalid_target',
        },
      ],
      [
        { kind: 'failed', reason: 'client_key_invalid', error: null, httpStatus: null },
        { kind: 'refused', reason: 'unavailable', detail: 'client_key_invalid' },
      ],
    ];
    for (const [outcome, expected] of cases) {
      await expect(
        mintFromRequestSession({
          session,
          userId: USER,
          webSessionId: SID,
          target: TARGET,
          setup: setupWith(async () => outcome),
        })
      ).resolves.toEqual(expected);
    }
  });

  test('requires revoke_kid decision_binding to be present and match the requested kid', async () => {
    const kid = `uts-token-03-${'A'.repeat(43)}`;
    const otherKid = `uts-token-03-${'B'.repeat(43)}`;
    const target: AccountTokenTarget = { scope: UTS_KEYS_REVOKE_KID_SCOPE, revokeKid: kid };

    const bound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        scope: UTS_KEYS_REVOKE_KID_SCOPE,
        decision_binding: { action: 'revoke_kid', kid },
      }),
    });
    expect(bound.kind).toBe('issued');

    const unbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({ scope: UTS_KEYS_REVOKE_KID_SCOPE }),
    });
    expect(unbound).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'unreadable',
    });

    const missingTargetKid = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: UTS_KEYS_REVOKE_KID_SCOPE },
      setup: issuedSetup({
        scope: UTS_KEYS_REVOKE_KID_SCOPE,
        decision_binding: { action: 'revoke_kid', kid },
      }),
    });
    expect(missingTargetKid).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const mismatched = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        scope: UTS_KEYS_REVOKE_KID_SCOPE,
        decision_binding: { action: 'revoke_kid', kid: otherKid },
      }),
    });
    expect(mismatched).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });
  });

  test('never coalesces concurrent mints across distinct revokeKid targets', async () => {
    const kidA = `uts-token-03-${'A'.repeat(43)}`;
    const kidB = `uts-token-03-${'B'.repeat(43)}`;
    const mint = jest.fn(async (_handle: string, target: AccountTokenTarget) => ({
      kind: 'ok' as const,
      value: {
        token: await token({
          scope: UTS_KEYS_REVOKE_KID_SCOPE,
          decision_binding: { action: 'revoke_kid', kid: target.revokeKid },
        }),
        sessionDeadline: DEADLINE,
      },
    }));
    const setup = setupWith(mint as unknown as () => Promise<KiloWebOutcome<MintedToken>>);

    const [a, b] = await Promise.all([
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: UTS_KEYS_REVOKE_KID_SCOPE, revokeKid: kidA },
        setup,
      }),
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: UTS_KEYS_REVOKE_KID_SCOPE, revokeKid: kidB },
        setup,
      }),
    ]);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(a.kind === 'issued' && a.claims.decision_binding).toEqual({
      action: 'revoke_kid',
      kid: kidA,
    });
    expect(b.kind === 'issued' && b.claims.decision_binding).toEqual({
      action: 'revoke_kid',
      kid: kidB,
    });
  });

  test('requires recovery_clear decision_binding to be present and match the requested target', async () => {
    const recoveryClear = {
      subject: 'oauth/quarantined-1',
      operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    const otherOperationId = '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
    const target: AccountTokenTarget = { scope: UTS_RECOVERY_CLEAR_SCOPE, recoveryClear };

    const bound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        decision_binding: { action: 'recovery_clear', ...recoveryClear },
      }),
    });
    expect(bound.kind).toBe('issued');

    const unbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({ scope: UTS_RECOVERY_CLEAR_SCOPE }),
    });
    expect(unbound).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'unreadable',
    });

    const unexpectedBindingWithoutTarget = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: UTS_RECOVERY_CLEAR_SCOPE },
      setup: issuedSetup({
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        decision_binding: { action: 'recovery_clear', ...recoveryClear },
      }),
    });
    expect(unexpectedBindingWithoutTarget).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const wrongSubject = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        decision_binding: {
          action: 'recovery_clear',
          subject: 'oauth/other',
          operation_id: recoveryClear.operation_id,
        },
      }),
    });
    expect(wrongSubject).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const wrongOperation = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        decision_binding: {
          action: 'recovery_clear',
          subject: recoveryClear.subject,
          operation_id: otherOperationId,
        },
      }),
    });
    expect(wrongOperation).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const wrongScopeUnbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: 'uts:pats.manage', recoveryClear },
      setup: issuedSetup({ scope: 'uts:pats.manage' }),
    });
    expect(wrongScopeUnbound).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });
  });

  test('never coalesces concurrent mints across distinct recoveryClear targets', async () => {
    const targetA = {
      subject: 'oauth/quarantined-1',
      operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    const targetB = {
      subject: 'oauth/quarantined-2',
      operation_id: '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    const mint = jest.fn(async (_handle: string, target: AccountTokenTarget) => ({
      kind: 'ok' as const,
      value: {
        token: await token({
          scope: UTS_RECOVERY_CLEAR_SCOPE,
          decision_binding: { action: 'recovery_clear', ...target.recoveryClear },
        }),
        sessionDeadline: DEADLINE,
      },
    }));
    const setup = setupWith(mint as unknown as () => Promise<KiloWebOutcome<MintedToken>>);

    const [a, b] = await Promise.all([
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: UTS_RECOVERY_CLEAR_SCOPE, recoveryClear: targetA },
        setup,
      }),
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: UTS_RECOVERY_CLEAR_SCOPE, recoveryClear: targetB },
        setup,
      }),
    ]);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(a.kind === 'issued' && a.claims.decision_binding).toEqual({
      action: 'recovery_clear',
      ...targetA,
    });
    expect(b.kind === 'issued' && b.claims.decision_binding).toEqual({
      action: 'recovery_clear',
      ...targetB,
    });
  });

  test('validates secret_crud_execute_write decision_binding when present while dual-accepting unbound tokens', async () => {
    const secretCrudWrite = {
      request_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
      value_sha256: '0123456789abcdef'.repeat(4),
    };
    const otherRequestId = '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
    const otherDigest = 'fedcba9876543210'.repeat(4);
    const target: AccountTokenTarget = { scope: STS_SECRET_CRUD_SCOPE, secretCrudWrite };

    const bound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        aud: 'sts',
        scope: STS_SECRET_CRUD_SCOPE,
        decision_binding: { action: SECRET_CRUD_EXECUTE_WRITE_ACTION, ...secretCrudWrite },
      }),
    });
    expect(bound.kind).toBe('issued');

    const unbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({ aud: 'sts', scope: STS_SECRET_CRUD_SCOPE }),
    });
    expect(unbound.kind).toBe('issued');

    const unexpectedBindingWithoutTarget = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: STS_SECRET_CRUD_SCOPE },
      setup: issuedSetup({
        aud: 'sts',
        scope: STS_SECRET_CRUD_SCOPE,
        decision_binding: { action: SECRET_CRUD_EXECUTE_WRITE_ACTION, ...secretCrudWrite },
      }),
    });
    expect(unexpectedBindingWithoutTarget).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const wrongRequestId = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        aud: 'sts',
        scope: STS_SECRET_CRUD_SCOPE,
        decision_binding: {
          action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
          request_id: otherRequestId,
          value_sha256: secretCrudWrite.value_sha256,
        },
      }),
    });
    expect(wrongRequestId).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const wrongDigest = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        aud: 'sts',
        scope: STS_SECRET_CRUD_SCOPE,
        decision_binding: {
          action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
          request_id: secretCrudWrite.request_id,
          value_sha256: otherDigest,
        },
      }),
    });
    expect(wrongDigest).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    const wrongScopeUnbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: 'uts:pats.manage', secretCrudWrite },
      setup: issuedSetup({ scope: 'uts:pats.manage' }),
    });
    expect(wrongScopeUnbound).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });
  });

  test('never coalesces concurrent mints across distinct secretCrudWrite targets', async () => {
    const targetA = {
      request_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
      value_sha256: '0123456789abcdef'.repeat(4),
    };
    const targetB = {
      request_id: '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
      value_sha256: 'fedcba9876543210'.repeat(4),
    };
    const mint = jest.fn(async (_handle: string, target: AccountTokenTarget) => ({
      kind: 'ok' as const,
      value: {
        token: await token({
          aud: 'sts',
          scope: STS_SECRET_CRUD_SCOPE,
          decision_binding: {
            action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
            ...target.secretCrudWrite,
          },
        }),
        sessionDeadline: DEADLINE,
      },
    }));
    const setup = setupWith(mint as unknown as () => Promise<KiloWebOutcome<MintedToken>>);

    const [a, b] = await Promise.all([
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: STS_SECRET_CRUD_SCOPE, secretCrudWrite: targetA },
        setup,
      }),
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: STS_SECRET_CRUD_SCOPE, secretCrudWrite: targetB },
        setup,
      }),
    ]);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(a.kind === 'issued' && a.claims.decision_binding).toEqual({
      action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
      ...targetA,
    });
    expect(b.kind === 'issued' && b.claims.decision_binding).toEqual({
      action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
      ...targetB,
    });
  });

  test('validates read_proxy_mint decision_binding when present while dual-accepting unbound tokens', async () => {
    const readProxyMint = {
      service: 'r2' as const,
      ttl_days: 7 as const,
      params_hash: 'a'.repeat(64),
    };
    const otherHash = 'b'.repeat(64);
    const target: AccountTokenTarget = {
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      readProxyMint,
    };

    const bound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        aud: 'internal-read-proxy',
        scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
        decision_binding: { action: 'read_proxy_mint', ...readProxyMint },
      }),
    });
    expect(bound.kind).toBe('issued');

    const unbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target,
      setup: issuedSetup({
        aud: 'internal-read-proxy',
        scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      }),
    });
    expect(unbound.kind).toBe('issued');

    const unexpectedBindingWithoutTarget = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE },
      setup: issuedSetup({
        aud: 'internal-read-proxy',
        scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
        decision_binding: { action: 'read_proxy_mint', ...readProxyMint },
      }),
    });
    expect(unexpectedBindingWithoutTarget).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });

    for (const mismatched of [
      { action: 'read_proxy_mint', ...readProxyMint, service: 'db' },
      { action: 'read_proxy_mint', ...readProxyMint, ttl_days: 30 },
      { action: 'read_proxy_mint', ...readProxyMint, params_hash: otherHash },
    ]) {
      const refused = await mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target,
        setup: issuedSetup({
          aud: 'internal-read-proxy',
          scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
          decision_binding: mismatched,
        }),
      });
      expect(refused).toEqual({
        kind: 'refused',
        reason: 'unavailable',
        rejectedClaim: 'decision_binding',
      });
    }

    const wrongScopeUnbound = await mintFromRequestSession({
      session,
      userId: USER,
      webSessionId: SID,
      target: { scope: 'uts:pats.manage', readProxyMint },
      setup: issuedSetup({ scope: 'uts:pats.manage' }),
    });
    expect(wrongScopeUnbound).toEqual({
      kind: 'refused',
      reason: 'unavailable',
      rejectedClaim: 'decision_binding',
    });
  });

  test('never coalesces concurrent mints across distinct readProxyMint targets', async () => {
    const targetA = { service: 'db' as const, ttl_days: 1 as const, params_hash: 'a'.repeat(64) };
    const targetB = { service: 'r2' as const, ttl_days: 7 as const, params_hash: 'b'.repeat(64) };
    const mint = jest.fn(async (_handle: string, target: AccountTokenTarget) => ({
      kind: 'ok' as const,
      value: {
        token: await token({
          aud: 'internal-read-proxy',
          scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
          decision_binding: { action: 'read_proxy_mint', ...target.readProxyMint },
        }),
        sessionDeadline: DEADLINE,
      },
    }));
    const setup = setupWith(mint as unknown as () => Promise<KiloWebOutcome<MintedToken>>);

    const [a, b] = await Promise.all([
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE, readProxyMint: targetA },
        setup,
      }),
      mintFromRequestSession({
        session,
        userId: USER,
        webSessionId: SID,
        target: { scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE, readProxyMint: targetB },
        setup,
      }),
    ]);
    expect(mint).toHaveBeenCalledTimes(2);
    expect(a.kind === 'issued' && a.claims.decision_binding).toEqual({
      action: 'read_proxy_mint',
      ...targetA,
    });
    expect(b.kind === 'issued' && b.claims.decision_binding).toEqual({
      action: 'read_proxy_mint',
      ...targetB,
    });
  });
});
