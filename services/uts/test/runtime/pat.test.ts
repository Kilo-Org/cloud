import { createExecutionContext } from 'cloudflare:test';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_SANDBOX_WORKLOAD,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { type Env, MAX_PAT_LOOKUPS_IN_FLIGHT, patLookupsInFlight, readConfig } from '../../src/env';
import { handleRequest } from '../../src/http';
import { createSecret, secretHash } from '../../src/pat/format';
import {
  EXA_SEARCH_PAT_TARGET,
  INFERENCE_TARGET,
  SANDBOX_V1_PAT_TARGET,
  UNIFIED_PAT_LOOKUP_TARGETS,
  handlePatLookup,
} from '../../src/pat/http';
import { hexOfHash } from '../pat-format-support';
import {
  PAT_LOOKUP_DEADLINE_MS,
  PAT_LOOKUP_LEASE_MS,
  type PatRow,
  identityStorePatLookup,
  lookupLimiter,
  lookupPatHash,
  patTargetKey,
} from '../../src/pat/lookup';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import { storeFailure } from './oauth-support';
import { config, env } from './test-env';

const row = (overrides: Partial<PatRow> = {}): PatRow => ({
  patId: crypto.randomUUID(),
  accountId: 'oauth/pat-runtime',
  audience: KILO_GATEWAY_AUDIENCE,
  scope: KILO_GATEWAY_INFERENCE_SCOPE,
  orgId: null,
  expiresAt: new Date(Date.now() + 86_400_000),
  ...overrides,
});

async function hashOf(pat: string): Promise<string> {
  return hexOfHash(await secretHash(pat));
}

