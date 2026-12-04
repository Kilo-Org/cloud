import { createExecutionContext } from 'cloudflare:test';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UtsPatLookupResultSchema,
  type PatLookupBinding,
  type UtsPatLookupResult,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { type Env, MAX_PAT_LOOKUPS_IN_FLIGHT, patLookupsInFlight, readConfig } from '../../src/env';
import { handleRequest } from '../../src/http';
import { PatLookup } from '../../src/pat/entrypoint';
import * as deployed from '../../src/index';
import * as development from '../../src/dev-index';
import { createSecret, hexOfHash, secretHash } from '../../src/pat/format';
import {
  PAT_LOOKUP_DEADLINE_MS,
  PAT_LOOKUP_LEASE_MS,
  type PatRow,
  identityStorePatLookup,
  lookupLimiter,
  lookupPatHash,
} from '../../src/pat/lookup';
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
        org: null,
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
    ['staging', '12', 36],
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
      expect(patLookupsInFlight(target)).toBe(cap);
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
          patLookupsInFlight(target),
          limiter
        )
      );
      expect(limiter.leases.size).toBe(cap);
      expect(
        await lookupPatHash(hash, async () => row(), patLookupsInFlight(target), limiter)
      ).toEqual({ status: 'rate_limited', retryAfterSeconds: 1 });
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
    expect(limiter.leases.size).toBe(0);
  });

  it('refuses to start staging or production without a valid PAT_LOOKUP_CONNECTIONS', () => {
    for (const environment of ['production', 'staging'] as const) {
      const missing: Env = {
        ...env,
        UTS_ENVIRONMENT: environment,
        DO_JURISDICTION: 'eu',
        PAT_LOOKUP_CONNECTIONS: undefined,
      };
      expect(() => readConfig(missing)).toThrow(/PAT_LOOKUP_CONNECTIONS/);
      for (const invalid of ['0', '-3', '12.5', 'twelve', '']) {
        expect(() => readConfig({ ...missing, PAT_LOOKUP_CONNECTIONS: invalid })).toThrow();
      }
    }
    const development: Env = { ...env, PAT_LOOKUP_CONNECTIONS: undefined };
    expect(readConfig(development).environment).toBe('development');
    expect(patLookupsInFlight(development)).toBe(MAX_PAT_LOOKUPS_IN_FLIGHT);
  });
});

/** One `lookup()` call through `binding`, validated and then disposed as a verifier does. */
async function lookupThrough(binding: PatLookupBinding, hash: string): Promise<UtsPatLookupResult> {
  const result = await binding.lookup(hash);
  const parsed = UtsPatLookupResultSchema.parse(result);
  if (typeof result === 'object' && result !== null && Symbol.dispose in result) {
    const dispose = result[Symbol.dispose];
    if (typeof dispose === 'function') dispose.call(result);
  }
  return parsed;
}

describe('the PatLookup entrypoint', () => {
  it('is a named WorkerEntrypoint export of the deployed and the development entry', () => {
    expect(deployed.PatLookup).toBe(PatLookup);
    expect(development.PatLookup).toBe(PatLookup);
  });

  it('runs the lookup for a listed caller; an unreachable store answers unavailable', async () => {
    // The test config's PAT config points at a port nothing listens on.
    expect(await lookupThrough(env.VERIFIER_PAT_LOOKUP, await hashOf(createSecret('pat')))).toEqual(
      {
        status: 'unavailable',
        retryAfterSeconds: 2,
      }
    );
  });

  it('refuses a caller that is not listed, or a binding without props, before any lookup', async () => {
    for (const binding of [env.OTHER_PAT_LOOKUP, env.PROPLESS_PAT_LOOKUP]) {
      expect(await lookupThrough(binding, await hashOf(createSecret('pat')))).toEqual({
        status: 'unavailable',
        retryAfterSeconds: 60,
      });
    }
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
      scopes_supported: ['uts:pats.manage', 'uts:bot-keys.manage'],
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
