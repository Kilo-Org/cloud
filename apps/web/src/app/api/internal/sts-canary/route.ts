import { NextResponse, after } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCache } from '@vercel/functions';
import { createHttpServiceTokens } from '@kilocode/service-token-client';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import { STS_URL, USAGE_INGEST_URL } from '@kilocode/web-shared/lib/config.server';
import {
  stsAdditionalIssuersOfDeployment,
  stsIssuerOfDeployment,
} from '@kilocode/web-shared/lib/sts-deployment';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { deploymentStsIdentity } from '@kilocode/web-shared/lib/sts-deployment-identity';
import { createStsCanaryHandler, stsCanaryConfiguration } from '@/lib/sts-canary';

/**
 * The web side of the STS canary pair (decision D6c, services/usage-ingest README "STS canary"):
 * usage-ingest's 5-minute cron calls it with a `web:sts.canary` STS token. It authenticates only
 * with that token, never with the internal API secret.
 */

// The slowest run is a 5 s key-set fetch, a 30 s mint attempt, then four 10 s calls to usage-ingest
// with the 30 s denied mint alongside them, then a 2 s write of the held tokens, 77 s; usage-ingest
// waits 80 s. `STS_CANARY_ROUTE_MAX_DURATION_SECONDS` in `@kilocode/sts-contracts` states the
// arithmetic; Next.js needs the literal here.
export const maxDuration = 90;

let handler: ((request: Request) => Promise<Response>) | null = null;

/**
 * The Runtime Cache key of the deployment's held tokens: its environment (`VERCEL_TARGET_ENV`, a
 * custom environment's name, else `VERCEL_ENV`) and its deployment id, Vercel system variables at
 * runtime. On Vercel without a deployment id it is null and the expired-token check fails; off
 * Vercel (`next dev`) one local entry serves.
 */
function heldTokensKey(): string | null {
  if (!process.env.VERCEL) return 'held:local';
  const deployment = process.env.VERCEL_DEPLOYMENT_ID;
  if (!deployment) return null;
  return `held:${process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV ?? 'unknown'}:${deployment}`;
}

/**
 * Built on the first request, once per instance, so the verifier's key set, the token client's
 * tokens and the shared Vercel identity serve every later request; each run's denied mint gets a
 * new client over that same identity. The held tokens of the expired-token check live in the
 * Runtime Cache under the deployment's environment and id, so every instance of a deployment
 * shares them and no other deployment overwrites them. An invalid canary discovery configuration
 * or a missing usage-ingest verify URL leaves the handler unbuilt and answers 503.
 */
function canaryHandler(): ((request: Request) => Promise<Response>) | null {
  if (handler !== null) return handler;
  // The discovery and the verify destination must both name this deployment's own STS environment,
  // so a `USAGE_INGEST_URL` or `STS_URL` of another environment or host builds no handler.
  const config = stsCanaryConfiguration(process.env, APP_URL, STS_URL, USAGE_INGEST_URL);
  if (config === null) return null;
  const { environment, metadataUrl, verifyUrl } = config;
  // Map a pre-flip production `STS_URL` to the current primary (step-3 rolling release) and
  // use the mapped issuer for every STS call this handler makes.
  const stsIssuer = stsIssuerOfDeployment(process.env, STS_URL);
  if (stsIssuer === null) return null;
  const additionalIssuers = stsAdditionalIssuersOfDeployment(process.env, environment, stsIssuer);
  if (additionalIssuers === null) return null;
  const waitUntil = (promise: Promise<unknown>) => after(promise);
  try {
    const getIdentityToken = deploymentStsIdentity(stsIssuer);
    handler = createStsCanaryHandler({
      verifier: createVerifier({
        audience: 'web',
        environment,
        resourceMetadataUrl: metadataUrl,
        sts: {
          issuer: stsIssuer,
          ...(additionalIssuers.length === 0 ? {} : { additionalIssuers }),
          jwks: httpJwksSource(stsIssuer),
        },
      }),
      tokens: createHttpServiceTokens({ stsUrl: stsIssuer, getIdentityToken }),
      newTokens: () => createHttpServiceTokens({ stsUrl: stsIssuer, getIdentityToken }),
      verifyUrl,
      held: { store: getCache({ namespace: 'sts-canary' }), key: heldTokensKey() },
      waitUntil,
    });
  } catch (error) {
    console.error('sts canary: invalid configuration', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
  return handler;
}

export async function POST(request: NextRequest): Promise<Response> {
  const canary = canaryHandler();
  if (canary === null) {
    return NextResponse.json(
      {
        error:
          'sts canary is not configured: USAGE_INGEST_URL, an HTTPS APP_URL, and a known HTTPS STS_URL are required',
      },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    );
  }
  return await canary(request);
}
