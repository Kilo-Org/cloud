import { ACCESS_TOKEN_ALGORITHMS, StsEnvironmentSchema } from '@kilocode/sts-contracts';
import { UTS_ACCOUNT_AUDIENCE } from '@kilocode/uts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { type JWK, errors, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Env } from './env';
import type { StsCallerVerifier } from './exchange/endpoint';
import { loadProviderJwks, providerJwksKeyResolver } from './provider-jwks-cache';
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

/** The loopback issuer of the local end-to-end run's fake STS (`scripts/clients-e2e.ts`). */
const DEV_STS_ISSUER = 'http://localhost:8825';
const SERVICE_TOKEN_MAX_SECONDS = 300;
const TEST_DOMAIN = /(^|\.)example(\.com)?$/;

const ServiceClaimsSchema = z.looseObject({
  iss: z.literal(DEV_STS_ISSUER),
  aud: z.literal(UTS_ACCOUNT_AUDIENCE),
  sub: z.string().regex(/^service:[a-z0-9-]+$/),
  client_id: z.string().regex(/^[a-z0-9-]+$/),
  req: z.string(),
  scope: z.string().regex(/^[a-z0-9-]+:[a-z0-9_.-]+$/),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
  jti: z.string().min(1),
  env: StsEnvironmentSchema,
});

export function devMetadataFetcher(env: Env): MetadataFetcher | null {
  const origin = DevVarsSchema.parse(env).DEV_CLIENT_METADATA_ORIGIN;
  if (origin === undefined) return null;
  return async (url, init) => {
    const target = new URL(url);
    if (!TEST_DOMAIN.test(target.hostname)) return await fetch(url, init);
    return await fetch(new URL(`${target.pathname}${target.search}`, origin).toString(), init);
  };
}

const DevStsJwksSchema = z.object({
  keys: z.array(z.record(z.string(), z.unknown())),
});
const DEV_STS_JWKS_TIMEOUT_MS = 2_000;

type DevStsJwksFailureKind = 'timeout' | 'unreachable';

class DevStsJwksFailure extends Error {
  override name = 'DevStsJwksFailure';
  readonly kind: DevStsJwksFailureKind;

  constructor(kind: DevStsJwksFailureKind) {
    super(kind);
    this.kind = kind;
  }
}

async function fetchDevStsJwksKeys(jwksUrl: string): Promise<readonly JWK[]> {
  try {
    const response = await fetchWithTimeout(
      fetch,
      jwksUrl,
      { method: 'GET', redirect: 'manual', headers: { Accept: 'application/json' } },
      DEV_STS_JWKS_TIMEOUT_MS
    );
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new DevStsJwksFailure('unreachable');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new DevStsJwksFailure('unreachable');
    }
    const parsed = DevStsJwksSchema.safeParse(await response.json());
    if (!parsed.success) throw new DevStsJwksFailure('unreachable');
    return parsed.data.keys as JWK[];
  } catch (error) {
    if (error instanceof DevStsJwksFailure) throw error;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new DevStsJwksFailure('timeout');
    }
    throw new DevStsJwksFailure('unreachable');
  }
}

export function devStsCallers(env: Env): StsCallerVerifier | null {
  const jwksUrl = DevVarsSchema.parse(env).DEV_STS_JWKS_URL;
  if (jwksUrl === undefined) return null;
  const jwksOptions = {
    negativeCacheError: (reason?: string) =>
      new DevStsJwksFailure(reason === 'timeout' ? 'timeout' : 'unreachable'),
    negativeCacheReason: (error: unknown) =>
      error instanceof DevStsJwksFailure ? error.kind : undefined,
  };
  const verifyOptions = {
    algorithms: [...ACCESS_TOKEN_ALGORITHMS],
    typ: 'at+jwt',
    issuer: DEV_STS_ISSUER,
    audience: UTS_ACCOUNT_AUDIENCE,
    clockTolerance: 60,
  };
  const verifyWithKeys = (token: string, keys: readonly JWK[]) =>
    jwtVerify(token, providerJwksKeyResolver(keys), verifyOptions);
  return async token => {
    let payload;
    try {
      let loaded = await loadProviderJwks(jwksUrl, false, fetchDevStsJwksKeys, jwksOptions);
      try {
        payload = (await verifyWithKeys(token, loaded.keys)).payload;
      } catch (error) {
        if (
          loaded.refreshed ||
          !(
            error instanceof errors.JWKSNoMatchingKey ||
            error instanceof errors.JWSSignatureVerificationFailed
          )
        ) {
          throw error;
        }
        loaded = await loadProviderJwks(jwksUrl, true, fetchDevStsJwksKeys, jwksOptions);
        if (!loaded.refreshed) throw error;
        payload = (await verifyWithKeys(token, loaded.keys)).payload;
      }
    } catch (error) {
      return error instanceof DevStsJwksFailure && error.kind === 'timeout'
        ? { status: 'unavailable' }
        : { status: 'invalid' };
    }
    const claims = ServiceClaimsSchema.safeParse(payload);
    if (
      !claims.success ||
      claims.data.sub !== `service:${claims.data.client_id}` ||
      claims.data.req !== claims.data.client_id ||
      claims.data.exp - claims.data.iat > SERVICE_TOKEN_MAX_SECONDS
    ) {
      return { status: 'invalid' };
    }
    return {
      status: 'verified',
      caller: { workload: claims.data.client_id, scope: claims.data.scope },
    };
  };
}