describe('the PAT lookup', () => {
  it('answers a live PAT with its record, and not_found for an unknown or malformed hash', async () => {
    const found = row();
    const seen: Uint8Array[] = [];
    const pat = createSecret('pat');
    const result = await lookupPatHash(
      await hashOf(pat),
      async hash => {
        seen.push(hash);
        return found;
      },
      MAX_PAT_LOOKUPS_IN_FLIGHT
    );
    expect(result).toEqual({
      status: 'found',
      record: {
        patId: found.patId,
        subject: found.accountId,
        audience: KILO_GATEWAY_AUDIENCE,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        org: null,
        ssoOrg: null,
        expiresAt: Math.floor(found.expiresAt.getTime() / 1000),
      },
    });
    expect(seen).toEqual([await secretHash(pat)]);
    expect(
      await lookupPatHash(await hashOf(pat), async () => null, MAX_PAT_LOOKUPS_IN_FLIGHT)
    ).toEqual({
      status: 'not_found',
    });
    for (const malformed of [
      '',
      'ABC',
      'g'.repeat(64),
      await hashOf(pat).then(h => h.toUpperCase()),
    ]) {
      expect(await lookupPatHash(malformed, async () => found, MAX_PAT_LOOKUPS_IN_FLIGHT)).toEqual({
        status: 'not_found',
      });
    }
  });

  it('does not coalesce concurrent lookups of one hash for different targets', async () => {
    // INFERENCE_TARGET and SANDBOX_V1_PAT_TARGET filter the same hash differently: sharing one
    // slot would let the inference answer resolve (or refuse) a sandbox lookup.
    const inferenceKey = patTargetKey(INFERENCE_TARGET);
    const sandboxKey = patTargetKey(SANDBOX_V1_PAT_TARGET);
    expect(inferenceKey).not.toBe(sandboxKey);
    const limiter = lookupLimiter();
    const hash = await hashOf(createSecret('pat'));
    const inference = row();
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    let inferenceCalls = 0;
    let sandboxCalls = 0;
    const first = lookupPatHash(
      hash,
      async () => {
        inferenceCalls += 1;
        await gate;
        return inference;
      },
      MAX_PAT_LOOKUPS_IN_FLIGHT,
      limiter,
      Date.now(),
      inferenceKey
    );
    const second = lookupPatHash(
      hash,
      async () => {
        sandboxCalls += 1;
        await gate;
        return null;
      },
      MAX_PAT_LOOKUPS_IN_FLIGHT,
      limiter,
      Date.now(),
      sandboxKey
    );
    resolve();
    const [inferenceAnswer, sandboxAnswer] = await Promise.all([first, second]);
    expect(inferenceCalls).toBe(1);
    expect(sandboxCalls).toBe(1);
    expect(inferenceAnswer.status).toBe('found');
    expect(sandboxAnswer).toEqual({ status: 'not_found' });
  });

  it('answers unavailable when the identity store fails, whatever the failure', async () => {
    for (const failure of ['retryable', 'permanent'] as const) {
      const result = await lookupPatHash(
        await hashOf(createSecret('pat')),
        async () => {
          throw storeFailure(failure);
        },
        MAX_PAT_LOOKUPS_IN_FLIGHT
      );
      expect(result).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    }
  });

  it.each([
    ['production', '32', 96],
    ['development', '34', 100],
  ] as const)(
    'derives the cap in %s from PAT_LOOKUP_CONNECTIONS %s: %i lookups at once, then rate_limited',
    async (environment, connections, cap) => {
      const target: Env = {
        ...env,
        UTS_ENVIRONMENT: environment,
        DO_JURISDICTION: environment === 'development' ? 'none' : 'eu',
        ...(environment === 'development'
          ? {}
          : { WEBAUTHN_RP_ID: 'app.kilo.ai', WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io' }),
        PAT_LOOKUP_CONNECTIONS: connections,
      };
      const inFlightCap = patLookupsInFlight(readConfig(target));
      expect(inFlightCap).toBe(cap);
      const limiter = lookupLimiter();
      const { promise: gate, resolve } = Promise.withResolvers<void>();
      const hash = await hashOf(createSecret('pat'));
      const held = Array.from({ length: cap }, () =>
        lookupPatHash(
          hash,
          async () => {
            await gate;
            return row();
          },
          inFlightCap,
          limiter
        )
      );
      expect(limiter.leases.size).toBe(cap);
      expect(await lookupPatHash(hash, async () => row(), inFlightCap, limiter)).toEqual({
        status: 'rate_limited',
        retryAfterSeconds: 1,
      });
      resolve();
      expect((await Promise.all(held)).every(result => result.status === 'found')).toBe(true);
      expect(limiter.leases.size).toBe(0);
    }
  );

  it('frees the slot of a lookup that never settles, as when its request is cancelled, after its lease', async () => {
    // A cancelled request's promises never settle, so its `finally` never runs; a plain counter
    // would keep the slot for the life of the isolate.
    const limiter = lookupLimiter();
    const hash = await hashOf(createSecret('pat'));
    const now = 1_800_000_000_000;
    void lookupPatHash(hash, () => new Promise<never>(() => undefined), 1, limiter, now);
    expect(await lookupPatHash(hash, async () => row(), 1, limiter, now + 1)).toEqual({
      status: 'rate_limited',
      retryAfterSeconds: 1,
    });
    expect(
      (await lookupPatHash(hash, async () => row(), 1, limiter, now + PAT_LOOKUP_LEASE_MS)).status
    ).toBe('found');
    // The lapsed lease left the books, and the settled lookup gave its own back.
    expect(limiter.leases.size).toBe(0);
  });

  it('keeps a timed-out lookup’s slot until its store work settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const limiter = lookupLimiter();
      const hash = await hashOf(createSecret('pat'));
      const now = 1_800_000_000_000;
      const work = Promise.withResolvers<PatRow | null>();
      const timedOut = lookupPatHash(hash, () => work.promise, 1, limiter, now);
      await vi.advanceTimersByTimeAsync(PAT_LOOKUP_DEADLINE_MS);
      expect(await timedOut).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
      // The timed-out query still holds its connection, so the cap still counts it.
      expect(await lookupPatHash(hash, async () => row(), 1, limiter, now + 1)).toEqual({
        status: 'rate_limited',
        retryAfterSeconds: 1,
      });
      work.resolve(null);
      await work.promise;
      expect(limiter.leases.size).toBe(0);
      expect((await lookupPatHash(hash, async () => row(), 1, limiter, now + 2)).status).toBe(
        'found'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers unavailable when a connect hangs, so a lookup ends by its deadline', async () => {
    // TEST-NET-1 (RFC 5737) routes nowhere, so the connect never completes and no password is
    // ever sent; the URL carries none.
    const lookup = identityStorePatLookup(
      'postgres://uts_pat@192.0.2.1:5432/uts',
      createExecutionContext()
    );
    const limiter = lookupLimiter();
    const started = Date.now();
    expect(
      await lookupPatHash(await hashOf(createSecret('pat')), lookup, 1, limiter, started)
    ).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });
    expect(Date.now() - started).toBeLessThan(PAT_LOOKUP_DEADLINE_MS + 2000);
    // The timed-out connect gives its slot back once its own connect deadline ends it.
    await vi.waitFor(() => expect(limiter.leases.size).toBe(0));
  });

  it('refuses to start production without a valid PAT_LOOKUP_CONNECTIONS', () => {
    const missing: Env = {
      ...env,
      UTS_ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      WEBAUTHN_RP_ID: 'app.kilo.ai',
      WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io',
      PAT_LOOKUP_CONNECTIONS: undefined,
    };
    expect(() => readConfig(missing)).toThrow(/PAT_LOOKUP_CONNECTIONS/);
    for (const invalid of ['0', '-3', '12.5', 'twelve', '']) {
      expect(() => readConfig({ ...missing, PAT_LOOKUP_CONNECTIONS: invalid })).toThrow(
        /PAT_LOOKUP_CONNECTIONS/
      );
    }
    expect(() => readConfig({ ...missing, PAT_LOOKUP_CONNECTIONS: '32' })).not.toThrow();
    const development: Env = { ...env, PAT_LOOKUP_CONNECTIONS: undefined };
    const config = readConfig(development);
    expect(config.environment).toBe('development');
    expect(patLookupsInFlight(config)).toBe(MAX_PAT_LOOKUPS_IN_FLIGHT);
  });
});

