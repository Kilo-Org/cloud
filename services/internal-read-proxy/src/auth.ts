import { stsBrokerProof, type Env, type ProxyConfig } from './env';
import { stsFeedAuthFromEnv } from '@kilocode/worker-uts-auth';
import {
  INTERNAL_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  InternalReadProxyEligibilityResponseSchema,
  InternalReadProxyMintDecisionBindingSchema,
  InternalReadProxyTokenIdSchema,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_SCOPE_WORKLOADS,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
  UTS_STAFF_AUTHORIZATION_HEADER,
  WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH,
  type InternalReadProxyEligibilityResponse,
  type InternalReadProxyMintDecisionBinding,
} from '@kilocode/sts-contracts';
import {
  UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS,
  UTS_ENDPOINTS,
  UtsClientAccessTokenClaimsSchema,
  feedReaderSources,
  isFreshPasskeyAuth,
  utsVerifierScopeRegistry,
} from '@kilocode/uts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { createVerifier, httpJwksSource, type Verifier, type WaitUntil } from '@kilocode/verify';
import { z } from 'zod';
import { currentTraceContext, traceHeaders } from './trace';

const ELIGIBILITY_TIMEOUT_MS = 5_000;

const StaffClaimsSchema = UtsClientAccessTokenClaimsSchema.and(
  z.looseObject({
    aud: z.literal(INTERNAL_READ_PROXY_AUDIENCE),
    scope: z.literal(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE),
    client_id: z.literal('kilo-web'),
    sid: UtsClientAccessTokenClaimsSchema.shape.sid.nonoptional(),
    auth_time: UtsClientAccessTokenClaimsSchema.shape.auth_time.nonoptional(),
    amr: UtsClientAccessTokenClaimsSchema.shape.amr.nonoptional(),
    decision_binding: InternalReadProxyMintDecisionBindingSchema.optional(),
  })
);

export type VerifiedStaff = {
  sub: string;
  sid: string;
  decisionBinding?: InternalReadProxyMintDecisionBinding;
};

export type ManageAuthResult =
  | { ok: true; staff: VerifiedStaff }
  | {
      ok: false;
      kind: 'identity_rejected' | 'step_up_required' | 'unavailable';
      retryAfterSeconds?: number;
    };

export type StsWorkloadAuthResult =
  | { ok: true }
  | { ok: false; kind: 'identity_rejected' | 'unavailable'; retryAfterSeconds?: number };

export type QueryWorkloadAuthResult =
  | { ok: true; workload: string; jti: string; expiresAtMs: number }
  | { ok: false; kind: 'unauthorized' | 'unavailable'; retryAfterSeconds?: number };

export type QueryAuthorityResult =
  | { ok: true; permissionGeneration: number; feedHeadAt?: number }
  | {
      ok: false;
      kind: 'unauthorized' | 'forbidden' | 'unavailable';
      reason?: string;
      retryAfterSeconds?: number;
    };

export type WebEligibilityResult =
  | { ok: true; response: InternalReadProxyEligibilityResponse }
  | { ok: false; retryAfterSeconds: number };

export type AuthDeps = {
  verifier: Verifier<false>;
  checkWebEligibility: (
    subject: string,
    waitUntil: WaitUntil,
    signal?: AbortSignal
  ) => Promise<WebEligibilityResult>;
};

const cachedVerifiers = new WeakMap<
  ReturnType<typeof feedReaderSources>,
  Map<string, Verifier<false>>
>();

export function createProxyVerifier(env: Env, config: ProxyConfig): Verifier<false> | null {
  if (env.UTS_FEED === undefined) return null;
  const utsIssuer = UTS_ENDPOINTS[config.environment].issuer;
  const key = `${config.environment}:${config.stsIssuer}:${utsIssuer}`;
  const sources = feedReaderSources(
    env.UTS_FEED,
    stsFeedAuthFromEnv(env, config.environment, 'internal-read-proxy')
  );
  let byKey = cachedVerifiers.get(sources);
  if (byKey === undefined) {
    byKey = new Map();
    cachedVerifiers.set(sources, byKey);
  }
  let verifier = byKey.get(key);
  if (verifier === undefined) {
    verifier = createVerifier({
      audience: INTERNAL_READ_PROXY_AUDIENCE,
      environment: config.environment,
      sts: {
        issuer: config.stsIssuer,
        jwks: httpJwksSource(config.stsIssuer),
      },
      uts: {
        issuer: utsIssuer,
        jwks: sources.jwks,
        revocation: sources.feed,
        bootstrap: sources.bootstrap,
        scopeRegistry: utsVerifierScopeRegistry(),
      },
    });
    byKey.set(key, verifier);
  }
  return verifier;
}

