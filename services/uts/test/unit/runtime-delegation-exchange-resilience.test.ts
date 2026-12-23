import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UtsPublicJwkSchema,
  resourceOriginOf,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { RuntimeDelegations } from '../../src/exchange/delegations';
import { runtimeDelegations } from '../../src/exchange/delegations';
import { handleTokenExchange } from '../../src/exchange/endpoint';
import { newExchangeWindows } from '../../src/exchange/limits';
import { paramsOf } from '../../src/oauth/params';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import type { SignerAccess, SignOutcome } from '../../src/token/mint';
import { fakeDatabase } from '../fake-database-support';

/**
 * Deterministic isolated fault injection for the renewable runtime delegation exchange: a local
 * signer stub injects unavailability, misconfiguration, thrown errors, post-sign clock expiry, and
 * cleanup failures. No network or live database is used.
 */

const environment = 'development';
const config = {
  environment,
  endpoints: UTS_ENDPOINTS[environment],
} as UtsConfig;
const actor = UTS_RUNTIME_DELEGATION_ACTOR;
const SUBJECT = 'account-resilience';
// Synthetic UUIDs assembled from test-only suffixes so no production-shaped identifier appears.
const testUuid = (suffix: number) =>
  `00000000-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const GRANT_ID = testUuid(1);
const NOW_SECONDS = 1_800_000_000;
const NOW_MS = NOW_SECONDS * 1000;
const SESSION_DEADLINE = NOW_SECONDS + 3600;
const TOKEN_ID = testUuid(2);
const SUBJECT_TOKEN_ID = testUuid(3);
const DISCARD_ID = testUuid(4);

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let subjectKey: { kid: string; key: ReturnType<typeof UtsPublicJwkSchema.parse> };

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  privateKey = pair.privateKey;
  const publicJwk = await exportJWK(pair.publicKey);
  const kid = `uts-token-05-${await calculateJwkThumbprint(publicJwk, 'sha256')}`;
  subjectKey = {
    kid,
    key: UtsPublicJwkSchema.parse({ ...publicJwk, kid, alg: 'EdDSA', use: 'sig' }),
  };
});

async function subjectToken(): Promise<string> {
  return new SignJWT({
    iss: config.endpoints.issuer,
    aud: 'kilo-api',
    sub: SUBJECT,
    sid: GRANT_ID,
    client_id: 'kilo-extension',
    jti: SUBJECT_TOKEN_ID,
    scope: 'kilo-api:cloud-agent.sessions.write',
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + 600,
    env: environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: subjectKey.kid })
    .sign(privateKey);
}

type StoredLease = { id: string; environment: string; actor: string };

function harness(
  sign: SignerAccess,
  options: {
    discardError?: Error;
    createError?: { error: Error; committed: boolean };
    createOutcome?: 'issued' | 'invalid_grant';
    initialClockMs?: number;
  } = {}
) {
  const leases = new Map<string, StoredLease>();
  const discardCalls: StoredLease[] = [];
  const create = vi.fn<RuntimeDelegations['create']>(async input => {
    if (options.createError !== undefined) {
      if (options.createError.committed) {
        leases.set(input.id, { id: input.id, environment: input.environment, actor: input.actor });
      }
      throw options.createError.error;
    }
    if (options.createOutcome === 'invalid_grant') return { outcome: 'invalid_grant' };
    leases.set(input.id, { id: input.id, environment: input.environment, actor: input.actor });
    return { outcome: 'issued', tokenId: TOKEN_ID };
  });
  const discard = vi.fn<RuntimeDelegations['discard']>(async input => {
    discardCalls.push(input);
    if (options.discardError !== undefined) throw options.discardError;
    leases.delete(input.id);
  });
  const store: RuntimeDelegations = {
    create,
    renew: vi.fn(),
    revoke: vi.fn(),
    discard,
  };
  const clock = { ms: options.initialClockMs ?? NOW_MS };
  const subject = subjectToken();
  const exchange = async (sessionDeadline = SESSION_DEADLINE) => {
    const resource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
    if (resource === undefined || resource === null) throw new Error('missing gateway origin');
    return handleTokenExchange(
      new Request(`${config.endpoints.issuer}/token`, {
        method: 'POST',
        headers: { Authorization: 'Bearer exchange.fixture' },
      }),
      paramsOf(
        new URLSearchParams({
          subject_token: await subject,
          subject_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
          resource,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          session_deadline: String(sessionDeadline),
        })
      ),
      {
        config,
        grants: async () => {
          throw new Error('non-renewable grant store must not run for renewable exchanges');
        },
        sign,
        scopes: utsScopeEntry,
        exchange: {
          callers: async () => ({
            status: 'verified' as const,
            caller: { workload: actor, scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
          }),
          keys: async () => ({ status: 'found' as const, key: subjectKey.key }),
          windows: newExchangeWindows(),
          now: () => clock.ms,
          runtime: {
            store,
            pepper: async () => ({ generation: 1, tag: new Uint8Array(32) }),
            publish: async () => 'published',
          },
        },
      }
    );
  };
  return { leases, discardCalls, create, discard, clock, exchange };
}

const signed = (): SignOutcome => ({ status: 'signed', tokens: ['access-token-fixture'] });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('renewable runtime delegation exchange failure cleanup', () => {
  it.each([
    { name: 'unavailable', outcome: { status: 'unavailable' } as SignOutcome, status: 503 },
    { name: 'misconfigured', outcome: { status: 'misconfigured' } as SignOutcome, status: 500 },
  ])('discards the committed lease when the signer reports $name', async ({ outcome, status }) => {
    const h = harness(async () => outcome);

    const response = await h.exchange();

    expect(response.status).toBe(status);
    if (status === 503) expect(response.headers.get('Retry-After')).toBe('2');
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.discard).toHaveBeenCalledTimes(1);
    const created = h.create.mock.calls[0]?.[0];
    expect(created).toBeDefined();
    expect(h.discardCalls).toEqual([{ environment, actor, id: created!.id }]);
    expect(h.leases.size).toBe(0);
  });

  it('discards the committed lease and preserves failure when signing throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const secretMessage = 'signer token=super-secret-value';
    const h = harness(async () => {
      throw new Error(secretMessage);
    });

    const response = await h.exchange();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'server_error' });
    expect(h.discard).toHaveBeenCalledTimes(1);
    expect(h.leases.size).toBe(0);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('uts.oauth.failed');
    expect(logged).not.toContain(secretMessage);
    expect(logged).not.toContain('super-secret-value');
  });

  it('discards the committed lease when the token expires during signing', async () => {
    const h = harness(async () => {
      h.clock.ms = NOW_MS + 400_000;
      return signed();
    });

    const response = await h.exchange();

    expect(response.status).toBe(503);
    expect(h.discard).toHaveBeenCalledTimes(1);
    expect(h.leases.size).toBe(0);
  });

  it('preserves the original 503 and structured log when best-effort discard fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cleanupMessage = 'delete failed with private fixture detail';
    const h = harness(async () => ({ status: 'unavailable' }), {
      discardError: new Error(cleanupMessage),
    });

    const response = await h.exchange();

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('uts.oauth.failed');
    expect(logged).not.toContain(cleanupMessage);
    expect(logged).not.toContain('private fixture detail');
  });

  it('discards the lease when create throws after an uncertain commit', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness(async () => signed(), {
      createError: {
        committed: true,
        error: new IdentityStoreError('retryable', {
          sqlState: undefined,
          constraint: undefined,
          table: undefined,
          systemCode: 'ETIMEDOUT',
        }),
      },
    });

    const response = await h.exchange();

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(h.create).toHaveBeenCalledTimes(1);
    const created = h.create.mock.calls[0]?.[0];
    expect(created).toBeDefined();
    expect(h.discardCalls).toEqual([{ environment, actor, id: created!.id }]);
    expect(h.leases.size).toBe(0);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('uts.oauth.store_failed');
  });

  it('preserves the create failure when cleanup after an uncertain commit also fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cleanupMessage = 'cleanup failed with private fixture detail';
    const h = harness(async () => signed(), {
      createError: {
        committed: true,
        error: new IdentityStoreError('retryable', {
          sqlState: undefined,
          constraint: undefined,
          table: undefined,
          systemCode: 'ETIMEDOUT',
        }),
      },
      discardError: new Error(cleanupMessage),
    });

    const response = await h.exchange();

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(h.discard).toHaveBeenCalledTimes(1);
    expect(h.leases.size).toBe(1);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('uts.oauth.store_failed');
    expect(logged).not.toContain(cleanupMessage);
  });

  it('leaves only the returned lease live after a transient signer failure and retry', async () => {
    let attempt = 0;
    const h = harness(async () => {
      attempt += 1;
      return attempt === 1 ? { status: 'unavailable' } : signed();
    });

    const failed = await h.exchange();
    expect(failed.status).toBe(503);
    expect(h.leases.size).toBe(0);

    const succeeded = await h.exchange();
    expect(succeeded.status).toBe(200);
    const body = (await succeeded.json()) as { delegation_id: string };
    expect(h.leases.size).toBe(1);
    expect(h.leases.get(body.delegation_id)).toEqual({
      id: body.delegation_id,
      environment,
      actor,
    });
    expect(h.discard).toHaveBeenCalledTimes(1);
  });

  it('keeps independent leases for distinct exchanges of the same subject token', async () => {
    const h = harness(async () => signed());

    const first = await h.exchange();
    const second = await h.exchange();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = (await first.json()) as { delegation_id: string };
    const secondBody = (await second.json()) as { delegation_id: string };
    expect(firstBody.delegation_id).not.toBe(secondBody.delegation_id);
    expect([...h.leases.keys()].sort()).toEqual(
      [firstBody.delegation_id, secondBody.delegation_id].sort()
    );
    expect(h.discard).not.toHaveBeenCalled();
  });

  it('never discards when create refuses before committing a lease', async () => {
    const h = harness(async () => signed(), { createOutcome: 'invalid_grant' });

    const response = await h.exchange();

    expect(response.status).toBe(400);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.discard).not.toHaveBeenCalled();
    expect(h.leases.size).toBe(0);
  });
});

describe('runtime delegation discard SQL', () => {
  it('deletes only the matching lease in one transaction without revocation writes', async () => {
    const { db, queries } = fakeDatabase(() => []);
    const transactions: number[] = [];
    const fakeStore = {
      transaction: async <Result>(work: (tx: typeof db) => Promise<Result>) => {
        transactions.push(1);
        return work(db);
      },
    } as unknown as IdentityStore;
    const store = runtimeDelegations(
      'postgres://unused',
      { waitUntil: () => undefined },
      {} as AuthorityPorts
    );

    await store.discard(
      {
        environment,
        actor,
        id: DISCARD_ID,
      },
      fakeStore
    );

    expect(transactions).toHaveLength(1);
    expect(queries).toHaveLength(1);
    const query = queries[0]!;
    expect(query.text.toLowerCase()).toMatch(/^delete from "uts"."runtime_delegations"/);
    expect(query.text.toLowerCase()).not.toContain('revocations');
    expect(query.params).toEqual([DISCARD_ID, environment, actor]);
  });
});
