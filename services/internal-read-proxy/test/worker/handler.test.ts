import { INTERNAL_READ_PROXY_PATHS, UTS_STAFF_AUTHORIZATION_HEADER } from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { handleRequest } from '../../src/index';

function fakeAuthDeps(overrides: Partial<AuthDeps> = {}): AuthDeps {
  return {
    verifier: {
      verify: vi.fn(async (_input, route) => {
        const now = Math.floor(Date.now() / 1000);
        if (route.issuer === 'sts') {
          return {
            ok: true as const,
            issuerKind: 'sts' as const,
            credential: 'access_token' as const,
            caller: { kind: 'service' as const, workload: 'web' },
            claims: {
              iss: 'http://localhost:8825',
              aud: 'internal-read-proxy',
              sub: 'service:web',
              client_id: 'web',
              jti: 'jti-sts',
              iat: now,
              exp: now + 300,
              env: 'development' as const,
              scope: route.scope,
            },
          };
        }
        return {
          ok: true as const,
          issuerKind: 'uts' as const,
          credential: 'access_token' as const,
          caller: {
            kind: 'user' as const,
            subject: 'admin-1',
            clientId: 'kilo-web',
            org: null,
            sessionId: 'sid-1',
            actor: null,
          },
          claims: {
            iss: 'http://localhost:8826',
            sub: 'admin-1',
            aud: 'internal-read-proxy',
            scope: 'internal-read-proxy:staff.manage',
            client_id: 'kilo-web',
            sid: 'sid-1',
            jti: 'jti-1',
            iat: now,
            exp: now + 300,
            env: 'development' as const,
            auth_time: now - 30,
            amr: ['passkey'],
          },
        };
      }),
      warm: vi.fn(),
      checkBrowserSession: vi.fn(async () => ({ ok: true as const })),
      checkUtsTokenRecord: vi.fn(async () => ({ ok: true as const })),
      checkUtsPatRecord: vi.fn(async () => ({ ok: true as const })),
    } as unknown as AuthDeps['verifier'],
    checkWebEligibility: vi.fn(async () => ({
      ok: true as const,
      response: { status: 'eligible' as const, permissionGeneration: 1 },
    })),
    ...overrides,
  };
}

describe('internal-read-proxy HTTP handler', () => {
  it('mints, queries with live feed+eligibility checks, blocks stale generation/revoked account, and revokes', async () => {
    const authDeps = fakeAuthDeps();
    const executeQuery = vi.fn(async () => ({
      result: {
        status: 'ok' as const,
        columns: [{ name: 'n', dataTypeId: 23 }],
        rows: [[1]],
        rowCount: 1,
        truncated: false,
        durationMs: 4,
      },
      bytesOut: 90,
    }));
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };

    const ctx1 = createExecutionContext();
    const mintRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          service: 'db',
          name: 'Dev CLI',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      ctx1,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx1);
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as { status: string; token: string };
    expect(minted.status).toBe('minted');

    // Happy query path executes and audits.
    const ctx2 = createExecutionContext();
    const qRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx2,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx2);
    expect(qRes.status).toBe(200);
    expect(executeQuery).toHaveBeenCalledTimes(1);

    // Stale permission generation (admin demoted/regranted) blocks before touching DB.
    const staleAuth = fakeAuthDeps({
      checkWebEligibility: vi.fn(async () => ({
        ok: true as const,
        response: { status: 'eligible' as const, permissionGeneration: 2 },
      })),
    });
    const ctx3 = createExecutionContext();
    const staleRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx3,
      { authDeps: () => staleAuth, executeQuery }
    );
    await waitOnExecutionContext(ctx3);
    expect(staleRes.status).toBe(403);
    expect(executeQuery).toHaveBeenCalledTimes(1);

    // UTS feed account_blocked / revokedBefore denies before touching DB.
    const blockedAuth = fakeAuthDeps();
    vi.mocked(blockedAuth.verifier.checkBrowserSession).mockResolvedValueOnce({
      ok: false,
      status: 401,
      reason: 'account_blocked',
    });
    const ctx4 = createExecutionContext();
    const blockedRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx4,
      { authDeps: () => blockedAuth, executeQuery }
    );
    await waitOnExecutionContext(ctx4);
    expect(blockedRes.status).toBe(403);
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it('rejects stale passkey auth_time on mint with 403 step_up_required', async () => {
    const staleStepUpAuth = fakeAuthDeps();
    vi.mocked(staleStepUpAuth.verifier.verify).mockImplementation(async (_input, route) => {
      const now = Math.floor(Date.now() / 1000);
      if (route.issuer === 'sts') {
        return {
          ok: true as const,
          issuerKind: 'sts' as const,
          credential: 'access_token' as const,
          caller: { kind: 'service' as const, workload: 'web' },
          claims: {
            iss: 'http://localhost:8825',
            aud: 'internal-read-proxy',
            sub: 'service:web',
            client_id: 'web',
            jti: 'jti-sts',
            iat: now,
            exp: now + 300,
            env: 'development' as const,
            scope: route.scope,
          },
        };
      }
      return {
        ok: true as const,
        issuerKind: 'uts' as const,
        credential: 'access_token' as const,
        caller: {
          kind: 'user' as const,
          subject: 'admin-1',
          clientId: 'kilo-web',
          org: null,
          sessionId: 'sid-1',
          actor: null,
        },
        claims: {
          iss: 'http://localhost:8826',
          sub: 'admin-1',
          aud: 'internal-read-proxy',
          scope: 'internal-read-proxy:staff.manage',
          client_id: 'kilo-web',
          sid: 'sid-1',
          jti: 'jti-1',
          iat: now,
          exp: now + 300,
          env: 'development' as const,
          auth_time: now - 900, // 15 min old (> 10 min)
          amr: ['passkey'],
        },
      };
    });
    const ctx = createExecutionContext();
    const res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          service: 'db',
          name: 'Stale passkey',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      env,
      ctx,
      { authDeps: () => staleStepUpAuth }
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ status: 'step_up_required' });
  });
});
