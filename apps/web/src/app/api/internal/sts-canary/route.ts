import { NextResponse, after } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCache } from '@vercel/functions';
import { STS_CANARY_VERIFY_PATH, STS_ENVIRONMENTS, STS_ISSUERS } from '@kilocode/sts-contracts';
import { createHttpServiceTokens } from '@kilocode/service-token-client';
import { vercelIdentity } from '@kilocode/service-token-client/vercel';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import { STS_URL, USAGE_INGEST_URL } from '@kilocode/web-shared/lib/config.server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { usageIngestSiblingUrl } from '@kilocode/web-shared/lib/ai-gateway/usage-publisher';
import { createStsCanaryHandler } from '@/lib/sts-canary';
import { stsCanaryResourceMetadataUrl } from '@/lib/sts-canary-metadata';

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
 * shares them and no other deployment overwrites them. A missing or invalid setting leaves it
 * unbuilt and answers 503; so does an `STS_URL` that is not one of `STS_ISSUERS`, since the
 * environment the verifier accepts is the one whose STS that is.
 */
function canaryHandler(): ((request: Request) => Promise<Response>) | null {
  if (handler !== null) return handler;
  const verifyUrl = usageIngestSiblingUrl(USAGE_INGEST_URL, STS_CANARY_VERIFY_PATH);
  const environment = STS_ENVIRONMENTS.find(name => STS_ISSUERS[name] === STS_URL);
  const metadataUrl = stsCanaryResourceMetadataUrl(APP_URL);
  if (verifyUrl === undefined || environment === undefined || metadataUrl === null) return null;
  const waitUntil = (promise: Promise<unknown>) => after(promise);
  try {
    const getIdentityToken = vercelIdentity({
      stsAudience: STS_URL,
      // The keys are SHA-256 already; the default 32-bit key hash could let two share an entry.
      cache: getCache({ namespace: 'sts-exchange', keyHashFunction: key => key }),
    });
    handler = createStsCanaryHandler({
      verifier: createVerifier({
        audience: 'web',
        environment,
        // RFC 9728 metadata URL of this route's own resource, from configuration, never from a
        // request's Host; it appears only in 401 challenges.
        resourceMetadataUrl: metadataUrl,
        sts: { issuer: STS_URL, jwks: httpJwksSource(STS_URL) },
      }),
      tokens: createHttpServiceTokens({ stsUrl: STS_URL, getIdentityToken }),
      newTokens: () => createHttpServiceTokens({ stsUrl: STS_URL, getIdentityToken }),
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
          'sts canary is not configured: USAGE_INGEST_URL, an STS_URL from STS_ISSUERS and a usable APP_URL are required',
      },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    );
  }
  return await canary(request);
}
