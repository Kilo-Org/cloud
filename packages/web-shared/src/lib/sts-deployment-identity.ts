import type { IdentityTokenSource } from '@kilocode/service-token-client';
import { vercelIdentity } from '@kilocode/service-token-client/vercel';
import { getCache } from '@vercel/functions';
import { localStsIdentity } from './sts-local-identity';

/**
 * The identity a deployment presents to `issuer`: the loopback identity a local run's `sts-local`
 * serves, or the function's Vercel identity exchanged for the STS audience. Every STS client of the
 * project shares one Runtime Cache namespace, so a token one client exchanged is reused by the
 * others instead of exchanged again.
 *
 * One source per issuer is memoized at module level, so every client of the process (`/v1/bundle`
 * and `/v1/token` alike) shares that source's in-memory Vercel OIDC token cache instead of each
 * call building a fresh source with an empty cache.
 */
const identityByIssuer = new Map<string, IdentityTokenSource>();

export function deploymentStsIdentity(issuer: string): IdentityTokenSource {
  const cached = identityByIssuer.get(issuer);
  if (cached !== undefined) return cached;
  const identity =
    localStsIdentity(issuer) ??
    vercelIdentity({
      stsAudience: issuer,
      // The keys are SHA-256 already; the default 32-bit key hash could let two share an entry.
      cache: getCache({ namespace: 'sts-exchange', keyHashFunction: key => key }),
    });
  identityByIssuer.set(issuer, identity);
  return identity;
}

/** Test-only: forget memoized deployment identities so a test starts from a clean issuer cache. */
export function resetDeploymentStsIdentityCacheForTest(): void {
  identityByIssuer.clear();
}
