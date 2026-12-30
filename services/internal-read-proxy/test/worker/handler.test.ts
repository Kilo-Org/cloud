import {
  AuditEventSchema,
  INTERNAL_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_PATHS,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH,
  hashInternalReadProxyMintParams,
  internalReadProxyMintBindingTarget,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { createVerifier } from '@kilocode/verify';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import {
  createProxyVerifier,
  fetchWebEligibility,
  verifyQueryAuthority,
  type AuthDeps,
  type WebEligibilityResult,
} from '../../src/auth';
import { auditShardStub, readConfig, tokenLedgerStub, type Env } from '../../src/env';
import { handleRequest, sweepActiveTokensAgainstUtsFeed } from '../../src/index';
import { sha256Hex } from '../../src/token-ledger';
import { fakeAuthDeps, withMintBinding, withMintBindingFor } from './fake-auth';

const TOKEN_META_CACHE_CAPACITY = 512;

function cacheTestToken(label: string, index: number): string {
  return `kilo_irp_db_${`${label}${index}`.padEnd(43, 'x').slice(0, 43)}`;
}

function createTokenCacheTestEnv(baseNow: number, warmHashes: ReadonlySet<string>) {
  const ledgerCalls: string[] = [];
  let combinedOutcome: 'acquired' | 'rate_limited' = 'acquired';
  const testEnv = {
    ...env,
    DB_REPLICA: {
      // Built from parts so secret scanners do not flag this synthetic fixture.
      connectionString: ['postgresql', '://', 'fake:fake', '@example.test:5432/postgres'].join(''),
    } as Hyperdrive,
    TOKEN_LEDGER_DO: {
      ...env.TOKEN_LEDGER_DO,
      idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
      get: (id: DurableObjectId) => {
        const real = env.TOKEN_LEDGER_DO.get(id);
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === 'authenticateAndConsumeRate') {
              return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                ledgerCalls.push(prop);
                if (!warmHashes.has(input.tokenHash)) {
                  return { status: 'rate_limited' as const, retryAfterSeconds: 60 };
                }
                return {
                  status: 'ok' as const,
                  tokenId: `tok-${input.tokenHash.slice(0, 16)}`,
                  subject: 'cache-subject',
                  service: input.service,
                  permissionGeneration: 1,
                  createdAt: baseNow,
                  expiresAt: baseNow + 24 * 60 * 60 * 1000,
                };
              };
            }
            if (prop === 'admitExecution') {
              return async (input: Parameters<typeof real.admitExecution>[0]) => {
                ledgerCalls.push(prop);
                return {
                  status: 'acquired' as const,
                  leaseId: 'lease-cold',
                  expiresAtMs: baseNow + 60_000,
                  ...(input.admittedEvent === undefined ? {} : { admittedRecorded: true as const }),
                };
              };
            }
            if (prop === 'authenticateAdmitAndConfirm') {
              return async (input: Parameters<typeof real.authenticateAdmitAndConfirm>[0]) => {
                ledgerCalls.push(prop);
                if (combinedOutcome === 'rate_limited') {
                  return {
                    status: 'rate_limited' as const,
                    retryAfterSeconds: 59,
                    windowResetAtMs: baseNow + 60_000,
                  };
                }
                return {
                  status: 'acquired' as const,
                  leaseId: 'lease-warm',
                  expiresAtMs: baseNow + 60_000,
                  ...(input.admittedEvent === undefined ? {} : { admittedRecorded: true as const }),
                  token: {
                    status: 'ok' as const,
                    tokenId: input.expectedTokenId,
                    subject: input.expectedSubject,
                    service: input.service,
                    permissionGeneration: input.verifiedPermissionGeneration,
                    createdAt: baseNow,
                    expiresAt: baseNow + 24 * 60 * 60 * 1000,
                  },
                };
              };
            }
            if (prop === 'releaseConcurrencyLease') {
              return async () => {
                ledgerCalls.push(prop);
                return { outcomeRecorded: true, live: true };
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      },
    } as typeof env.TOKEN_LEDGER_DO,
  };
  return {
    testEnv,
    ledgerCalls,
    setCombinedOutcome: (outcome: 'acquired' | 'rate_limited') => {
      combinedOutcome = outcome;
    },
  };
}

describe('internal-read-proxy HTTP handler', () => {
  it('mints, queries with live feed+eligibility checks, blocks stale generation/revoked account, and revokes', async () => {
    const authDeps = fakeAuthDeps();
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 4,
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
      { authDeps: () => withMintBinding(authDeps, { service: 'db' }), executeQuery }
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
          sid: '00000000-0000-4000-8000-000000000003',
          jti: '00000000-0000-4000-8000-000000000004',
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

  it('passes real @kilocode/verify checkBrowserSession and durably persists feed subject_revoked past feed expiry', async () => {
    const b64url = (bytes: Uint8Array): string =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');

    const keyPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey;
    const feedKid = 'uts-feed-test-key';
    const tokenKid = `uts-token-00-${'A'.repeat(43)}`;
    const jwksBody = {
      keys: [
        { kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid: feedKid, alg: 'EdDSA', use: 'sig' },
        { kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid: tokenKid, alg: 'EdDSA', use: 'sig' },
      ],
    };
    let revokedBefore: Record<string, number> = {};
    let feedIat = Math.floor(Date.now() / 1000) - 3;
    const signFeed = async () => {
      const listBytes = new TextEncoder().encode(
        JSON.stringify({
          revoked_before: revokedBefore,
          revoked_sids: [],
          revoked_kids: [],
          revoked_pat_ids: [],
          blocked_accounts: [],
        })
      );
      const hashBuf = await crypto.subtle.digest('SHA-256', listBytes);
      const listHash = b64url(new Uint8Array(hashBuf));
      const headerB64 = b64url(
        new TextEncoder().encode(
          JSON.stringify({ alg: 'EdDSA', kid: feedKid, typ: 'kilo-feed-head+jwt' })
        )
      );
      const payloadB64 = b64url(
        new TextEncoder().encode(JSON.stringify({ iat: feedIat, list_hash: listHash }))
      );
      const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: 'Ed25519' }, keyPair.privateKey, signingInput)
      );
      return { head: `${headerB64}.${payloadB64}.${b64url(sig)}`, listBytes };
    };

    const realVerifier = createVerifier({
      uts: {
        issuer: 'http://localhost:8826',
        jwks: async () => ({ body: jwksBody, age: 0, oldestAge: 0 }),
        revocation: {
          head: async () => (await signFeed()).head,
          list: async () => new Uint8Array((await signFeed()).listBytes),
          lists: async hashes => {
            const feed = await signFeed();
            return hashes.map(() => new Uint8Array(feed.listBytes));
          },
        },
        scopeRegistry: () => null,
      },
      audience: 'internal-read-proxy',
      environment: 'development',
    });

    const baseAuth = fakeAuthDeps();
    vi.mocked(baseAuth.verifier.verify).mockImplementation(async (_input, route) => {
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
            jti: 'jti-sts-real',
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
          subject: 'admin-real',
          clientId: 'kilo-web',
          org: null,
          sessionId: 'sid-real',
          actor: null,
        },
        claims: {
          iss: 'http://localhost:8826',
          sub: 'admin-real',
          aud: 'internal-read-proxy',
          scope: 'internal-read-proxy:staff.manage',
          client_id: 'kilo-web',
          sid: '00000000-0000-4000-8000-000000000005',
          jti: '00000000-0000-4000-8000-000000000006',
          iat: now,
          exp: now + 300,
          env: 'development' as const,
          auth_time: now - 30,
          amr: ['passkey'],
        },
      };
    });
    const realSessionAuthDeps: AuthDeps = {
      verifier: {
        ...baseAuth.verifier,
        checkBrowserSession: (
          record: Parameters<AuthDeps['verifier']['checkBrowserSession']>[0],
          ctx: Parameters<AuthDeps['verifier']['checkBrowserSession']>[1]
        ) => realVerifier.checkBrowserSession(record, ctx),
      } as unknown as AuthDeps['verifier'],
      checkWebEligibility: vi.fn(async () => ({
        ok: true as const,
        response: { status: 'eligible' as const, permissionGeneration: 1 },
      })),
    };

    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 2,
    }));

    // Mint token
    const mintCtx = createExecutionContext();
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
          name: 'Real verifier token',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      mintCtx,
      { authDeps: () => withMintBinding(realSessionAuthDeps, { service: 'db' }) }
    );
    await waitOnExecutionContext(mintCtx);
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as {
      status: 'minted';
      token: string;
      summary: { tokenId: string; createdAt: string };
    };

    // 1. Active token passes REAL checkBrowserSession (lowercase UUID sid accepted, zero invalid_session_record).
    const q1Ctx = createExecutionContext();
    const q1Res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      q1Ctx,
      { authDeps: () => realSessionAuthDeps, executeQuery }
    );
    await waitOnExecutionContext(q1Ctx);
    expect(q1Res.status).toBe(200);
    expect(
      await realVerifier.checkBrowserSession(
        {
          sub: 'admin-real',
          sid: minted.summary.tokenId,
          issuedAt: Math.floor(Date.parse(minted.summary.createdAt) / 1000),
        },
        { waitUntil: p => q1Ctx.waitUntil(p), feed: 'held-only' }
      )
    ).toEqual({ ok: true, feedHeadAt: feedIat * 1000 });

    // 2a. Cutoff strictly BEFORE token creation still allows the token (pins issuedAt > revoked_before).
    feedIat += 1;
    revokedBefore = { 'admin-real': Math.floor(Date.now() / 1000) - 60 };
    const q1bCtx = createExecutionContext();
    const q1bRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      q1bCtx,
      { authDeps: () => realSessionAuthDeps, executeQuery }
    );
    await waitOnExecutionContext(q1bCtx);
    expect(q1bRes.status).toBe(200);

    // 2b. Cutoff at-or-after token creation (`now`) denies with 403 revoked_session without corrupting
    //     Web's permissionGeneration floor.
    feedIat += 1;
    revokedBefore = { 'admin-real': Math.floor(Date.now() / 1000) };
    const q2Ctx = createExecutionContext();
    const q2Res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      q2Ctx,
      { authDeps: () => realSessionAuthDeps, executeQuery }
    );
    await waitOnExecutionContext(q2Ctx);
    expect(q2Res.status).toBe(403);
    expect(await q2Res.json()).toEqual({ status: 'forbidden', reason: 'revoked_session' });

    // 3. Even after the 70-minute UTS feed expires and Web permissionGeneration stays unchanged,
    //    the revoked token stays permanently rejected (401 unauthorized) in TokenLedgerDO!
    feedIat += 1;
    revokedBefore = {};
    const q3Ctx = createExecutionContext();
    const q3Res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      q3Ctx,
      { authDeps: () => realSessionAuthDeps, executeQuery }
    );
    await waitOnExecutionContext(q3Ctx);
    expect(q3Res.status).toBe(401);
    expect(await q3Res.json()).toEqual({ status: 'unauthorized' });
  });

  it('bounds in-flight concurrency per subject to 2 overlapping queries and releases on completion', async () => {
    const authDeps = fakeAuthDeps();
    vi.mocked(authDeps.verifier.verify).mockImplementation(async (_input, route) => {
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
            jti: 'jti-sts-conc',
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
          subject: 'admin-conc',
          clientId: 'kilo-web',
          org: null,
          sessionId: 'sid-conc',
          actor: null,
        },
        claims: {
          iss: 'http://localhost:8826',
          sub: 'admin-conc',
          aud: 'internal-read-proxy',
          scope: 'internal-read-proxy:staff.manage',
          client_id: 'kilo-web',
          sid: '00000000-0000-4000-8000-000000000007',
          jti: '00000000-0000-4000-8000-000000000008',
          iat: now,
          exp: now + 300,
          env: 'development' as const,
          auth_time: now - 30,
          amr: ['passkey'],
        },
      };
    });
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };

    const mintCtx = createExecutionContext();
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
          name: 'Conc test',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      mintCtx,
      { authDeps: () => withMintBinding(authDeps, { service: 'db' }) }
    );
    await waitOnExecutionContext(mintCtx);
    const minted = (await mintRes.json()) as { token: string };

    const resolvers: Array<() => void> = [];
    const waiters: Array<() => void> = [];
    const waitForEnteredCount = (count: number) =>
      resolvers.length >= count
        ? Promise.resolve()
        : new Promise<void>(resolve => {
            const check = () => {
              if (resolvers.length >= count) resolve();
              else waiters.push(check);
            };
            waiters.push(check);
          });

    const slowExecute = vi.fn(
      () =>
        new Promise<{
          status: 'ok';
          columns: Array<{ name: string; dataTypeId: number }>;
          rows: unknown[][];
          rowCount: number;
          truncated: boolean;
          durationMs: number;
        }>(resolve => {
          resolvers.push(() =>
            resolve({
              status: 'ok',
              columns: [{ name: 'n', dataTypeId: 23 }],
              rows: [[1]],
              rowCount: 1,
              truncated: false,
              durationMs: 5,
            })
          );
          const pending = waiters.splice(0);
          for (const notify of pending) notify();
        })
    );

    const makeQuery = () => {
      const ctx = createExecutionContext();
      return handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery: slowExecute }
      ).then(async r => {
        await waitOnExecutionContext(ctx);
        return r;
      });
    };

    // Start 2 overlapping queries -> both enter slowExecute.
    const p1 = makeQuery();
    const p2 = makeQuery();
    await waitForEnteredCount(2);

    // 3rd simultaneous query for the same subject is rejected immediately with 429.
    const r3 = await makeQuery();
    expect(r3.status).toBe(429);

    // Release both in-flight queries -> next query succeeds (200).
    resolvers[0]?.();
    expect((await p1).status).toBe(200);
    resolvers[1]?.();
    expect((await p2).status).toBe(200);

    const p4 = makeQuery();
    await waitForEnteredCount(3);
    resolvers[2]?.();
    expect((await p4).status).toBe(200);
  });

  it('permanently revokes active tokens during UTS feed sweep so tokens cannot resurrect after feed expiry', async () => {
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 2,
    }));
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const healthyDeps = fakeAuthDeps();

    // Mint a fresh token.
    const ctxMint = createExecutionContext();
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
          name: 'Sweep Test',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      ctxMint,
      { authDeps: () => withMintBinding(healthyDeps, { service: 'db' }), executeQuery }
    );
    await waitOnExecutionContext(ctxMint);
    expect(mintRes.status).toBe(201);
    const { token } = (await mintRes.json()) as { token: string };

    // Transient feed outage (503) during sweep does NOT revoke the token.
    const outageDeps = fakeAuthDeps();
    vi.mocked(outageDeps.verifier.checkBrowserSession).mockResolvedValueOnce({
      ok: false,
      status: 503,
      reason: 'revocation_unavailable',
      retryAfterSeconds: 10,
    });
    const outageSweep = await sweepActiveTokensAgainstUtsFeed(testEnv, {
      authDeps: () => outageDeps,
    });
    expect(outageSweep.revoked).toBe(0);

    // UTS feed reports subject revoked_before cutoff -> sweep permanently revokes token in TokenLedgerDO.
    const revokedDeps = fakeAuthDeps();
    vi.mocked(revokedDeps.verifier.checkBrowserSession).mockResolvedValue({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    const sweepResult = await sweepActiveTokensAgainstUtsFeed(testEnv, {
      authDeps: () => revokedDeps,
    });
    expect(sweepResult.revoked).toBeGreaterThanOrEqual(1);

    // Simulate 70-minute UTS feed expiry (feed now returns ok: true again) -> token stays permanently dead (401).
    const ctxAfter = createExecutionContext();
    const afterRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctxAfter,
      { authDeps: () => healthyDeps, executeQuery }
    );
    await waitOnExecutionContext(ctxAfter);
    expect(afterRes.status).toBe(401);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('fails closed after a >60m feed coverage gap so aged-out UTS cutoffs cannot resurrect dormant tokens, while keeping swept tokens alive and ignoring stale account_blocked in sweep', async () => {
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 2,
    }));
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const healthyDeps = fakeAuthDeps();
    const mintOne = async (name: string) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer fake-sts',
            [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ service: 'db', name, ttlDays: 7, permissionGeneration: 1 }),
        }),
        testEnv,
        ctx,
        { authDeps: () => withMintBinding(healthyDeps, { service: 'db' }), executeQuery }
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(201);
      return ((await res.json()) as { token: string }).token;
    };

    const baseNow = Date.now();
    const dormantToken = await mintOne('Dormant Gap Token');
    const keptAliveToken = await mintOne('Kept Alive Token');

    // Stale `account_blocked` snapshot during sweep must NOT permanently destroy fresh tokens.
    const staleBlockDeps = fakeAuthDeps();
    vi.mocked(staleBlockDeps.verifier.checkBrowserSession).mockResolvedValue({
      ok: false,
      status: 401,
      reason: 'account_blocked',
    });
    const staleSweep = await sweepActiveTokensAgainstUtsFeed(testEnv, {
      authDeps: () => staleBlockDeps,
      nowMs: () => baseNow + 10 * 60 * 1000,
    });
    expect(staleSweep.revoked).toBe(0);

    // Advance keptAliveToken's feed coverage at T+35m via a normal live query (within 60m gap).
    const ctxMid = createExecutionContext();
    const midRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${keptAliveToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctxMid,
      { authDeps: () => healthyDeps, executeQuery, nowMs: () => baseNow + 35 * 60 * 1000 }
    );
    await waitOnExecutionContext(ctxMid);
    expect(midRes.status).toBe(200);

    // At T+71m (past UTS's 70m cutoff retention): dormantToken missed >60m of feed checks ->
    // fails closed with 401 even though the feed now returns ok: true!
    const ctxGap = createExecutionContext();
    const gapRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${dormantToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctxGap,
      { authDeps: () => healthyDeps, executeQuery, nowMs: () => baseNow + 71 * 60 * 1000 }
    );
    await waitOnExecutionContext(ctxGap);
    expect(gapRes.status).toBe(401);

    // Meanwhile keptAliveToken (verified at T+35m, gap=36m <= 60m) stays healthy at T+71m!
    const ctxAlive = createExecutionContext();
    const aliveRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${keptAliveToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctxAlive,
      { authDeps: () => healthyDeps, executeQuery, nowMs: () => baseNow + 71 * 60 * 1000 }
    );
    await waitOnExecutionContext(ctxAlive);
    expect(aliveRes.status).toBe(200);
  });

  it('denies a token revoked between initial auth and admission without leaking a concurrency slot', async () => {
    let mintedTokenId = '';
    const ledgerStubDb = env.TOKEN_LEDGER_DO.get(
      env.TOKEN_LEDGER_DO.idFromName('development:ledger:db')
    );
    const revokingAuth = fakeAuthDeps({
      checkWebEligibility: vi.fn(async (): Promise<WebEligibilityResult> => {
        // Revoke after authenticateAndConsumeRate but before admitExecution runs.
        if (mintedTokenId !== '') {
          await ledgerStubDb.revoke({
            subject: 'admin-1',
            tokenId: mintedTokenId,
            service: 'db',
          });
        }
        return { ok: true, response: { status: 'eligible', permissionGeneration: 1 } };
      }),
    });
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 4,
    }));
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const mintToken = async () => {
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
            name: 'Race test',
            ttlDays: 7,
            permissionGeneration: 1,
          }),
        }),
        testEnv,
        ctx,
        { authDeps: () => withMintBinding(revokingAuth, { service: 'db' }), executeQuery }
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(201);
      return (await res.json()) as { token: string; summary: { tokenId: string } };
    };
    const minted = await mintToken();
    mintedTokenId = minted.summary.tokenId;

    const ctx = createExecutionContext();
    const res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx,
      { authDeps: () => revokingAuth, executeQuery }
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
    expect(executeQuery).not.toHaveBeenCalled();
    expect(
      await runInDurableObject(ledgerStubDb, (_inst, state) =>
        state.storage.kv.get<Record<string, number>>('inflight:admin-1')
      )
    ).toBeUndefined();

    // No slot leaked: a fresh token for the same subject queries successfully.
    mintedTokenId = '';
    const minted2 = await mintToken();
    const ctx2 = createExecutionContext();
    const res2 = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted2.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx2,
      { authDeps: () => revokingAuth, executeQuery }
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(200);
    expect(executeQuery).toHaveBeenCalledTimes(1);
  });

  it('encodes the DB result once and emits the encoded body directly', async () => {
    const authDeps = fakeAuthDeps({}, 'admin-attempt');
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 4,
    }));
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const mintCtx = createExecutionContext();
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
          name: 'Attempt test',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      mintCtx,
      { authDeps: () => withMintBinding(authDeps, { service: 'db' }), executeQuery }
    );
    await waitOnExecutionContext(mintCtx);
    const minted = (await mintRes.json()) as { token: string; summary: { tokenId: string } };

    const ctx = createExecutionContext();
    const res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    // The route encodes the result exactly once; the handler emits those bytes unchanged.
    expect(await res.text()).toBe(
      JSON.stringify({
        status: 'ok',
        columns: [{ name: 'n', dataTypeId: 23 }],
        rows: [[1]],
        rowCount: 1,
        truncated: false,
        durationMs: 4,
      })
    );
  });

  it('verifyQueryAuthority overlaps feed and eligibility, aborts eligibility on feed denial, and keeps feed precedence', async () => {
    const waitUntil = (_promise: Promise<unknown>): void => {};
    const input = {
      subject: 'admin-1',
      tokenId: '22222222-2222-4222-8222-222222222222',
      permissionGeneration: 1,
      createdAtMs: Date.now(),
    };

    // Overlap, driven by deferred gates (no wall-clock waits): eligibility starts while the
    // feed check is still pending on its gate.
    let feedResolved = false;
    let eligibilityStartedBeforeFeedResolved = false;
    const overlapFeedGate = Promise.withResolvers<void>();
    const overlapDeps = fakeAuthDeps({
      checkWebEligibility: vi.fn(async () => {
        eligibilityStartedBeforeFeedResolved = !feedResolved;
        return {
          ok: true as const,
          response: { status: 'eligible' as const, permissionGeneration: 1 },
        };
      }),
    });
    vi.mocked(overlapDeps.verifier.checkBrowserSession).mockImplementation(async () => {
      await overlapFeedGate.promise;
      feedResolved = true;
      return { ok: true as const };
    });
    const overlapPending = verifyQueryAuthority(input, overlapDeps, waitUntil);
    expect(eligibilityStartedBeforeFeedResolved).toBe(true);
    expect(feedResolved).toBe(false);
    overlapFeedGate.resolve();
    const overlapResult = await overlapPending;
    expect(overlapResult.ok).toBe(true);

    // Feed denial takes precedence and aborts the in-flight eligibility fetch immediately.
    let aborted = false;
    const denyFeedGate = Promise.withResolvers<void>();
    const denyDeps = fakeAuthDeps({
      checkWebEligibility: vi.fn(
        async (_subject: string, _waitUntil: typeof waitUntil, signal?: AbortSignal) => {
          const deferred = Promise.withResolvers<WebEligibilityResult>();
          signal?.addEventListener('abort', () => {
            aborted = true;
            deferred.resolve({ ok: false, retryAfterSeconds: 10 });
          });
          return await deferred.promise;
        }
      ),
    });
    vi.mocked(denyDeps.verifier.checkBrowserSession).mockImplementation(async () => {
      await denyFeedGate.promise;
      return { ok: false, status: 401, reason: 'revoked_session' };
    });
    const denyPending = verifyQueryAuthority(input, denyDeps, waitUntil);
    denyFeedGate.resolve();
    const denyResult = await denyPending;
    expect(denyResult).toEqual({ ok: false, kind: 'forbidden', reason: 'revoked_session' });
    expect(aborted).toBe(true);
  });

  it('builds STS JWKS URL without duplicating /.well-known/jwks.json and refuses AuditDO shard mismatch', async () => {
    const fetchedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      return Response.json({ keys: [] });
    }) as typeof fetch;
    try {
      const fakeFeed = {
        getJwks: vi.fn(async () => ({ body: '{"keys":[]}', status: 200 })),
        getRevocations: vi.fn(async () => ({ body: '{"events":[]}', status: 200 })),
        getBootstrap: vi.fn(async () => ({ body: '{}', status: 200 })),
      };
      const testEnv = {
        ...env,
        STS_ISSUER: 'https://sts.test',
        UTS_FEED: fakeFeed as unknown as NonNullable<typeof env.UTS_FEED>,
      };
      const verifier = createProxyVerifier(testEnv, readConfig(testEnv));
      expect(verifier).not.toBeNull();
      const b64u = (obj: unknown) =>
        btoa(JSON.stringify(obj)).replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
      const now = Math.floor(Date.now() / 1000);
      const fakeJwt = `${b64u({ alg: 'EdDSA', kid: 'k1', typ: 'at+jwt' })}.${b64u({
        iss: 'https://sts.test',
        aud: 'internal-read-proxy',
        sub: 'service:web',
        client_id: 'web',
        jti: 'jti-1',
        env: 'development',
        scope: 'internal-read-proxy:tokens.manage',
        iat: now,
        exp: now + 300,
      })}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
      await verifier!.verify(
        `Bearer ${fakeJwt}`,
        { issuer: 'sts', scope: 'internal-read-proxy:tokens.manage' },
        { waitUntil: () => undefined }
      );
      expect(fetchedUrls).toContain('https://sts.test/.well-known/jwks.json');
      expect(fetchedUrls.some(u => u.includes('.well-known/jwks.json/.well-known/jwks.json'))).toBe(
        false
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    const config = readConfig(env);
    const stub = auditShardStub(env, config, 0);
    const baseEvent = {
      specversion: '1.0' as const,
      id: crypto.randomUUID(),
      source: 'kilo:internal-read-proxy:development',
      type: 'ai.kilo.internal_read_proxy.query.denied' as const,
      time: new Date().toISOString(),
      datacontenttype: 'application/json' as const,
      data: {
        classUid: 6003,
        activityId: 1,
        outcome: 'denied' as const,
        actor: { kind: 'user' as const, id: 'admin-1' },
        attributes: {
          service: 'db',
          tokenId: crypto.randomUUID(),
          operation: 'query',
          reason: 'shard_test',
        },
      },
    };
    await runInDurableObject(stub, async instance => {
      await instance.record(0, baseEvent);
      await expect(instance.record(1, { ...baseEvent, id: crypto.randomUUID() })).rejects.toThrow(
        'audit shard mismatch'
      );
    });
  });

  it('allows self-serve admins without a hardcoded staff list, fast-fails missing bearer headers, and enforces rate limiting', async () => {
    const ctx1 = createExecutionContext();
    const allowed = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ service: 'db', name: 'Self-serve admin', permissionGeneration: 1 }),
      }),
      env,
      ctx1,
      {
        authDeps: () =>
          withMintBinding(fakeAuthDeps({}, 'self-serve-admin-not-in-wrangler-list'), {
            service: 'db',
          }),
      }
    );
    await waitOnExecutionContext(ctx1);
    expect(allowed.status).toBe(201);

    const ineligibleCtx = createExecutionContext();
    const ineligible = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ service: 'db', name: 'Ineligible', permissionGeneration: 1 }),
      }),
      env,
      ineligibleCtx,
      {
        authDeps: () =>
          withMintBinding(
            fakeAuthDeps(
              {
                checkWebEligibility: vi.fn(async () => ({
                  ok: true as const,
                  response: { status: 'denied' as const, reason: 'permission_missing' as const },
                })),
              },
              'ineligible-user'
            ),
            { service: 'db' }
          ),
      }
    );
    await waitOnExecutionContext(ineligibleCtx);
    expect(ineligible.status).toBe(403);
    expect(await ineligible.json()).toEqual({
      status: 'forbidden',
      reason: 'permission_missing',
    });

    const staleGenCtx = createExecutionContext();
    const staleGen = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ service: 'db', name: 'Stale gen', permissionGeneration: 1 }),
      }),
      env,
      staleGenCtx,
      {
        authDeps: () =>
          withMintBinding(
            fakeAuthDeps(
              {
                checkWebEligibility: vi.fn(async () => ({
                  ok: true as const,
                  response: { status: 'eligible' as const, permissionGeneration: 2 },
                })),
              },
              'stale-gen-user'
            ),
            { service: 'db' }
          ),
      }
    );
    await waitOnExecutionContext(staleGenCtx);
    expect(staleGen.status).toBe(403);
    expect(await staleGen.json()).toEqual({
      status: 'forbidden',
      reason: 'stale_permission_generation',
    });

    const ledgerRows = await runInDurableObject(
      tokenLedgerStub(env, readConfig(env), 'db'),
      (_inst, state) =>
        state.storage.sql.exec<{ event: string }>('SELECT event FROM audit_event').toArray()
    );
    const ledgerEvents = ledgerRows.map(row => AuditEventSchema.parse(JSON.parse(row.event)));
    expect(
      ledgerEvents.some(
        e =>
          e.type === 'ai.kilo.internal_read_proxy.token.denied' &&
          e.data.actor.id === 'ineligible-user' &&
          e.data.attributes.reason === 'permission_missing'
      )
    ).toBe(true);
    expect(
      ledgerEvents.some(
        e =>
          e.type === 'ai.kilo.internal_read_proxy.token.denied' &&
          e.data.actor.id === 'stale-gen-user' &&
          e.data.attributes.reason === 'stale_permission_generation'
      )
    ).toBe(true);

    const unavailableCtx = createExecutionContext();

    const unavailable = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ service: 'db', name: 'Unavailable', permissionGeneration: 1 }),
      }),
      env,
      unavailableCtx,
      {
        authDeps: () =>
          withMintBinding(
            fakeAuthDeps(
              {
                checkWebEligibility: vi.fn(async () => ({
                  ok: false as const,
                  retryAfterSeconds: 12,
                })),
              },
              'unavailable-elig-user'
            ),
            { service: 'db' }
          ),
      }
    );
    await waitOnExecutionContext(unavailableCtx);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 12 });

    const neverEndingBody = new ReadableStream({
      start() {
        // intentionally never closed
      },
    });
    const ctx2 = createExecutionContext();
    const fastDenied = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: neverEndingBody,
      }),
      env,
      ctx2,
      { authDeps: () => fakeAuthDeps() }
    );
    await waitOnExecutionContext(ctx2);
    expect(fastDenied.status).toBe(401);

    const rateLimitedEnv = {
      ...env,
      REQUEST_RATE_LIMITER: {
        limit: vi.fn(async () => ({ success: false })),
      },
    };
    const ctx3 = createExecutionContext();
    const limited = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'cf-connecting-ip': '203.0.113.10',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ service: 'db', name: 'Limited', permissionGeneration: 1 }),
      }),
      rateLimitedEnv,
      ctx3,
      { authDeps: () => fakeAuthDeps() }
    );
    await waitOnExecutionContext(ctx3);
    expect(limited.status).toBe(503);
    expect(await limited.json()).toEqual({ status: 'unavailable', retryAfterSeconds: 10 });
  });

  it('keys the request limiter by edge IP and never by a service-binding header', async () => {
    const limit = vi.fn(async (_options: { key: string }) => ({ success: false }));
    const send = async (ip: string, cf?: RequestInit['cf']) => {
      const ctx = createExecutionContext();
      await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { 'cf-connecting-ip': ip },
          ...(cf === undefined ? {} : { cf }),
        }),
        { ...env, REQUEST_RATE_LIMITER: { limit } },
        ctx,
        { authDeps: () => fakeAuthDeps() }
      );
      await waitOnExecutionContext(ctx);
    };
    await send('203.0.113.10');
    await send('203.0.113.11');
    await send('203.0.113.10', { colo: 'FRA' });
    expect(limit.mock.calls.map(([{ key }]) => key)).toEqual([
      'irp:internal',
      'irp:internal',
      'irp:203.0.113.10',
    ]);
  });

  it('withholds a finished result when admin permission is withdrawn while the query runs', async () => {
    const subject = 'admin-midflight-demotion';
    let permissionGeneration = 1;
    const authDeps = fakeAuthDeps(
      {
        checkWebEligibility: vi.fn(async () => ({
          ok: true as const,
          response: { status: 'eligible' as const, permissionGeneration },
        })),
      },
      subject
    );
    const minted = await tokenLedgerStub(env, readConfig(env), 'db').mint({
      subject,
      service: 'db',
      name: 'Midflight demotion',
      ttlDays: 1,
      permissionGeneration: 1,
    });
    if (minted.status !== 'minted') throw new Error('expected minted token');
    const executeQuery = vi.fn(async () => {
      permissionGeneration = 2;
      return {
        status: 'ok' as const,
        columns: [{ name: 'n', dataTypeId: 23 }],
        rows: [['private-row']],
        rowCount: 1,
        truncated: false,
        durationMs: 1,
      };
    });
    const ctx = createExecutionContext();
    const response = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      {
        ...env,
        DB_REPLICA: {
          connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
        } as Hyperdrive,
      },
      ctx,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx);
    expect(executeQuery).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      status: 'forbidden',
      reason: 'stale_permission_generation',
    });
  });

  it('aborts query dispatch when token is revoked between admission and execution', async () => {
    const authDeps = fakeAuthDeps({}, 'admin-dispatch-revoke');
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
          name: 'Mid-connect revoke',
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      ctx1,
      { authDeps: () => withMintBinding(authDeps, { service: 'db' }) }
    );
    await waitOnExecutionContext(ctx1);
    const minted = (await mintRes.json()) as {
      status: string;
      token: string;
      summary: { tokenId: string };
    };
    expect(minted.status).toBe('minted');

    const executeQuery = vi.fn();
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
      {
        ...testEnv,
        TOKEN_LEDGER_DO: {
          ...testEnv.TOKEN_LEDGER_DO,
          idFromName: testEnv.TOKEN_LEDGER_DO.idFromName.bind(testEnv.TOKEN_LEDGER_DO),
          get: (id: DurableObjectId) => {
            const real = testEnv.TOKEN_LEDGER_DO.get(id);
            return new Proxy(real, {
              get(target, prop, receiver) {
                if (prop === 'admitExecution') {
                  return async (input: Parameters<typeof real.admitExecution>[0]) => {
                    // Revoke immediately before the final atomic admission/dispatch transaction.
                    await target.revoke({
                      subject: 'admin-dispatch-revoke',
                      tokenId: minted.summary.tokenId,
                      service: 'db',
                    });
                    return await target.admitExecution(input);
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          },
        } as typeof testEnv.TOKEN_LEDGER_DO,
      },
      ctx2,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx2);
    expect(qRes.status).toBe(401);
    expect(executeQuery).not.toHaveBeenCalled();
    // The admitted event commits only with a successful confirmation, so none was written.
    const ledgerRows = await runInDurableObject(
      tokenLedgerStub(env, readConfig(env), 'db'),
      (_inst, state) =>
        state.storage.sql.exec<{ event: string }>('SELECT event FROM audit_event').toArray()
    );
    const admitted = ledgerRows
      .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
      .filter(
        event =>
          event.type === 'ai.kilo.internal_read_proxy.query.admitted' &&
          event.data.attributes.tokenId === minted.summary.tokenId
      );
    expect(admitted).toEqual([]);
  });

  it('records query.failed and never dispatches when atomic admission does not acknowledge the audit', async () => {
    const authDeps = fakeAuthDeps({}, 'admin-missing-admitted-audit');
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
          name: 'Missing admitted audit',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      ctx1,
      { authDeps: () => withMintBinding(authDeps, { service: 'db' }) }
    );
    await waitOnExecutionContext(ctx1);
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as {
      status: 'minted';
      token: string;
      summary: { tokenId: string };
    };

    const recordedTypes: string[] = [];
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'x', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const ctx2 = createExecutionContext();
    const qRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${minted.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sql: 'SELECT 1', maxRows: 10, timeoutMs: 5_000 }),
      }),
      {
        ...testEnv,
        AUDIT_DO: {
          ...testEnv.AUDIT_DO,
          idFromName: (name: string) => testEnv.AUDIT_DO.idFromName(name),
          get: (id: DurableObjectId) => {
            const real = testEnv.AUDIT_DO.get(id);
            return new Proxy(real, {
              get(target, prop, receiver) {
                if (prop === 'record') {
                  return async (shard: 0 | 1 | 2 | 3, event: Parameters<typeof real.record>[1]) => {
                    const out = await target.record(shard, event);
                    recordedTypes.push(event.type);
                    return out;
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          },
        } as typeof testEnv.AUDIT_DO,
        TOKEN_LEDGER_DO: {
          ...testEnv.TOKEN_LEDGER_DO,
          idFromName: (name: string) => testEnv.TOKEN_LEDGER_DO.idFromName(name),
          get: (id: DurableObjectId) => {
            const real = testEnv.TOKEN_LEDGER_DO.get(id);
            return new Proxy(real, {
              get(target, prop, receiver) {
                if (prop === 'admitExecution') {
                  return async (input: Parameters<typeof real.admitExecution>[0]) => {
                    const { admittedEvent: _ignored, ...inputWithoutAudit } = input;
                    return await target.admitExecution(inputWithoutAudit);
                  };
                }
                if (prop === 'releaseConcurrencyLease') {
                  return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                    await target.releaseConcurrencyLease({
                      subject: input.subject,
                      leaseId: input.leaseId,
                    });
                    return { outcomeRecorded: false };
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          },
        } as typeof testEnv.TOKEN_LEDGER_DO,
      },
      ctx2,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx2);
    expect(qRes.status).toBe(503);
    expect(executeQuery).not.toHaveBeenCalled();
    // The test ledger declined to persist either event. Only the failure reaches the audit DO.
    expect(recordedTypes).toEqual(['ai.kilo.internal_read_proxy.query.failed']);
    const ledgerRows = await runInDurableObject(
      tokenLedgerStub(env, readConfig(env), 'db'),
      (_inst, state) =>
        state.storage.sql.exec<{ event: string }>('SELECT event FROM audit_event').toArray()
    );
    const admitted = ledgerRows
      .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
      .filter(
        event =>
          event.type === 'ai.kilo.internal_read_proxy.query.admitted' &&
          event.data.attributes.tokenId === minted.summary.tokenId
      );
    expect(admitted).toEqual([]);
  });

  it('createProxyVerifier fetches STS JWKS from <stsIssuer>/.well-known/jwks.json without doubling JWKS_PATH', async () => {
    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      return new Response(JSON.stringify({ keys: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      const fakeFeed = {} as NonNullable<Env['UTS_FEED']>;
      const verifier = createProxyVerifier(
        { ...env, UTS_FEED: fakeFeed },
        {
          environment: 'production',
          stsIssuer: 'https://sts.kilo-sts.dev',
          webOrigin: 'https://app.kilo.ai',
          doJurisdiction: 'eu',
        }
      );
      expect(verifier).not.toBeNull();
      const b64u = (obj: unknown) =>
        btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const now = Math.floor(Date.now() / 1000);
      const token = `${b64u({ alg: 'EdDSA', typ: 'at+jwt', kid: 'sts-test-kid' })}.${b64u({
        iss: 'https://sts.kilo-sts.dev',
        sub: 'workload:web',
        aud: INTERNAL_READ_PROXY_AUDIENCE,
        scope: STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope,
        jti: '11111111-1111-4111-8111-111111111111',
        iat: now,
        exp: now + 60,
      })}.${'A'.repeat(86)}`;
      const ctx = createExecutionContext();
      await verifier!.verify(
        `Bearer ${token}`,
        { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope },
        { waitUntil: p => ctx.waitUntil(p) }
      );
      await waitOnExecutionContext(ctx);
      expect(requestedUrls).toEqual(['https://sts.kilo-sts.dev/.well-known/jwks.json']);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses 2 ledger RPCs on the warm path and commits both admitted and executed audits', async () => {
    const authDeps = fakeAuthDeps({}, 'admin-warm-2rpc');
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const ctxMint = createExecutionContext();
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
          name: 'Warm2Rpc',
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      ctxMint,
      { authDeps: () => withMintBinding(authDeps, { service: 'db' }) }
    );
    await waitOnExecutionContext(ctxMint);
    const minted = (await mintRes.json()) as {
      status: 'minted';
      token: string;
      summary: { tokenId: string };
    };

    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 2,
    }));

    const ledgerCalls: string[] = [];
    const auditDoCalls: string[] = [];
    const countedEnv = {
      ...testEnv,
      AUDIT_DO: {
        ...testEnv.AUDIT_DO,
        idFromName: (name: string) => testEnv.AUDIT_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = testEnv.AUDIT_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'record') {
                return async (...args: Parameters<typeof real.record>) => {
                  auditDoCalls.push('record');
                  return await target.record(...args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof testEnv.AUDIT_DO,
      TOKEN_LEDGER_DO: {
        ...testEnv.TOKEN_LEDGER_DO,
        idFromName: (name: string) => testEnv.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = testEnv.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'admitExecution') {
                return async (input: Parameters<typeof real.admitExecution>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.admitExecution(input);
                };
              }
              if (prop === 'authenticateAdmitAndConfirm') {
                return async (input: Parameters<typeof real.authenticateAdmitAndConfirm>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAdmitAndConfirm(input);
                };
              }
              if (prop === 'releaseConcurrencyLease') {
                return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.releaseConcurrencyLease(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof testEnv.TOKEN_LEDGER_DO,
    };

    // Cold cache miss: authenticate, admit, and release (3 RPCs).
    const ctx1 = createExecutionContext();
    const res1 = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      countedEnv,
      ctx1,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(200);
    expect(ledgerCalls).toEqual([
      'authenticateAndConsumeRate',
      'admitExecution',
      'releaseConcurrencyLease',
    ]);
    expect(auditDoCalls).toEqual([]);

    // Query 2 (warm cache hit): authenticateAdmitAndConfirm + releaseConcurrencyLease (2 RPCs total, 0 AuditDO).
    ledgerCalls.length = 0;
    const ctx2 = createExecutionContext();
    const res2 = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      countedEnv,
      ctx2,
      { authDeps: () => authDeps, executeQuery }
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(200);
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);
    expect(auditDoCalls).toEqual([]);

    // Both admitted and executed events for both queries are durably committed on the ledger outbox.
    const ledgerRows = await runInDurableObject(
      tokenLedgerStub(env, readConfig(env), 'db'),
      (_inst, state) =>
        state.storage.sql.exec<{ event: string }>('SELECT event FROM audit_event').toArray()
    );
    const forToken = ledgerRows
      .map(row => AuditEventSchema.parse(JSON.parse(row.event)))
      .filter(event => event.data.attributes.tokenId === minted.summary.tokenId)
      .map(event => event.type);
    expect(forToken.filter(t => t === 'ai.kilo.internal_read_proxy.query.admitted')).toHaveLength(
      2
    );
    expect(forToken.filter(t => t === 'ai.kilo.internal_read_proxy.query.executed')).toHaveLength(
      2
    );
  });

  it('uses one combined admission RPC for warmed refused dispatches without an admitted audit', async () => {
    const baseNow = Date.now();
    const subject = 'admin-warm-refused';
    const authDeps = fakeAuthDeps({}, subject);
    const testEnv: Env = {
      ...env,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: {
        mintTokens: async () => {
          throw new Error('test auth must use fakeAuthDeps');
        },
        getBundle: async () => ({
          status: 'ok',
          workload: 'internal-read-proxy',
          environment: 'development',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: new Date().toISOString(),
          secrets: {
            IRP_R2_ACCESS_KEY_ID: { value: 'fake-access-id', version: 1 },
            IRP_R2_SECRET_ACCESS_KEY: { value: 'fake-signing-secret', version: 1 },
          },
          missing: [],
        }),
      },
    };
    const ctxMint = createExecutionContext();
    const mintBody = {
      service: 'r2',
      name: 'WarmRefused',
      ttlDays: 7,
      permissionGeneration: 1,
      allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [''] }],
    };
    const mintRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify(mintBody),
      }),
      testEnv,
      ctxMint,
      {
        authDeps: () =>
          withMintBindingFor(authDeps, INTERNAL_READ_PROXY_PATHS.tokensMint, mintBody),
      }
    );
    await waitOnExecutionContext(ctxMint);
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as {
      status: 'minted';
      token: string;
      summary: { tokenId: string };
    };

    const ledgerCalls: string[] = [];
    const combinedInputs: { admittedEvent?: unknown }[] = [];
    const countedEnv = {
      ...testEnv,
      TOKEN_LEDGER_DO: {
        ...testEnv.TOKEN_LEDGER_DO,
        idFromName: (name: string) => testEnv.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = testEnv.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'admitExecution') {
                return async (input: Parameters<typeof real.admitExecution>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.admitExecution(input);
                };
              }
              if (prop === 'authenticateAdmitAndConfirm') {
                return async (input: Parameters<typeof real.authenticateAdmitAndConfirm>[0]) => {
                  ledgerCalls.push(prop);
                  combinedInputs.push(input);
                  return await target.authenticateAdmitAndConfirm(input);
                };
              }
              if (prop === 'releaseConcurrencyLease') {
                return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.releaseConcurrencyLease(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof testEnv.TOKEN_LEDGER_DO,
    };
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>'
        )
    );
    const query = async (atMs: number, bucket: 'kilocode-sessions' | 'cloud-agent-runtime') => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.r2List}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ bucket }),
        }),
        countedEnv,
        ctx,
        { authDeps: () => authDeps, fetch: fetchImpl, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    // Cold request with a ready dispatch warms the immutable token metadata cache.
    const warm = await query(baseNow, 'kilocode-sessions');
    expect(warm.status).toBe(200);
    expect(ledgerCalls).toEqual([
      'authenticateAndConsumeRate',
      'admitExecution',
      'releaseConcurrencyLease',
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Warm request whose route connection is refused uses one combined admission RPC, omits the
    // admitted event, records the denial, and releases the concurrency lease.
    ledgerCalls.length = 0;
    combinedInputs.length = 0;
    const refused = await query(baseNow + 1_000, 'cloud-agent-runtime');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ status: 'forbidden', reason: 'bucket_not_allowed' });
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);
    expect(combinedInputs).toHaveLength(1);
    expect(combinedInputs[0]?.admittedEvent).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const ledgerRows = await runInDurableObject(
      tokenLedgerStub(env, readConfig(env), 'r2'),
      (_inst, state) =>
        state.storage.sql
          .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
          .toArray()
    );
    const events = ledgerRows.map(row => AuditEventSchema.parse(JSON.parse(row.event)));
    expect(
      events.filter(event => event.type === 'ai.kilo.internal_read_proxy.query.admitted')
    ).toHaveLength(1);
    const denied = events.filter(
      event =>
        event.type === 'ai.kilo.internal_read_proxy.query.denied' &&
        event.data.attributes.tokenId === minted.summary.tokenId &&
        event.data.attributes.reason === 'bucket_not_allowed'
    );
    expect(denied).toHaveLength(1);
    expect(denied[0]?.data.attributes.target).toBe('cloud-agent-runtime');

    // A revoked cached token still fails closed with 401 instead of disclosing the refusal.
    await tokenLedgerStub(env, readConfig(env), 'r2').revoke({
      subject,
      tokenId: minted.summary.tokenId,
      service: 'r2',
    });
    ledgerCalls.length = 0;
    const revoked = await query(baseNow + 2_000, 'cloud-agent-runtime');
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ status: 'unauthorized' });
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm']);
  });

  it('refreshes the feed once, then checks each token against the held subject cutoff', async () => {
    const baseNow = Date.now();
    const subject = 'admin-sweep-multi';
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const axiomLedger = tokenLedgerStub(env, readConfig(env), 'axiom');
    const oldToken = await dbLedger.mint({
      subject,
      service: 'db',
      name: 'Older',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow - 10_000,
    });
    const newToken = await axiomLedger.mint({
      subject,
      service: 'axiom',
      name: 'Newer',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow - 1_000,
    });
    expect(oldToken.status).toBe('minted');
    expect(newToken.status).toBe('minted');

    // Cutoff at baseNow - 5_000: revokes Older (created at -10s), preserves Newer (created at -1s).
    const cutoffSeconds = Math.floor((baseNow - 5_000) / 1000);
    const partialCutoffAuth = fakeAuthDeps();
    const check = vi.mocked(partialCutoffAuth.verifier.checkBrowserSession);
    check.mockImplementation(async record =>
      record.issuedAt <= cutoffSeconds
        ? { ok: false, status: 401, reason: 'revoked_session' }
        : { ok: true, feedHeadAt: baseNow }
    );

    const summary = await sweepActiveTokensAgainstUtsFeed(env, {
      authDeps: () => partialCutoffAuth,
      nowMs: () => baseNow,
    });
    expect(summary.revoked).toBeGreaterThanOrEqual(1);
    expect(check.mock.calls.filter(([, ctx]) => ctx.feed === 'refresh')).toHaveLength(1);
    expect(check.mock.calls[0]?.[1].feed).toBe('refresh');
    expect(check.mock.calls.slice(1).every(([, ctx]) => ctx.feed === 'held-only')).toBe(true);
    const dbActive = await dbLedger.listActiveTokensForRevocationSweep({ nowMs: baseNow });
    const axiomActive = await axiomLedger.listActiveTokensForRevocationSweep({ nowMs: baseNow });
    expect(dbActive.some(t => t.subject === subject)).toBe(false);
    expect(axiomActive.some(t => t.subject === subject)).toBe(true);
    // Clean up test token
    if (newToken.status === 'minted') {
      await axiomLedger.revoke({ subject, tokenId: newToken.summary.tokenId, service: 'axiom' });
    }
  });

  it('warm-path returns plain 401 without leaking 403 account state when a cached token was revoked or expired', async () => {
    const baseNow = Date.now();
    const subject = 'admin-warm-revoked-no-leak';
    let denyAuthority = false;
    const authDeps = fakeAuthDeps(
      {
        checkWebEligibility: vi.fn(async (): Promise<WebEligibilityResult> => {
          if (denyAuthority) {
            return {
              ok: true,
              response: { status: 'denied', reason: 'blocked' },
            };
          }
          return { ok: true, response: { status: 'eligible', permissionGeneration: 1 } };
        }),
      },
      subject
    );
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
    };
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const minted = await dbLedger.mint({
      subject,
      service: 'db',
      name: 'WarmRevokeNoLeak',
      ttlDays: 1,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    expect(minted.status).toBe('minted');
    if (minted.status !== 'minted') return;
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));

    // Warm the isolate cache with one successful query.
    const ctx1 = createExecutionContext();
    const res1 = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx1,
      { authDeps: () => authDeps, executeQuery, nowMs: () => baseNow + 1_000 }
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(200);

    // Revoke directly on the DO (simulating another isolate) AND mark account blocked in Web.
    await dbLedger.revoke({ subject, tokenId: minted.summary.tokenId, service: 'db' });
    denyAuthority = true;
    const ctx2 = createExecutionContext();
    const res2 = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
      }),
      testEnv,
      ctx2,
      { authDeps: () => authDeps, executeQuery, nowMs: () => baseNow + 2_000 }
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(401);
    expect(await res2.json()).toEqual({ status: 'unauthorized' });
  });

  it('keeps held revocations during a feed outage without advancing a held success', async () => {
    const baseNow = Date.now();
    const subject = 'admin-sweep-held-outage';
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const keepTok = await dbLedger.mint({
      subject,
      service: 'db',
      name: 'Keep',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow - 1_000,
    });
    const revTok = await dbLedger.mint({
      subject,
      service: 'db',
      name: 'Revoke',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow - 10_000,
    });
    if (keepTok.status !== 'minted' || revTok.status !== 'minted') {
      throw new Error('expected two minted tokens');
    }

    const sweepAuth = fakeAuthDeps();
    vi.mocked(sweepAuth.verifier.checkBrowserSession).mockImplementation(async (record, ctx) => {
      if (ctx.feed === 'refresh') {
        return { ok: false, status: 503, reason: 'revocation_unavailable' };
      }
      return record.sid === revTok.summary.tokenId
        ? { ok: false, status: 401, reason: 'revoked_session' }
        : { ok: true, feedHeadAt: baseNow };
    });

    await sweepActiveTokensAgainstUtsFeed(env, {
      authDeps: () => sweepAuth,
      nowMs: () => baseNow,
    });
    const remaining = await dbLedger.listActiveTokensForRevocationSweep({ nowMs: baseNow });
    expect(remaining.some(t => t.tokenId === revTok.summary.tokenId)).toBe(false);
    expect(remaining.some(t => t.tokenId === keepTok.summary.tokenId)).toBe(true);
    expect(
      await runInDurableObject(dbLedger, (_instance, state) =>
        state.storage.kv.get(`feed_verified:${keepTok.summary.tokenId}`)
      )
    ).toBeUndefined();
  });

  it('short-circuits warm rate-window retries without ledger RPCs and resumes after the window resets', async () => {
    const baseNow = Date.now();
    const subject = 'admin-warm-rate-shortcircuit';
    const authDeps = fakeAuthDeps({}, subject);
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const minted = await dbLedger.mint({
      subject,
      service: 'db',
      name: 'WarmRateShortCircuit',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    if (minted.status !== 'minted') throw new Error('expected minted token');
    const tokenHash = await sha256Hex(minted.token);
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const ledgerCalls: string[] = [];
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
      TOKEN_LEDGER_DO: {
        ...env.TOKEN_LEDGER_DO,
        idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = env.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'admitExecution') {
                return async (input: Parameters<typeof real.admitExecution>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.admitExecution(input);
                };
              }
              if (prop === 'authenticateAdmitAndConfirm') {
                return async (input: Parameters<typeof real.authenticateAdmitAndConfirm>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAdmitAndConfirm(input);
                };
              }
              if (prop === 'releaseConcurrencyLease') {
                return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.releaseConcurrencyLease(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof env.TOKEN_LEDGER_DO,
    };
    const query = async (atMs: number) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    // Warm the isolate token metadata with one successful query (consumes rate slot 1).
    expect((await query(baseNow)).status).toBe(200);
    // Consume the remaining 59 slots of the fixed per-minute window directly on the ledger.
    for (let i = 0; i < 59; i += 1) {
      const auth = await dbLedger.authenticateAndConsumeRate({
        tokenHash,
        service: 'db',
        nowMs: baseNow,
      });
      expect(auth.status).toBe('ok');
    }

    ledgerCalls.length = 0;
    const limited = await query(baseNow + 1_000);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });
    expect(limited.headers.get('Retry-After')).toBe('59');
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm']);

    ledgerCalls.length = 0;
    const shortCircuited = await query(baseNow + 2_000);
    expect(shortCircuited.status).toBe(429);
    expect(await shortCircuited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 58 });
    expect(shortCircuited.headers.get('Retry-After')).toBe('58');
    expect(ledgerCalls).toEqual([]);
    expect(executeQuery).toHaveBeenCalledTimes(1);

    ledgerCalls.length = 0;
    const recovered = await query(baseNow + 60_000);
    expect(recovered.status).toBe(200);
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);
  });

  it('caches cold rate-limited deadlines, short-circuits retries, and evicts the entry on revocation', async () => {
    const baseNow = Date.now();
    const subject = 'admin-cold-rate-shortcircuit';
    const authDeps = fakeAuthDeps({}, subject);
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const minted = await dbLedger.mint({
      subject,
      service: 'db',
      name: 'ColdRateShortCircuit',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    if (minted.status !== 'minted') throw new Error('expected minted token');
    const tokenHash = await sha256Hex(minted.token);
    for (let i = 0; i < 60; i += 1) {
      const auth = await dbLedger.authenticateAndConsumeRate({
        tokenHash,
        service: 'db',
        nowMs: baseNow,
      });
      expect(auth.status).toBe('ok');
    }
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const ledgerCalls: string[] = [];
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'postgresql://fake:fake@127.0.0.1:5432/postgres',
      } as Hyperdrive,
      TOKEN_LEDGER_DO: {
        ...env.TOKEN_LEDGER_DO,
        idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = env.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'admitExecution') {
                return async (input: Parameters<typeof real.admitExecution>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.admitExecution(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof env.TOKEN_LEDGER_DO,
    };
    const query = async (atMs: number) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    ledgerCalls.length = 0;
    const limited = await query(baseNow + 1_000);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });
    expect(limited.headers.get('Retry-After')).toBe('59');
    expect(ledgerCalls).toEqual(['authenticateAndConsumeRate']);

    ledgerCalls.length = 0;
    const shortCircuited = await query(baseNow + 2_000);
    expect(shortCircuited.status).toBe(429);
    expect(await shortCircuited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 58 });
    expect(shortCircuited.headers.get('Retry-After')).toBe('58');
    expect(ledgerCalls).toEqual([]);
    expect(executeQuery).not.toHaveBeenCalled();

    const revokeCtx = createExecutionContext();
    const revokeRes = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensRevoke}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ service: 'db', tokenId: minted.summary.tokenId }),
      }),
      testEnv,
      revokeCtx,
      { authDeps: () => authDeps }
    );
    await waitOnExecutionContext(revokeCtx);
    expect(revokeRes.status).toBe(200);

    ledgerCalls.length = 0;
    const revoked = await query(baseNow + 3_000);
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ status: 'unauthorized' });
    expect(ledgerCalls).toEqual(['authenticateAndConsumeRate']);
  });

  it('evicts the least recently used token metadata entry when a live cache hit refreshes recency', async () => {
    const baseNow = Date.now();
    const authDeps = fakeAuthDeps({}, 'cache-subject');
    const hotToken = cacheTestToken('hot', 0);
    const lruToken = cacheTestToken('lru', 0);
    const warmHashes = new Set([await sha256Hex(hotToken), await sha256Hex(lruToken)]);
    const { testEnv, ledgerCalls } = createTokenCacheTestEnv(baseNow, warmHashes);
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const query = async (token: string, atMs = baseNow) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://example.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    // Insert the hot entry first (LRU head), then the untouched entry, then fill to capacity.
    expect((await query(hotToken, baseNow)).status).toBe(200);
    expect((await query(lruToken, baseNow)).status).toBe(200);
    for (let i = 0; i < TOKEN_META_CACHE_CAPACITY - 2; i += 1) {
      expect((await query(cacheTestToken('fill', i), baseNow)).status).toBe(429);
    }

    // A live lookup hit moves the hot token to the MRU tail.
    ledgerCalls.length = 0;
    expect((await query(hotToken, baseNow + 1_000)).status).toBe(200);
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);

    // One more insertion at capacity must evict the untouched LRU entry, not the hot token.
    expect((await query(cacheTestToken('extra', 0), baseNow + 1_000)).status).toBe(429);

    ledgerCalls.length = 0;
    expect((await query(hotToken, baseNow + 2_000)).status).toBe(200);
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm', 'releaseConcurrencyLease']);

    ledgerCalls.length = 0;
    expect((await query(lruToken, baseNow + 2_000)).status).toBe(200);
    expect(ledgerCalls).toEqual([
      'authenticateAndConsumeRate',
      'admitExecution',
      'releaseConcurrencyLease',
    ]);
  });

  it('refreshes recency when a rate-limit update targets an existing warm entry', async () => {
    const baseNow = Date.now();
    const authDeps = fakeAuthDeps({}, 'cache-subject');
    const targetToken = cacheTestToken('rate-target', 0);
    const lruToken = cacheTestToken('rate-lru', 0);
    const warmHashes = new Set([await sha256Hex(targetToken), await sha256Hex(lruToken)]);
    const { testEnv, ledgerCalls, setCombinedOutcome } = createTokenCacheTestEnv(
      baseNow,
      warmHashes
    );
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const query = async (token: string, atMs = baseNow) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://example.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    expect((await query(targetToken, baseNow)).status).toBe(200);
    expect((await query(lruToken, baseNow)).status).toBe(200);
    for (let i = 0; i < TOKEN_META_CACHE_CAPACITY - 2; i += 1) {
      expect((await query(cacheTestToken('rate-fill', i), baseNow)).status).toBe(429);
    }

    // A rate-limited warm response updates the existing entry and refreshes its recency.
    setCombinedOutcome('rate_limited');
    ledgerCalls.length = 0;
    const limited = await query(targetToken, baseNow + 1_000);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });
    expect(ledgerCalls).toEqual(['authenticateAdmitAndConfirm']);

    // One more insertion at capacity evicts the untouched LRU entry, not the updated token.
    expect((await query(cacheTestToken('rate-extra', 0), baseNow + 1_000)).status).toBe(429);

    ledgerCalls.length = 0;
    const shortCircuited = await query(targetToken, baseNow + 2_000);
    expect(shortCircuited.status).toBe(429);
    expect(await shortCircuited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 58 });
    expect(ledgerCalls).toEqual([]);

    ledgerCalls.length = 0;
    expect((await query(lruToken, baseNow + 2_000)).status).toBe(200);
    expect(ledgerCalls).toEqual([
      'authenticateAndConsumeRate',
      'admitExecution',
      'releaseConcurrencyLease',
    ]);
  });

  it('preserves warm metadata and cold rate-limit deadlines across a sweep that revokes nothing', async () => {
    const baseNow = Date.now();
    const coldSubject = 'admin-sweep-noop-cold';
    const warmSubject = 'admin-sweep-noop-warm';
    const authDeps = fakeAuthDeps({}, warmSubject);
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const coldMinted = await dbLedger.mint({
      subject: coldSubject,
      service: 'db',
      name: 'SweepCacheCold',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    const warmMinted = await dbLedger.mint({
      subject: warmSubject,
      service: 'db',
      name: 'SweepCacheWarm',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    if (coldMinted.status !== 'minted' || warmMinted.status !== 'minted') {
      throw new Error('expected two minted tokens');
    }
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const ledgerCalls: string[] = [];
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'test-db-replica',
      } as Hyperdrive,
      TOKEN_LEDGER_DO: {
        ...env.TOKEN_LEDGER_DO,
        idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = env.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'authenticateAdmitAndConfirm') {
                return async (input: Parameters<typeof real.authenticateAdmitAndConfirm>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAdmitAndConfirm(input);
                };
              }
              if (prop === 'releaseConcurrencyLease') {
                return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.releaseConcurrencyLease(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof env.TOKEN_LEDGER_DO,
    };
    const query = async (token: string, atMs: number) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    // Warm one token's metadata with a successful query, then exhaust both rate windows.
    expect((await query(warmMinted.token, baseNow)).status).toBe(200);
    const coldHash = await sha256Hex(coldMinted.token);
    for (let i = 0; i < 60; i += 1) {
      const auth = await dbLedger.authenticateAndConsumeRate({
        tokenHash: coldHash,
        service: 'db',
        nowMs: baseNow,
      });
      expect(auth.status).toBe('ok');
    }
    const warmHash = await sha256Hex(warmMinted.token);
    for (let i = 0; i < 59; i += 1) {
      const auth = await dbLedger.authenticateAndConsumeRate({
        tokenHash: warmHash,
        service: 'db',
        nowMs: baseNow,
      });
      expect(auth.status).toBe('ok');
    }

    // Populate the cold deadline entry and the warm deadline entry.
    const coldLimited = await query(coldMinted.token, baseNow + 1_000);
    expect(coldLimited.status).toBe(429);
    expect(await coldLimited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });
    const warmLimited = await query(warmMinted.token, baseNow + 1_000);
    expect(warmLimited.status).toBe(429);
    expect(await warmLimited.json()).toEqual({ status: 'rate_limited', retryAfterSeconds: 59 });

    const sweepDeps = fakeAuthDeps({}, warmSubject);
    vi.mocked(sweepDeps.verifier.checkBrowserSession).mockImplementation(async () => ({
      ok: true as const,
      feedHeadAt: baseNow,
    }));
    const sweep = await sweepActiveTokensAgainstUtsFeed(env, {
      authDeps: () => sweepDeps,
      nowMs: () => baseNow,
    });
    expect(sweep.revoked).toBe(0);

    ledgerCalls.length = 0;
    const coldStillLimited = await query(coldMinted.token, baseNow + 2_000);
    expect(coldStillLimited.status).toBe(429);
    expect(await coldStillLimited.json()).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 58,
    });
    expect(ledgerCalls).toEqual([]);

    ledgerCalls.length = 0;
    const warmStillLimited = await query(warmMinted.token, baseNow + 2_000);
    expect(warmStillLimited.status).toBe(429);
    expect(await warmStillLimited.json()).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 58,
    });
    expect(ledgerCalls).toEqual([]);
  });

  it('evicts cached warm metadata and cold rate-limit deadlines when a sweep revokes tokens', async () => {
    const baseNow = Date.now();
    const coldSubject = 'admin-sweep-revoke-cold';
    const warmSubject = 'admin-sweep-revoke-warm';
    const authDeps = fakeAuthDeps({}, warmSubject);
    const dbLedger = tokenLedgerStub(env, readConfig(env), 'db');
    const coldMinted = await dbLedger.mint({
      subject: coldSubject,
      service: 'db',
      name: 'SweepRevokeCold',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    const warmMinted = await dbLedger.mint({
      subject: warmSubject,
      service: 'db',
      name: 'SweepRevokeWarm',
      ttlDays: 7,
      permissionGeneration: 1,
      nowMs: baseNow,
    });
    if (coldMinted.status !== 'minted' || warmMinted.status !== 'minted') {
      throw new Error('expected two minted tokens');
    }
    const executeQuery = vi.fn(async () => ({
      status: 'ok' as const,
      columns: [{ name: 'n', dataTypeId: 23 }],
      rows: [[1]],
      rowCount: 1,
      truncated: false,
      durationMs: 1,
    }));
    const ledgerCalls: string[] = [];
    const testEnv = {
      ...env,
      DB_REPLICA: {
        connectionString: 'test-db-replica',
      } as Hyperdrive,
      TOKEN_LEDGER_DO: {
        ...env.TOKEN_LEDGER_DO,
        idFromName: (name: string) => env.TOKEN_LEDGER_DO.idFromName(name),
        get: (id: DurableObjectId) => {
          const real = env.TOKEN_LEDGER_DO.get(id);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === 'authenticateAndConsumeRate') {
                return async (input: Parameters<typeof real.authenticateAndConsumeRate>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.authenticateAndConsumeRate(input);
                };
              }
              if (prop === 'releaseConcurrencyLease') {
                return async (input: Parameters<typeof real.releaseConcurrencyLease>[0]) => {
                  ledgerCalls.push(prop);
                  return await target.releaseConcurrencyLease(input);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as typeof env.TOKEN_LEDGER_DO,
    };
    const query = async (token: string, atMs: number) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.dbQuery}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1 AS n' }),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, executeQuery, nowMs: () => atMs }
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    // Populate a warm token metadata entry and a cold rate-limit entry.
    expect((await query(warmMinted.token, baseNow)).status).toBe(200);
    const coldHash = await sha256Hex(coldMinted.token);
    for (let i = 0; i < 60; i += 1) {
      const auth = await dbLedger.authenticateAndConsumeRate({
        tokenHash: coldHash,
        service: 'db',
        nowMs: baseNow,
      });
      expect(auth.status).toBe('ok');
    }
    const coldLimited = await query(coldMinted.token, baseNow + 1_000);
    expect(coldLimited.status).toBe(429);

    const sweepDeps = fakeAuthDeps({}, warmSubject);
    vi.mocked(sweepDeps.verifier.checkBrowserSession).mockImplementation(async record => {
      if (record.sid === coldMinted.summary.tokenId || record.sid === warmMinted.summary.tokenId) {
        return { ok: false, status: 401, reason: 'revoked_session' };
      }
      return { ok: true, feedHeadAt: baseNow };
    });
    const sweep = await sweepActiveTokensAgainstUtsFeed(env, {
      authDeps: () => sweepDeps,
      nowMs: () => baseNow,
    });
    expect(sweep.revoked).toBeGreaterThanOrEqual(2);

    ledgerCalls.length = 0;
    const coldRevoked = await query(coldMinted.token, baseNow + 2_000);
    expect(coldRevoked.status).toBe(401);
    expect(await coldRevoked.json()).toEqual({ status: 'unauthorized' });
    expect(ledgerCalls).toEqual(['authenticateAndConsumeRate']);

    ledgerCalls.length = 0;
    const warmRevoked = await query(warmMinted.token, baseNow + 2_000);
    expect(warmRevoked.status).toBe(401);
    expect(await warmRevoked.json()).toEqual({ status: 'unauthorized' });
    expect(ledgerCalls).toEqual(['authenticateAndConsumeRate']);
  });
});

describe('read_proxy_mint staff token decision_binding', () => {
  function authDepsWithBinding(decisionBinding?: unknown, subject = 'admin-binding') {
    const base = fakeAuthDeps({}, subject);
    const verify = vi.mocked(base.verifier.verify);
    const orig = verify.getMockImplementation();
    verify.mockImplementation(async (input, route, ctx) => {
      if (orig === undefined) throw new Error('expected fake verify implementation');
      const res = await orig(input, route, ctx);
      if (
        res.ok &&
        route.issuer === 'uts' &&
        res.credential === 'access_token' &&
        decisionBinding !== undefined
      ) {
        return {
          ...res,
          claims: { ...res.claims, decision_binding: decisionBinding },
        };
      }
      return res;
    });
    return base;
  }

  async function postManage(
    path: string,
    body: Record<string, unknown>,
    authDeps: AuthDeps
  ): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await handleRequest(
      new Request(`https://internal-read-proxy.test${path}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
      { authDeps: () => authDeps }
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('mints when decision_binding matches exact service, ttlDays, allowedBuckets, and allowedGrants without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r2BucketsBinding = {
        action: 'read_proxy_mint' as const,
        ...(await internalReadProxyMintBindingTarget({
          service: 'r2',
          ttlDays: 1,
          allowedBuckets: ['cloud-agent-runtime', 'kilocode-sessions'],
        })),
      };
      const auth1 = authDepsWithBinding(r2BucketsBinding, 'admin-bind-exact-buckets');
      // Reordered buckets canonicalize to the same params_hash and succeed.
      const res1 = await postManage(
        INTERNAL_READ_PROXY_PATHS.tokensMint,
        {
          service: 'r2',
          name: 'R2 Buckets',
          ttlDays: 1,
          permissionGeneration: 1,
          allowedBuckets: ['kilocode-sessions', 'cloud-agent-runtime'],
        },
        auth1
      );
      expect(res1.status).toBe(201);
      expect(warn).not.toHaveBeenCalled();

      const r2GrantsBinding = {
        action: 'read_proxy_mint' as const,
        ...(await internalReadProxyMintBindingTarget({
          service: 'r2',
          ttlDays: 7,
          allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: ['sessions/a/'] }],
        })),
      };
      const auth2 = authDepsWithBinding(r2GrantsBinding, 'admin-bind-exact-grants');
      const res2 = await postManage(
        INTERNAL_READ_PROXY_PATHS.tokensMint,
        {
          service: 'r2',
          name: 'R2 Grants',
          ttlDays: 7,
          permissionGeneration: 1,
          allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: ['sessions/a/'] }],
        },
        auth2
      );
      expect(res2.status).toBe(201);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects a bound token attempting to mint broader service, ttlDays, allowedBuckets, or allowedGrants with 403 decision_binding_mismatch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const boundAxiom1d = {
        action: 'read_proxy_mint' as const,
        ...(await internalReadProxyMintBindingTarget({ service: 'axiom', ttlDays: 1 })),
      };
      const boundR2OneBucket = {
        action: 'read_proxy_mint' as const,
        ...(await internalReadProxyMintBindingTarget({
          service: 'r2',
          ttlDays: 1,
          allowedBuckets: ['cloud-agent-runtime'],
        })),
      };
      const boundR2PrefixGrant = {
        action: 'read_proxy_mint' as const,
        ...(await internalReadProxyMintBindingTarget({
          service: 'r2',
          ttlDays: 7,
          allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: ['sessions/a/'] }],
        })),
      };

      const mismatches: Array<{
        label: string;
        binding: unknown;
        body: Record<string, unknown>;
      }> = [
        {
          label: 'broader service (axiom -> db)',
          binding: boundAxiom1d,
          body: { service: 'db', name: 'Escalated', ttlDays: 1, permissionGeneration: 1 },
        },
        {
          label: 'longer ttlDays (1 -> 30)',
          binding: boundAxiom1d,
          body: { service: 'axiom', name: 'Escalated', ttlDays: 30, permissionGeneration: 1 },
        },
        {
          label: 'broader allowedBuckets (adding sensitive bucket)',
          binding: boundR2OneBucket,
          body: {
            service: 'r2',
            name: 'Escalated',
            ttlDays: 1,
            permissionGeneration: 1,
            allowedBuckets: ['cloud-agent-runtime', 'kilocode-sessions'],
          },
        },
        {
          label: 'broader allowedGrants (prefix -> whole bucket)',
          binding: boundR2PrefixGrant,
          body: {
            service: 'r2',
            name: 'Escalated',
            ttlDays: 7,
            permissionGeneration: 1,
            allowedGrants: [{ bucket: 'kilocode-sessions', prefixes: [''] }],
          },
        },
        {
          label: 'switching allowedGrants to allowedBuckets',
          binding: boundR2PrefixGrant,
          body: {
            service: 'r2',
            name: 'Escalated',
            ttlDays: 7,
            permissionGeneration: 1,
            allowedBuckets: ['kilocode-sessions'],
          },
        },
        {
          label: 'matching service/ttlDays with tampered params_hash',
          binding: {
            action: 'read_proxy_mint',
            service: 'axiom',
            ttl_days: 1,
            params_hash: await hashInternalReadProxyMintParams({ service: 'db', ttlDays: 1 }),
          },
          body: { service: 'axiom', name: 'Tampered', ttlDays: 1, permissionGeneration: 1 },
        },
      ];

      for (const { binding, body } of mismatches) {
        const auth = authDepsWithBinding(binding, 'admin-bind-mismatch');
        const res = await postManage(INTERNAL_READ_PROXY_PATHS.tokensMint, body, auth);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({
          status: 'forbidden',
          reason: 'decision_binding_mismatch',
        });
        // Refused before calling Web eligibility or touching any ledger.
        expect(auth.checkWebEligibility).not.toHaveBeenCalled();
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a read_proxy_mint-bound token on list and revoke routes with 403 decision_binding_mismatch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const binding = {
        action: 'read_proxy_mint' as const,
        ...(await internalReadProxyMintBindingTarget({ service: 'db', ttlDays: 7 })),
      };
      const auth = authDepsWithBinding(binding, 'admin-bind-wrong-route');

      const listRes = await postManage(
        INTERNAL_READ_PROXY_PATHS.tokensList,
        { service: 'db' },
        auth
      );
      expect(listRes.status).toBe(403);
      expect(await listRes.json()).toEqual({
        status: 'forbidden',
        reason: 'decision_binding_mismatch',
      });

      const revokeRes = await postManage(
        INTERNAL_READ_PROXY_PATHS.tokensRevoke,
        { tokenId: '11111111-1111-4111-8111-111111111111', service: 'db' },
        auth
      );
      expect(revokeRes.status).toBe(403);
      expect(await revokeRes.json()).toEqual({
        status: 'forbidden',
        reason: 'decision_binding_mismatch',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses an unbound staff token on mint with 403 decision_binding_mismatch before Web eligibility', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const auth = fakeAuthDeps({}, 'admin-bind-unbound');
      const res = await postManage(
        INTERNAL_READ_PROXY_PATHS.tokensMint,
        { service: 'db', name: 'Unbound', ttlDays: 7, permissionGeneration: 1 },
        auth
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        status: 'forbidden',
        reason: 'decision_binding_mismatch',
      });
      expect(auth.checkWebEligibility).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'internal_read_proxy.mint.decision_binding_mismatch',
          staffSessionId: '00000000-0000-4000-8000-000000000001',
          requestedService: 'db',
          requestedTtlDays: 7,
          boundService: null,
          boundTtlDays: null,
          missingBinding: true,
        })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects a malformed or wrong-action decision_binding on a staff token with 401 identity_rejected', async () => {
    for (const badBinding of [
      { action: 'recovery_clear', subject: 'user-1', operation_id: 'op-1' },
      { action: 'read_proxy_mint', service: 'db', ttl_days: 7, params_hash: 'not-hex' },
    ]) {
      const auth = authDepsWithBinding(badBinding, 'admin-bind-bad-claim');
      const res = await postManage(
        INTERNAL_READ_PROXY_PATHS.tokensMint,
        { service: 'db', name: 'Bad claim', ttlDays: 7, permissionGeneration: 1 },
        auth
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ status: 'identity_rejected' });
      expect(auth.checkWebEligibility).not.toHaveBeenCalled();
    }
  });
});