export function extractBearer(request: Request, headerName: string): string | null {
  const raw = request.headers.get(headerName);
  if (raw === null || !raw.startsWith('Bearer ')) return null;
  const token = raw.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

async function verifyWorkloadJwt<K extends 'identity_rejected' | 'unauthorized'>(
  request: Request,
  target: { scope: string; workloads: readonly string[] },
  verifier: Verifier<false>,
  waitUntil: WaitUntil,
  rejectedKind: K
) {
  const auth = request.headers.get('authorization');
  if (auth === null) return { ok: false as const, kind: rejectedKind };
  const result = await verifier.verify(auth, { issuer: 'sts', scope: target.scope }, { waitUntil });
  if (!result.ok)
    return result.status === 503
      ? { ok: false as const, kind: 'unavailable' as const, retryAfterSeconds: 15 }
      : { ok: false as const, kind: rejectedKind };
  if (
    result.credential !== 'access_token' ||
    result.issuerKind !== 'sts' ||
    result.caller.kind !== 'service' ||
    !target.workloads.includes(result.caller.workload)
  )
    return { ok: false as const, kind: rejectedKind };
  return { ok: true as const, workload: result.caller.workload, claims: result.claims };
}

/**
 * Verifies one STS workload JWT: the credential must be an STS access token for `scope` from an
 * admitted service workload. A verifier 503 maps to `unavailable` (retry-after 15); every other
 * failure is `identity_rejected`.
 */
export async function verifyStsWorkload(
  request: Request,
  scope: string,
  workload: string | readonly string[],
  verifier: Verifier<false>,
  waitUntil: WaitUntil
): Promise<StsWorkloadAuthResult> {
  const target = {
    scope,
    workloads: typeof workload === 'string' ? [workload] : workload,
  };
  const token = await verifyWorkloadJwt(request, target, verifier, waitUntil, 'identity_rejected');
  return token.ok ? { ok: true } : token;
}

/**
 * Verifies an STS workload JWT for an admitted read-only data-plane route. Pins issuer (`sts`),
 * credential (`access_token`), expected scope, a caller workload from the route's allowlist, and
 * UUID `jti` (used as the audit `tokenId`). The matched workload is returned for audit, rate
 * limiting, and the execution lease.
 */
export async function verifyQueryWorkloadToken(
  request: Request,
  expected: { scope: string; workloads: readonly string[] },
  verifier: Verifier<false>,
  waitUntil: WaitUntil
): Promise<QueryWorkloadAuthResult> {
  const token = await verifyWorkloadJwt(request, expected, verifier, waitUntil, 'unauthorized');
  if (!token.ok) return token;
  const jti = InternalReadProxyTokenIdSchema.safeParse(token.claims.jti);
  if (!jti.success) return { ok: false, kind: 'unauthorized' };
  return {
    ok: true,
    workload: token.workload,
    jti: jti.data,
    expiresAtMs: token.claims.exp * 1000,
  };
}

export async function verifyManageRequest(
  request: Request,
  verifier: Verifier<false>,
  waitUntil: WaitUntil,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<ManageAuthResult> {
  const staffHeader = request.headers.get(UTS_STAFF_AUTHORIZATION_HEADER);
  // Authenticate the STS workload FIRST: staff verification can cold-start the UTS bootstrap
  // and refresh the revocation feed, which unauthenticated management requests must not trigger.
  const workload = await verifyStsWorkload(
    request,
    STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope,
    STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope],
    verifier,
    waitUntil
  );
  if (!workload.ok) return workload;
  if (staffHeader === null) return { ok: false, kind: 'identity_rejected' };
  const staffResult = await verifier.verify(
    staffHeader,
    {
      issuer: 'uts',
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      requiresSession: true,
      feed: 'refresh',
    },
    { waitUntil }
  );
  if (!staffResult.ok) {
    return staffResult.status === 503
      ? { ok: false, kind: 'unavailable', retryAfterSeconds: 15 }
      : { ok: false, kind: 'identity_rejected' };
  }
  if (
    staffResult.credential !== 'access_token' ||
    staffResult.issuerKind !== 'uts' ||
    staffResult.caller.kind !== 'user'
  ) {
    return { ok: false, kind: 'identity_rejected' };
  }
  const parsed = StaffClaimsSchema.safeParse(staffResult.claims);
  if (!parsed.success) return { ok: false, kind: 'identity_rejected' };

  if (
    !isFreshPasskeyAuth(
      parsed.data.amr,
      parsed.data.auth_time,
      UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS,
      nowSeconds
    )
  ) {
    return { ok: false, kind: 'step_up_required' };
  }
  return {
    ok: true,
    staff: {
      sub: parsed.data.sub,
      sid: parsed.data.sid,
      ...(parsed.data.decision_binding === undefined
        ? {}
        : { decisionBinding: parsed.data.decision_binding }),
    },
  };
}

/** Starts a cold eligibility credential mint without waiting for its result. */
export function prefetchWebEligibilityToken(env: Env, waitUntil: WaitUntil): void {
  if (env.STS === undefined) return;
  void readStsToken(
    env.STS,
    STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
    { waitUntil },
    {
      brokerProof: stsBrokerProof(env),
    }
  );
}

export async function fetchWebEligibility(
  env: Env,
  config: ProxyConfig,
  subject: string,
  waitUntil?: WaitUntil,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<
  | { ok: true; response: InternalReadProxyEligibilityResponse }
  | { ok: false; retryAfterSeconds: number }
> {
  if (env.STS === undefined) return { ok: false, retryAfterSeconds: 30 };
  if (signal?.aborted) return { ok: false, retryAfterSeconds: 30 };
  const read = await readStsToken(
    env.STS,
    STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
    waitUntil ? { waitUntil } : undefined,
    { signal, brokerProof: stsBrokerProof(env) }
  );
  if (signal?.aborted) return { ok: false, retryAfterSeconds: 30 };
  if (read.kind !== 'token') {
    return { ok: false, retryAfterSeconds: read.retryAfterSeconds ?? 10 };
  }
  try {
    return await withTimeoutSignal(
      ELIGIBILITY_TIMEOUT_MS,
      async timeoutSignal => {
        const res = await fetchImpl(
          `${config.webOrigin}${WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH}`,
          {
            method: 'POST',
            headers: {
              ...traceHeaders(currentTraceContext()),
              authorization: `Bearer ${read.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ subject }),
            redirect: 'manual',
            signal: timeoutSignal,
          }
        );
        if (!res.ok) {
          void res.body?.cancel().catch(() => undefined);
          return { ok: false, retryAfterSeconds: 10 } as const;
        }
        const parsed = InternalReadProxyEligibilityResponseSchema.safeParse(
          await res.json().catch(() => null)
        );
        if (!parsed.success) return { ok: false, retryAfterSeconds: 10 } as const;
        return { ok: true, response: parsed.data } as const;
      },
      signal
    );
  } catch {
    return { ok: false, retryAfterSeconds: 10 };
  }
}

/**
 * Positive authority check on every query:
 * 1. Refreshes the signed UTS revocation feed via `checkBrowserSession` with `sid = input.tokenId`
 *    (a lowercase UUID matching `BrowserSessionRecordSchema`, disjoint from browser session IDs)
 *    and `issuedAt = floor(createdAtMs / 1000)`. This enforces both `blockedAccounts` (within the
 *    feed keep window) AND subject-wide `revokedBefore` cutoffs written by UTS `account_recovery`
 *    / `account_reset`, without tying a 7d/30d token to an ephemeral browser session.
 * 2. Calls Web's reverse STS-authenticated eligibility endpoint (authoritative for blocks past the
 *    feed keep window, admin demotion, permission removal, and `permissionGeneration` equality).
 */
export async function verifyQueryAuthority(
  input: { subject: string; tokenId: string; permissionGeneration: number; createdAtMs: number },
  deps: AuthDeps,
  waitUntil: WaitUntil
): Promise<QueryAuthorityResult> {
  // Run the independent feed and Web eligibility checks concurrently. The feed result still
  // takes strict precedence: abort the eligibility fetch the moment the feed denies, and fail
  // closed on either failure.
  const controller = new AbortController();
  const feedPromise = deps.verifier.checkBrowserSession(
    {
      sub: input.subject,
      sid: input.tokenId,
      issuedAt: Math.floor(input.createdAtMs / 1000),
    },
    { waitUntil, feed: 'refresh' }
  );
  const eligibilityPromise = deps.checkWebEligibility(input.subject, waitUntil, controller.signal);
  // Mark handled now so a rejection landing while we await the feed never surfaces unhandled;
  // awaiting `eligibilityPromise` below still observes the real outcome.
  void eligibilityPromise.catch(() => undefined);
  const feedOutcome = await feedPromise.then(
    feed => ({ ok: true as const, feed }),
    () => ({ ok: false as const })
  );
  if (!feedOutcome.ok) {
    controller.abort();
    return { ok: false, kind: 'unavailable', retryAfterSeconds: 30 };
  }
  const feed = feedOutcome.feed;
  if (!feed.ok) {
    controller.abort();
    if (feed.status === 503) {
      return { ok: false, kind: 'unavailable', retryAfterSeconds: feed.retryAfterSeconds ?? 10 };
    }
    return { ok: false, kind: 'forbidden', reason: feed.reason };
  }

  let eligibility: WebEligibilityResult;
  try {
    eligibility = await eligibilityPromise;
  } catch {
    return { ok: false, kind: 'unavailable', retryAfterSeconds: 10 };
  }
  if (!eligibility.ok) {
    return { ok: false, kind: 'unavailable', retryAfterSeconds: eligibility.retryAfterSeconds };
  }
  if (eligibility.response.status !== 'eligible') {
    return { ok: false, kind: 'forbidden', reason: eligibility.response.reason };
  }
  if (input.permissionGeneration !== eligibility.response.permissionGeneration) {
    return { ok: false, kind: 'forbidden', reason: 'stale_permission_generation' };
  }
  return {
    ok: true,
    permissionGeneration: eligibility.response.permissionGeneration,
    ...(feed.feedHeadAt === undefined ? {} : { feedHeadAt: feed.feedHeadAt }),
  };
}
