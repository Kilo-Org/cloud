import type { IdentityTokenSource } from '@kilocode/service-token-client';
import { vercelIdentity } from '@kilocode/service-token-client/vercel';
import { getCache } from '@vercel/functions';
import { localStsIdentity } from './sts-local-identity';

/**
 * The identity a deployment presents to `issuer`: the loopback identity a local run's `sts-local`
 * serves, or the function's Vercel identity exchanged for the STS audience. Every STS client of the
 * project shares one Runtime Cache namespace, so a token one client exchanged is reused by the
 * others instead of exchanged again.
 */
export function deploymentStsIdentity(issuer: string): IdentityTokenSource {
  return (
    localStsIdentity(issuer) ??
    vercelIdentity({
      stsAudience: issuer,
      // The keys are SHA-256 already; the default 32-bit key hash could let two share an entry.
      cache: getCache({ namespace: 'sts-exchange', keyHashFunction: key => key }),
    })
  );
}