describe('staff token canonical claim validation', () => {
  function authDepsWithClaimOverrides(overrides: Record<string, unknown>) {
    const base = fakeAuthDeps({}, 'admin-claims');
    const verify = vi.mocked(base.verifier.verify);
    const orig = verify.getMockImplementation();
    verify.mockImplementation(async (input, route, ctx) => {
      if (orig === undefined) throw new Error('expected fake verify implementation');
      const res = await orig(input, route, ctx);
      if (res.ok && route.issuer === 'uts' && res.credential === 'access_token') {
        const decision_binding = {
          action: 'read_proxy_mint' as const,
          ...(await internalReadProxyMintBindingTarget({ service: 'db', ttlDays: 7 })),
        };
        return {
          ...res,
          claims: { ...res.claims, decision_binding, ...overrides },
        };
      }
      return res;
    });
    return base;
  }

  async function postMint(authDeps: AuthDeps, name: string): Promise<Response> {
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
          name,
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      env,
      ctx,
      { authDeps: () => authDeps }
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('rejects malformed canonical UTS access-token claims with 401 identity_rejected before Web eligibility', async () => {
    const malformedClaims: Array<[string, Record<string, unknown>]> = [
      ['non-UUID sid', { sid: 'not-a-uuid' }],
      ['non-UUID jti', { jti: 'not-a-uuid' }],
      ['sub exceeding 255 characters', { sub: 'a'.repeat(256) }],
      ['non-positive auth_time', { auth_time: 0 }],
      ['exp not after iat', { exp: 1 }],
    ];
    for (const [label, overrides] of malformedClaims) {
      const auth = authDepsWithClaimOverrides(overrides);
      const res = await postMint(auth, `Malformed ${label}`);
      expect(res.status, label).toBe(401);
      expect(await res.json(), label).toEqual({ status: 'identity_rejected' });
      expect(auth.checkWebEligibility, label).not.toHaveBeenCalled();
    }
  });

  it('accepts unknown future UTS access-token claims', async () => {
    const auth = authDepsWithClaimOverrides({ future_claim: 'accepted' });
    const res = await postMint(auth, 'Unknown future claim');
    expect(res.status).toBe(201);
    expect(auth.checkWebEligibility).toHaveBeenCalled();
  });
});

describe('STS issuer configuration', () => {
  it('accepts the production STS issuer alone', () => {
    const config = readConfig({
      ...env,
      ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      WEB_ORIGIN: 'https://app.kilo.ai',
      STS_ISSUER: 'https://sts.kilo-sts.dev',
    });
    expect(config.stsIssuer).toBe('https://sts.kilo-sts.dev');
  });
});

describe('W3C trace context propagation', () => {
  const traceparentA = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
  const traceparentB = `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`;
  const baseHeaders = {
    authorization: 'Bearer eligibility-token',
    'content-type': 'application/json',
  };

  function readCapturedBody(init: RequestInit | undefined): unknown {
    const body = init?.body;
    if (typeof body !== 'string') {
      throw new Error('expected string request body');
    }
    return JSON.parse(body);
  }

  function withEligibilityEnv(): Env {
    const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'eligibility-token',
        jti: 'jti-eligibility',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    return {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: {
        mintTokens,
        getBundle: vi.fn(async () => {
          throw new Error('no bundle expected');
        }),
      },
    };
  }

  function makeAuthDeps(
    subject: string,
    checkWebEligibility: AuthDeps['checkWebEligibility']
  ): AuthDeps {
    return withMintBinding(fakeAuthDeps({ checkWebEligibility }, subject), { service: 'db' });
  }

  async function sendMint(
    testEnv: Env,
    subject: string,
    inboundHeaders: Record<string, string>,
    authDeps: AuthDeps
  ): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await handleRequest(
      new Request(`https://internal-read-proxy.test${INTERNAL_READ_PROXY_PATHS.tokensMint}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake-sts',
          [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer fake-uts',
          'content-type': 'application/json',
          ...inboundHeaders,
        },
        body: JSON.stringify({
          service: 'db',
          name: `Trace ${subject}`,
          ttlDays: 7,
          permissionGeneration: 1,
        }),
      }),
      testEnv,
      ctx,
      { authDeps: () => authDeps }
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  it('forwards inbound trace context on the outbound eligibility POST and drops malformed values', async () => {
    const testEnv = withEligibilityEnv();
    const config = readConfig(testEnv);
    const webFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'eligible', permissionGeneration: 1 })
    );
    const eligibility = () =>
      vi.fn<AuthDeps['checkWebEligibility']>(async (subject, waitUntil, signal) =>
        fetchWebEligibility(testEnv, config, subject, waitUntil, webFetch, signal)
      );

    const both = await sendMint(
      testEnv,
      'admin-trace-both',
      { traceparent: traceparentA, tracestate: 'vendor=value' },
      makeAuthDeps('admin-trace-both', eligibility())
    );
    expect(both.status).toBe(201);
    const [url, bothInit] = webFetch.mock.calls[0] ?? [];
    if (typeof url !== 'string') {
      throw new Error('expected string request target');
    }
    expect(url).toContain(WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH);
    expect(bothInit?.method).toBe('POST');
    expect(bothInit?.headers).toEqual({
      traceparent: traceparentA,
      tracestate: 'vendor=value',
      ...baseHeaders,
    });
    expect(readCapturedBody(bothInit)).toEqual({ subject: 'admin-trace-both' });

    const malformedParent = await sendMint(
      testEnv,
      'admin-trace-bad-parent',
      { traceparent: 'not-valid', tracestate: 'vendor=value' },
      makeAuthDeps('admin-trace-bad-parent', eligibility())
    );
    expect(malformedParent.status).toBe(201);
    expect(webFetch.mock.calls[1]?.[1]?.headers).toEqual(baseHeaders);

    const malformedState = await sendMint(
      testEnv,
      'admin-trace-bad-state',
      { traceparent: traceparentA, tracestate: 'bad\u00e9value' },
      makeAuthDeps('admin-trace-bad-state', eligibility())
    );
    expect(malformedState.status).toBe(201);
    expect(webFetch.mock.calls[2]?.[1]?.headers).toEqual({
      traceparent: traceparentA,
      ...baseHeaders,
    });
  });

  it('isolates ambient trace context between concurrent requests', async () => {
    const testEnv = withEligibilityEnv();
    const config = readConfig(testEnv);
    const webFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'eligible', permissionGeneration: 1 })
    );
    const firstEntered = Promise.withResolvers<void>();
    const releaseBoth = Promise.withResolvers<void>();
    let calls = 0;
    const eligibility = () =>
      vi.fn<AuthDeps['checkWebEligibility']>(async (subject, waitUntil, signal) => {
        const index = calls;
        calls += 1;
        if (index === 0) {
          firstEntered.resolve();
          await releaseBoth.promise;
        } else {
          await firstEntered.promise;
          releaseBoth.resolve();
        }
        return await fetchWebEligibility(testEnv, config, subject, waitUntil, webFetch, signal);
      });

    const [first, second] = await Promise.all([
      sendMint(
        testEnv,
        'admin-trace-a',
        { traceparent: traceparentA, tracestate: 'vendor=a' },
        makeAuthDeps('admin-trace-a', eligibility())
      ),
      sendMint(
        testEnv,
        'admin-trace-b',
        { traceparent: traceparentB, tracestate: 'vendor=b' },
        makeAuthDeps('admin-trace-b', eligibility())
      ),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(webFetch).toHaveBeenCalledTimes(2);
    const headersBySubject = new Map(
      webFetch.mock.calls.map(([, init]) => [
        (readCapturedBody(init) as { subject: string }).subject,
        init?.headers,
      ])
    );
    expect(headersBySubject.get('admin-trace-a')).toEqual({
      traceparent: traceparentA,
      tracestate: 'vendor=a',
      ...baseHeaders,
    });
    expect(headersBySubject.get('admin-trace-b')).toEqual({
      traceparent: traceparentB,
      tracestate: 'vendor=b',
      ...baseHeaders,
    });
  });
});
