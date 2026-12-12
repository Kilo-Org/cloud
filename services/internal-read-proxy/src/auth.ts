import {
  INTERNAL_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  InternalReadProxyEligibilityResponseSchema,
  InternalReadProxyTokenIdSchema,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
  UTS_STAFF_AUTHORIZATION_HEADER,
  WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH,
  type InternalReadProxyEligibilityResponse,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS, feedReaderSources, utsScopeEntry } from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import {
  createVerifier,
  httpJwksSource,
  type UtsScopeRegistry,
  type Verifier,
  type WaitUntil,
} from '@kilocode/verify';
import { z } from 'zod';
import type { Env, ProxyConfig } from './env';

const STEP_UP_MAX_AGE_SECONDS = 10 * 60;
const ELIGIBILITY_TIMEOUT_MS = 5_000;

const PASSKEY_AMR: Record<string, true> = {
  passkey: true,
  webauthn: true,
  hwk: true,
  fpt: true,
  user: true,
  pin: true,
};

const STAFF_SCOPE_REGISTRY: UtsScopeRegistry = (audience, scope) => {
  const entry = utsScopeEntry(scope);
  return entry !== null && entry.audience === audience
    ? { requiresSession: entry.requiresSession, patEligible: entry.patEligible }
    : null;
};

const StaffClaimsSchema = z.looseObject({
  sub: z.string().min(1).max(256),
  aud: z.literal(INTERNAL_READ_PROXY_AUDIENCE),
  scope: z.literal(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE),
  client_id: z.literal('kilo-web'),
  sid: z.string().min(1),
  jti: z.string().min(1),
  auth_time: z.number().int().nonnegative(),
  amr: z.array(z.string().min(1)).min(1).max(8),
});

export type VerifiedStaff = {
  sub: string;
  sid: string;
  jti: string;
  authTimeSeconds: number;
  amr: readonly string[];
};

export type ManageAuthResult =
  | { ok: true; staff: VerifiedStaff }
  | {
      ok: false;
      kind: 'identity_rejected' | 'step_up_required' | 'unavailable';
      retryAfterSeconds?: number;
    };

export type WorkloadAuthResult =
  | { ok: true; workload: string }
  | { ok: false; kind: 'identity_rejected' | 'unavailable'; retryAfterSeconds?: number };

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

const cachedVerifiers = new WeakMap<object, Map<string, Verifier<false>>>();

