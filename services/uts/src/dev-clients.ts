import {
  ACCESS_TOKEN_ALGORITHMS,
  ACCESS_TOKEN_TYPE,
  LOCAL_STS_ISSUER,
  ServiceTokenClaimsSchema,
  TOKEN_CLOCK_SKEW_SECONDS,
} from '@kilocode/sts-contracts';
import { UTS_ACCOUNT_AUDIENCE } from '@kilocode/uts-contracts';
import { type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Env } from './env';
import type { StsCallerVerifier } from './exchange/endpoint';
import type { MetadataFetcher } from './third-party/metadata';

/**
 * Development-only stand-ins for the local end-to-end run of third-party clients and the broker
 * exchange (`scripts/clients-e2e.ts`). Only `src/dev.ts` reaches this module, under the
 * development entry, and each part stays off unless its var is set:
 *
 * * `DEV_CLIENT_METADATA_ORIGIN`: a client id on a reserved test domain (`*.example`,
 *   `*.example.com`, RFC 2606) is fetched from this local origin, path kept, instead of its own
 *   host, so the run can serve its Client ID Metadata Documents. Every other client id keeps the
 *   platform `fetch`, and the URL guards and document checks apply unchanged.
 * * `DEV_STS_JWKS_URL`: the broker exchange accepts STS tokens signed by the run's fake STS signer,
 *   whose public keys this URL serves. The tokens carry the STS service-token profile of
 *   `@kilocode/sts-contracts` (phase 2): EdDSA or ML-DSA-87, `typ` `at+jwt`, audience `uts`, `sub`
 *   `service:<workload>`, `client_id` and `req` the workload, one scope, an `env` of a configured
 *   STS environment, at most 5 minutes.
 */

const DevVarsSchema = z.looseObject({
  DEV_CLIENT_METADATA_ORIGIN: z.url().optional(),
  DEV_STS_JWKS_URL: z.url().optional(),
});

const TEST_DOMAIN = /(^|\.)example(\.com)?$/;

export function devMetadataFetcher(env: Env): MetadataFetcher | null {
  const origin = DevVarsSchema.parse(env).DEV_CLIENT_METADATA_ORIGIN;
  if (origin === undefined) return null;
  return async (url, init) => {
    const target = new URL(url);
    if (!TEST_DOMAIN.test(target.hostname)) return await fetch(url, init);
    return await fetch(new URL(`${target.pathname}${target.search}`, origin).toString(), init);
  };
}

/** One remote key set per isolate and URL; `jose` caches its keys and refetches on a new `kid`. */
const keySets = new Map<string, JWTVerifyGetKey>();

export function devStsCallers(env: Env): StsCallerVerifier | null {
  const jwksUrl = DevVarsSchema.parse(env).DEV_STS_JWKS_URL;
  if (jwksUrl === undefined) return null;
  let keySet = keySets.get(jwksUrl);
  if (keySet === undefined) {
    keySet = createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 2_000 });
    keySets.set(jwksUrl, keySet);
  }
  const keys = keySet;
  return async token => {
    let payload;
    try {
      payload = (
        await jwtVerify(token, keys, {
          algorithms: [...ACCESS_TOKEN_ALGORITHMS],
          typ: ACCESS_TOKEN_TYPE,
          issuer: LOCAL_STS_ISSUER,
          audience: UTS_ACCOUNT_AUDIENCE,
          clockTolerance: TOKEN_CLOCK_SKEW_SECONDS,
        })
      ).payload;
    } catch (error) {
      return error instanceof Error && error.name === 'JWKSTimeout'
        ? { status: 'unavailable' }
        : { status: 'invalid' };
    }
    const claims = ServiceTokenClaimsSchema.safeParse(payload);
    if (!claims.success) {
      return { status: 'invalid' };
    }
    return {
      status: 'verified',
      caller: { workload: claims.data.client_id, scope: claims.data.scope },
    };
  };
}