describe('the account protected resource', () => {
  it('advertises only the account API, not a PAT probe', async () => {
    const ctx = createExecutionContext();
    const metadata = await handleRequest(
      new Request(`${config.endpoints.issuer}/.well-known/oauth-protected-resource`),
      env,
      ctx
    );
    expect(await metadata.json()).toEqual({
      resource: config.endpoints.issuer,
      authorization_servers: [config.endpoints.issuer],
      scopes_supported: ['uts:pats.manage', 'uts:bot-keys.manage', 'openid', 'email'],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo account API',
    });
    const probe = await handleRequest(
      new Request(`${config.endpoints.issuer}/probe/pat`, {
        headers: {
          Authorization: `Bearer ${createSecret('pat')}`,
          'CF-Connecting-IP': '192.0.2.7',
        },
      }),
      env,
      ctx
    );
    expect(probe.status).toBe(404);
  });
});

describe('unified POST /internal/pats/lookup workload dispatch', () => {
  it('routes ai-gateway, cloud-agent-next and web to their own scope targets and refuses unknown workloads', async () => {
    const hash = await hashOf(createSecret('pat'));
    const seenTargets: Array<{ audience: string; scope?: string; scopes?: readonly string[] }> = [];
    const callAs = async (workload: string) =>
      handlePatLookup(
        new Request('https://auth.kilo.ai/internal/pats/lookup', {
          method: 'POST',
          headers: {
            authorization: 'Bearer sts-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ hash }),
        }),
        {
          environment: 'production',
          callers: async () => ({ status: 'verified', workload }),
          lookup: async (_hash, target) => {
            seenTargets.push(target);
            return {
              status: 'found',
              record: {
                patId: '00000000-0000-4000-8000-000000000001',
                subject: 'user-1',
                audience: target.audience,
                scope: target.scope ?? target.scopes?.[0] ?? KILO_GATEWAY_INFERENCE_SCOPE,
                scopes: target.scopes
                  ? [...target.scopes]
                  : [target.scope ?? KILO_GATEWAY_INFERENCE_SCOPE],
                org: null,
                ssoOrg: null,
                expiresAt: Math.floor(Date.now() / 1000) + 3600,
              },
            };
          },
        }
      );

    expect((await callAs('ai-gateway')).status).toBe(200);
    expect((await callAs('cloud-agent-next')).status).toBe(200);
    expect((await callAs('web')).status).toBe(200);
    const refused = await callAs('other-worker');
    expect(refused.status).toBe(403);
    expect(refused.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="insufficient_scope"'
    );
    await expect(refused.json()).resolves.toEqual({ error: 'insufficient_scope' });
    expect(seenTargets).toEqual([INFERENCE_TARGET, SANDBOX_V1_PAT_TARGET, EXA_SEARCH_PAT_TARGET]);
    // The sandbox target and its workload dispatch share the canonical workload contract.
    expect(SANDBOX_V1_PAT_TARGET.audience).toBe(UTS_SANDBOX_WORKLOAD);
    expect(UNIFIED_PAT_LOOKUP_TARGETS[UTS_SANDBOX_WORKLOAD]).toBe(SANDBOX_V1_PAT_TARGET);
    expect(UNIFIED_PAT_LOOKUP_TARGETS['web']).toBe(EXA_SEARCH_PAT_TARGET);
  });
});

describe('PAT lookup WorkOS SSO connection liveness', () => {
  it('denies org-bound PATs whose original connection is dead and fails closed on authority errors', async () => {
    const organization = 'org_workos_runtime';
    const connection = 'conn_workos_runtime';
    const pat = row({
      orgId: crypto.randomUUID(),
      ssoOrg: organization,
      ssoConnectionId: connection,
    });
    let response: UtsSsoResolveResponse = {
      outcome: 'ok',
      appOrganizationId: '00000000-0000-4000-8000-000000000001',
      orgName: 'Org',
      workosOrganizationId: organization,
      workosConnectionIds: [connection],
      workosConnectionId: connection,
      verifiedDomains: [],
      enforcement: 'required',
    };
    const calls: unknown[] = [];
    const sso: SsoAuthority = async input => {
      calls.push(input);
      return response;
    };
    const hash = await hashOf(createSecret('pat'));
    const lookup = () =>
      lookupPatHash(
        hash,
        async () => pat,
        MAX_PAT_LOOKUPS_IN_FLIGHT,
        lookupLimiter(),
        Date.now(),
        '',
        sso
      );

    expect((await lookup()).status).toBe('found');
    expect(calls).toEqual([{ kind: 'connection', workosConnectionId: connection }]);

    response = {
      outcome: 'ok',
      appOrganizationId: '00000000-0000-4000-8000-000000000001',
      orgName: 'Org',
      workosOrganizationId: organization,
      workosConnectionIds: ['conn_rotated'],
      workosConnectionId: connection,
      verifiedDomains: [],
      enforcement: 'required',
    };
    expect(await lookup()).toEqual({ status: 'not_found' });
    response = { outcome: 'not_found' };
    expect(await lookup()).toEqual({ status: 'not_found' });
    response = { outcome: 'retry' };
    expect(await lookup()).toEqual({ status: 'unavailable', retryAfterSeconds: 2 });

    const personal = row();
    const personalCalls: unknown[] = [];
    const personalSso: SsoAuthority = async input => {
      personalCalls.push(input);
      return { outcome: 'retry' };
    };
    expect(
      (
        await lookupPatHash(
          hash,
          async () => personal,
          MAX_PAT_LOOKUPS_IN_FLIGHT,
          lookupLimiter(),
          Date.now(),
          '',
          personalSso
        )
      ).status
    ).toBe('found');
    expect(personalCalls).toEqual([]);
  });
});
