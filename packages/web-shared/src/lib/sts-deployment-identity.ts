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
 * One source per issuer is memoized process-wide, so every client of the process (`/v1/bundle`
 * and `/v1/token` alike, in every Next.js bundle layer) shares that source's in-memory Vercel OIDC
 * token cache instead of each call building a fresh source with an empty cache.
 */

/** A deployment identity source, with the Vercel source's read-only exchanged-token probe when it has one. */
export type DeploymentStsIdentity = IdentityTokenSource & {
  /** Whether an exchanged token is already held (memory or shared cache); never exchanges. */
  isExchangedTokenHeld?: () => Promise<boolean>;
};

declare global {
  // Instrumentation and route modules can live in different Next.js bundle layers, each with its
  // own module-level state: the identity map shared by every layer lives process-wide.
  var __kilocodeStsDeploymentIdentities: Map<string, DeploymentStsIdentity> | undefined;
}

function identitiesByIssuer(): Map<string, DeploymentStsIdentity> {
  globalThis.__kilocodeStsDeploymentIdentities ??= new Map();
  return globalThis.__kilocodeStsDeploymentIdentities;
}

export function deploymentStsIdentity(issuer: string): DeploymentStsIdentity {
  const identities = identitiesByIssuer();
  const cached = identities.get(issuer);
  if (cached !== undefined) return cached;
  const identity: DeploymentStsIdentity =
    localStsIdentity(issuer) ??
    vercelIdentity({
      stsAudience: issuer,
      // The keys are SHA-256 already; the default 32-bit key hash could let two share an entry.
      cache: getCache({ namespace: 'sts-exchange', keyHashFunction: key => key }),
    });
  identities.set(issuer, identity);
  return identity;
}

/** Test-only: forget memoized deployment identities so a test starts from a clean issuer cache. */
export function resetDeploymentStsIdentityCacheForTest(): void {
  identitiesByIssuer().clear();
}