export function createProxyVerifier(env: Env, config: ProxyConfig): Verifier<false> | null {
  if (env.UTS_FEED === undefined) return null;
  const utsIssuer = UTS_ENDPOINTS[config.environment].issuer;
  const key = `${config.environment}:${config.stsIssuer}:${utsIssuer}`;
  let byKey = cachedVerifiers.get(env.UTS_FEED);
  if (byKey === undefined) {
    byKey = new Map();
    cachedVerifiers.set(env.UTS_FEED, byKey);
  }
  let verifier = byKey.get(key);
  if (verifier === undefined) {
    const sources = feedReaderSources(env.UTS_FEED);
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
        scopeRegistry: STAFF_SCOPE_REGISTRY,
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

export async function verifyWebWorkloadToken(
  request: Request,
  scope: string,
  verifier: Verifier<false>,
  waitUntil: WaitUntil
): Promise<WorkloadAuthResult> {
  const auth = request.headers.get('authorization');
  if (auth === null) return { ok: false, kind: 'identity_rejected' };
  const result = await verifier.verify(auth, { issuer: 'sts', scope }, { waitUntil });
  if (!result.ok) {
    return result.status === 503
      ? { ok: false, kind: 'unavailable', retryAfterSeconds: 15 }
      : { ok: false, kind: 'identity_rejected' };
  }
  if (
    result.issuerKind !== 'sts' ||
    result.caller.kind !== 'service' ||
    result.caller.workload !== 'web'
  ) {
    return { ok: false, kind: 'identity_rejected' };
  }
  return { ok: true, workload: result.caller.workload };
}

export type SentryWorkloadAuthResult =
  | { ok: true; workload: string; jti: string; expiresAtMs: number }
  | { ok: false; kind: 'unauthorized' | 'unavailable'; retryAfterSeconds?: number };

/**
 * Verifies the `kwf-janitor-sentry` STS workload JWT for Sentry data-plane routes. Mirrors
 * `verifyWebWorkloadToken`'s pin: the scope is `internal-read-proxy:sentry.read`, the credential
 * must be an STS access token from the named service workload, and `jti` (the audit `tokenId`)
 * must be a UUID. A verifier 503 maps to `unavailable` (retry-after 15); every other failure is
 * `unauthorized`.
 */
export async function verifySentryWorkloadToken(
  request: Request,
  verifier: Verifier<false>,
  waitUntil: WaitUntil
): Promise<SentryWorkloadAuthResult> {
  const auth = request.headers.get('authorization');
  if (auth === null) return { ok: false, kind: 'unauthorized' };
  const result = await verifier.verify(
    auth,
    { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_SENTRY_READ.scope },
    { waitUntil }
  );
  if (!result.ok) {
    return result.status === 503
      ? { ok: false, kind: 'unavailable', retryAfterSeconds: 15 }
      : { ok: false, kind: 'unauthorized' };
  }
  if (
    result.credential !== 'access_token' ||
    result.issuerKind !== 'sts' ||
    result.caller.kind !== 'service' ||
    result.caller.workload !== 'kwf-janitor-sentry'
  ) {
    return { ok: false, kind: 'unauthorized' };
  }
  const jti = InternalReadProxyTokenIdSchema.safeParse(result.claims.jti);
  if (!jti.success) return { ok: false, kind: 'unauthorized' };
  return {
    ok: true,
    workload: result.caller.workload,
    jti: jti.data,
    expiresAtMs: result.claims.exp * 1000,
  };
}

export async function verifyManageRequest(
  request: Request,
  verifier: Verifier<false>,
  waitUntil: WaitUntil,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<ManageAuthResult> {
  const workload = await verifyWebWorkloadToken(
    request,
    STS_INTERNAL_READ_PROXY_TOKENS_MANAGE.scope,
    verifier,
    waitUntil
  );
  if (!workload.ok) return workload;

  const staffHeader = request.headers.get(UTS_STAFF_AUTHORIZATION_HEADER);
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

  const passkey = parsed.data.amr.some(m => Object.hasOwn(PASSKEY_AMR, m));
  const fresh =
    nowSeconds - parsed.data.auth_time <= STEP_UP_MAX_AGE_SECONDS &&
    parsed.data.auth_time <= nowSeconds + 60;
  if (!passkey || !fresh) {
    return { ok: false, kind: 'step_up_required' };
  }
  return {
    ok: true,
    staff: {
      sub: parsed.data.sub,
      sid: parsed.data.sid,
      jti: parsed.data.jti,
      authTimeSeconds: parsed.data.auth_time,
      amr: parsed.data.amr,
    },
  };
}

export async function verifyRevokeSubjectRequest(
  request: Request,
  verifier: Verifier<false>,
  waitUntil: WaitUntil
): Promise<WorkloadAuthResult> {
  return await verifyWebWorkloadToken(
    request,
    STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope,
    verifier,
    waitUntil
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
    signal ? { signal } : undefined
  );
  if (signal?.aborted) return { ok: false, retryAfterSeconds: 30 };
  if (read.kind !== 'token') {
    return { ok: false, retryAfterSeconds: read.retryAfterSeconds ?? 10 };
  }
  try {
    const res = await fetchImpl(`${config.webOrigin}${WEB_INTERNAL_READ_PROXY_ELIGIBILITY_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${read.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ subject }),
      redirect: 'manual',
      signal:
        signal === undefined
          ? AbortSignal.timeout(ELIGIBILITY_TIMEOUT_MS)
          : AbortSignal.any([signal, AbortSignal.timeout(ELIGIBILITY_TIMEOUT_MS)]),
    });
    if (!res.ok) return { ok: false, retryAfterSeconds: 10 };
    const parsed = InternalReadProxyEligibilityResponseSchema.safeParse(
      await res.json().catch(() => null)
    );
    if (!parsed.success) return { ok: false, retryAfterSeconds: 10 };
    return { ok: true, response: parsed.data };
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
    void eligibilityPromise.catch(() => undefined);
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
