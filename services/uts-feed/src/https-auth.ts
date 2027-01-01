import type { StsEnvironment } from '@kilocode/sts-contracts';
import {
  UTS_FEED_AUDIENCE,
  UTS_FEED_READ_SCOPE,
  UTS_FEED_WIDGET_SCOPE,
} from '@kilocode/uts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import type { FeedConfig } from './env';
import { jsonError } from './responses';

/**
 * The caller check of the HTTPS feed (design 5.6): every head, list, batched lists and
 * bootstrap request carries an STS service token for audience `uts-feed` and scope
 * `uts-feed:revocation.read`, which `@kilocode/verify` checks against the STS key set, and the
 * token's workload must be one this environment admits (`UTS_FEED_HTTPS_WORKLOADS`). Nothing is
 * read from a feed object before the check passes.
 */

/** The wait a caller is asked for while the HTTPS feed is off or has no STS issuer. */
export const FEED_HTTPS_OFF_RETRY_SECONDS = 60;

export type FeedAdmission =
  | { status: 'admitted'; workload: string }
  | { status: 'refused'; response: Response };

type FeedAuthSurface = 'https' | 'rpc';

/**
 * One verifier per isolate, surface, issuer and environment, so each surface has its own STS
 * key-set cache: unauthenticated HTTPS traffic cannot spend the internal RPC path's unknown-`kid`
 * refresh cooldown.
 */
let held: Partial<Record<FeedAuthSurface, { key: string; verifier: Verifier<false> }>> = {};

function verifierFor(
  stsIssuer: string,
  environment: StsEnvironment,
  surface: FeedAuthSurface
): Verifier<false> {
  const key = `${stsIssuer}|${environment}`;
  const current = held[surface];
  if (current?.key === key) return current.verifier;
  const verifier = createVerifier({
    audience: UTS_FEED_AUDIENCE,
    environment,
    sts: {
      issuer: stsIssuer,
      // A per-verifier fetcher gives this surface its own key-set cache in `@kilocode/verify`.
      jwks: httpJwksSource(stsIssuer, (url, init) => fetch(url, init)),
      // The feed's own scopes; STS mints them only for the workloads its policy lists.
      scopeRegistry: {
        [UTS_FEED_AUDIENCE]: { scopes: [UTS_FEED_READ_SCOPE, UTS_FEED_WIDGET_SCOPE] },
      },
    },
  });
  held[surface] = { key, verifier };
  return verifier;
}

/** Drops the isolate's verifiers; tests only. */
export function resetFeedVerifier(): void {
  held = {};
}

export type FeedTokenResult =
  | { ok: true; workload: string }
  | { ok: false; kind: 'refused' | 'unavailable' };

/**
 * Verifies one raw STS bearer token for `requiredScope` (audience `uts-feed`), for the
 * `FeedReader` RPC path. A 503-class verifier failure (or no STS issuer configured) is
 * `unavailable` so the caller answers its retryable shape; every other failure is `refused`.
 */
export async function verifyFeedToken(
  token: string,
  config: FeedConfig,
  ctx: ExecutionContext,
  requiredScope: string
): Promise<FeedTokenResult> {
  const { https } = config;
  if (https.status === 'unconfigured') return { ok: false, kind: 'unavailable' };
  const verifier = verifierFor(https.stsIssuer, config.environment, 'rpc');
  const result = await verifier.verify(
    `Bearer ${token}`,
    { issuer: 'sts', scope: requiredScope },
    { waitUntil: promise => ctx.waitUntil(promise) }
  );
  if (!result.ok) {
    console.warn(JSON.stringify({ event: 'uts_feed.rpc.refused', reason: result.reason }));
    return { ok: false, kind: result.status === 503 ? 'unavailable' : 'refused' };
  }
  if (result.caller.kind !== 'service') return { ok: false, kind: 'refused' };
  return { ok: true, workload: result.caller.workload };
}

function refusal(
  error: string,
  status: number,
  headers: Record<string, string> = {}
): FeedAdmission {
  return { status: 'refused', response: jsonError(error, status, headers) };
}

export async function admitFeedRequest(
  request: Request,
  config: FeedConfig,
  ctx: ExecutionContext
): Promise<FeedAdmission> {
  const { https } = config;
  if (https.status === 'unconfigured') {
    console.warn(JSON.stringify({ event: 'uts_feed.https.unconfigured' }));
    return refusal('temporarily_unavailable', 503, {
      'Retry-After': String(FEED_HTTPS_OFF_RETRY_SECONDS),
    });
  }
  const verifier = verifierFor(https.stsIssuer, config.environment, 'https');
  const result = await verifier.verify(
    request,
    { issuer: 'sts', scope: UTS_FEED_READ_SCOPE },
    { waitUntil: promise => ctx.waitUntil(promise) }
  );
  if (!result.ok) {
    console.warn(JSON.stringify({ event: 'uts_feed.https.refused', reason: result.reason }));
    return { status: 'refused', response: failureResponse(result) };
  }
  // A verified STS token always names a service; a user or PAT caller cannot reach this point.
  const workload = result.caller.kind === 'service' ? result.caller.workload : null;
  if (workload === null || !https.workloads.includes(workload)) {
    console.warn(JSON.stringify({ event: 'uts_feed.https.refused', reason: 'workload', workload }));
    return refusal('access_denied', 403);
  }
  return { status: 'admitted', workload };
}
