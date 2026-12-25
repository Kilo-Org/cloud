import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  LOCAL_STS_ISSUER,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  STS_UTS_FEED_REVOCATION_READ,
  SecretCrudDecisionBindingSchema,
  type SecretCrudDecisionBinding,
} from '@kilocode/sts-contracts';
import {
  createVerifier,
  inspectBearerScope,
  type JwksSource,
  type RevocationFeedSource,
  type UtsBootstrapSource,
  type Verifier,
  type VerifierConfig,
  type WaitUntil,
} from '@kilocode/verify';
import {
  KILO_WEB_CLIENT_ID,
  UTS_ENDPOINTS,
  UtsClientAccessTokenClaimsSchema,
  feedReaderSources,
  isFreshPasskeyAuth,
  utsVerifierScopeRegistry,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { serveWorkerMint } from '../broker';
import type { Env, StsConfig } from '../env';
import { defaultMintAuthority, type MintAuthority } from '../tokens/mint';

/**
 * Verification of the staff member's own UTS access token (`X-Uts-Staff-Authorization`).
 *
 * The web BFF mints this token from the staff browser session (`kilo-web` client, scope
 * `sts:secret-crud` or `sts:secret-crud.approve`, five minutes, session-bound) and forwards
 * it; STS verifies it with `@kilocode/verify`'s verifier, whose key set and signed revocation
 * feed come from the `uts-feed` Worker's `FeedReader` entrypoint (the same sources every UTS
 * verifier uses). The route asks for `feed: 'refresh'` on every `/admin/secrets` call, so a
 * revoked session, subject, key or blocked account is seen without the old five-minute JWKS
 * cache window; a stale or unreachable feed fails closed as unavailable. The claims are then
 * narrowed here because this surface also needs `auth_time`/`amr` and the signed decision
 * binding, which the verifier's caller summary does not surface.
 */

export const STAFF_SCOPES = [STS_SECRET_CRUD.scope, STS_SECRET_CRUD_APPROVE.scope] as const;
export type StaffScope = (typeof STAFF_SCOPES)[number];
export const isStaffScope = (v: string): v is StaffScope => STAFF_SCOPES.some(s => s === v);
export const staffScopeRequiresDecisionBinding = (scope: StaffScope): boolean =>
  scope === STS_SECRET_CRUD_APPROVE.scope;

export type StaffDecisionBinding = SecretCrudDecisionBinding;

export type StaffIdentity = {
  sub: string;
  jti: string;
  sid: string;
  scope: string;
  decisionBinding?: StaffDecisionBinding;
  authTimeSeconds: number;
  amr: readonly string[];
};

export type StaffVerifyResult =
  | { ok: true; staff: StaffIdentity }
  | { ok: false; kind: 'rejected' | 'unavailable' };

/** The verify sources a staff verifier reads: the UTS key set, the feed and the bootstrap. */
export type StaffVerificationSources = {
  jwks: JwksSource;
  revocation: RevocationFeedSource;
  bootstrap?: UtsBootstrapSource;
};

/** The injectable core's deployment: one UTS environment, issuer and its sources. */
export type StaffVerification = {
  environment: VerifierConfig['environment'];
  issuer: string;
  sources: StaffVerificationSources;
  scope: string;
  waitUntil?: WaitUntil;
};

/** One verifier per binding + deployment; its key set and feed copy serve every call. */
const deploymentVerifiers = new WeakMap<FeedReaderBinding, Map<string, Verifier<false>>>();

function verifierFor(params: {
  environment: VerifierConfig['environment'];
  issuer: string;
  sources: StaffVerificationSources;
}): Verifier<false> {
  return createVerifier({
    audience: STS_SECRET_CRUD.audience,
    environment: params.environment,
    uts: {
      issuer: params.issuer,
      jwks: params.sources.jwks,
      revocation: params.sources.revocation,
      ...(params.sources.bootstrap === undefined ? {} : { bootstrap: params.sources.bootstrap }),
      scopeRegistry: utsVerifierScopeRegistry(),
    },
  });
}

async function verifyWith(
  verifier: Verifier<false>,
  token: string,
  scope: string,
  waitUntil: WaitUntil | undefined
): Promise<StaffVerifyResult> {
  const result = await verifier.verify(
    `Bearer ${token}`,
    { issuer: 'uts', scope, requiresSession: true, feed: 'refresh' },
    { waitUntil: waitUntil ?? (() => undefined) }
  );
  if (!result.ok) {
    // A missing or stale key set or feed is retryable; every other refusal is a bad token.
    return { ok: false, kind: result.status === 503 ? 'unavailable' : 'rejected' };
  }
  if (
    result.credential !== 'access_token' ||
    result.issuerKind !== 'uts' ||
    result.caller.kind !== 'user'
  ) {
    return { ok: false, kind: 'rejected' };
  }
  const claims = UtsClientAccessTokenClaimsSchema.safeParse(result.claims);
  if (!claims.success) return { ok: false, kind: 'rejected' };
  const { sub, jti, sid, scope: claimScope, auth_time, amr, decision_binding } = claims.data;
  if (
    claims.data.client_id !== KILO_WEB_CLIENT_ID ||
    claims.data.aud !== STS_SECRET_CRUD.audience ||
    !isStaffScope(claimScope) ||
    sid === undefined ||
    auth_time === undefined ||
    amr === undefined
  ) {
    return { ok: false, kind: 'rejected' };
  }
  let binding: StaffDecisionBinding | undefined;
  if (decision_binding !== undefined) {
    const parsedBinding = SecretCrudDecisionBindingSchema.safeParse(decision_binding);
    if (!parsedBinding.success) return { ok: false, kind: 'rejected' };
    binding = parsedBinding.data;
  }
  // The approve scope requires an approval decision binding; the base scope allows either no
  // binding (non-write routes) or a blind-write digest binding (required by execute-write).
  if (staffScopeRequiresDecisionBinding(claimScope)) {
    if (binding === undefined || binding.action === SECRET_CRUD_EXECUTE_WRITE_ACTION) {
      return { ok: false, kind: 'rejected' };
    }
  } else if (binding !== undefined && binding.action !== SECRET_CRUD_EXECUTE_WRITE_ACTION) {
    return { ok: false, kind: 'rejected' };
  }
  return {
    ok: true,
    staff: {
      sub,
      jti,
      sid,
      scope: claimScope,
      ...(binding === undefined ? {} : { decisionBinding: binding }),
      authTimeSeconds: auth_time,
      amr,
    },
  };
}

/** Injectable core: verifies against the supplied sources and the route's exact scope. */
export async function verifyStaffTokenWith(
  token: string,
  params: StaffVerification
): Promise<StaffVerifyResult> {
  return verifyWith(
    verifierFor({
      environment: params.environment,
      issuer: params.issuer,
      sources: params.sources,
    }),
    token,
    params.scope,
    params.waitUntil
  );
}

/** The workload STS mints its own `FeedReader` token as (`policy/sts.yaml`). */
const STS_WORKLOAD = 'sts';
/** A cached feed token is renewed this long before its `exp`. */
const FEED_TOKEN_RENEW_BEFORE_SECONDS = 30;

type FeedToken = { token: string; expiresAt: number };
type PendingFeedMint = { promise: Promise<FeedToken>; waiters: number };

/**
 * STS's own `FeedReader` token, minted in-process under its `sts` policy (no network hop back
 * into itself) and held until 30 seconds before `exp`; concurrent renewals share one mint. A
 * refused or unavailable mint throws, so the feed read fails closed as unavailable.
 *
 * `verifyUtsStaffToken` enters a fresh request scope, so two requests never join each other's
 * in-flight mint; a direct caller without a request scope coalesces by its `AbortSignal`.
 */
const activeFeedWaitUntil = new AsyncLocalStorage<WaitUntil>();
const activeFeedScope = new AsyncLocalStorage<object>();

/**
 * Waits for `promise`, but settles with `signal.reason` as soon as the signal aborts and removes
 * the abort listener on every outcome.
 */
function awaitFeedMint(promise: Promise<FeedToken>, signal: AbortSignal): Promise<FeedToken> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise, aborted.promise]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

export function stsFeedAuth(
  env: Env,
  config: StsConfig,
  authority: MintAuthority = defaultMintAuthority
): (signal: AbortSignal) => Promise<string> {
  let cached: FeedToken | null = null;
  const pendingByScope = new WeakMap<object, PendingFeedMint>();
  const mint = async (): Promise<FeedToken> => {
    const waitUntil =
      activeFeedWaitUntil.getStore() ?? (promise => void promise.catch(() => undefined));
    const result = await serveWorkerMint(
      env,
      config,
      STS_WORKLOAD,
      { tokens: [STS_UTS_FEED_REVOCATION_READ] },
      waitUntil,
      authority
    );
    const issued = result.status === 'ok' ? result.tokens[0] : undefined;
    if (issued?.status !== 'issued') {
      const detail = issued?.status === 'denied' ? issued.reason : result.status;
      throw new Error(`sts: feed token mint failed (${detail})`);
    }
    const next = { token: issued.token, expiresAt: issued.expiresAt };
    if (cached === null || next.expiresAt > cached.expiresAt) cached = next;
    return next;
  };
  const beginMint = (scope: object): PendingFeedMint => {
    const promise = mint();
    const entry: PendingFeedMint = { promise, waiters: 0 };
    const forget = () => {
      if (pendingByScope.get(scope) === entry) pendingByScope.delete(scope);
    };
    // Consume a settled promise's rejection even after every waiter has left, and drop the
    // entry once it settles so nobody can join a completed mint.
    void promise.then(forget, forget);
    pendingByScope.set(scope, entry);
    return entry;
  };
  return async signal => {
    signal.throwIfAborted();
    const now = Math.floor(Date.now() / 1000);
    if (cached !== null && cached.expiresAt - FEED_TOKEN_RENEW_BEFORE_SECONDS > now) {
      return cached.token;
    }
    const scope: object = activeFeedScope.getStore() ?? signal;
    const entry = pendingByScope.get(scope) ?? beginMint(scope);
    entry.waiters += 1;
    try {
      return (await awaitFeedMint(entry.promise, signal)).token;
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0 && pendingByScope.get(scope) === entry) {
        pendingByScope.delete(scope);
      }
    }
  };
}

export async function verifyUtsStaffToken(
  token: string,
  env: Env,
  config: StsConfig,
  waitUntil?: WaitUntil
): Promise<StaffVerifyResult> {
  const feed: FeedReaderBinding | undefined = env.UTS_FEED;
  // No feed binding: a token this deployment cannot check is never admitted.
  if (feed === undefined) return { ok: false, kind: 'unavailable' };
  // The scope is read without its signature only to pick the verifier route; the verifier
  // re-checks it from the signed claims, and the route gate in `serve.ts` enforces the exact
  // scope each path accepts.
  const presented = inspectBearerScope(`Bearer ${token}`)?.scopeHint;
  if (presented === null || presented === undefined || !isStaffScope(presented)) {
    return { ok: false, kind: 'rejected' };
  }
  // A local STS deployment runs against the development UTS, the same pairing `uts-feed-local`
  // uses, whatever environment a test config names.
  const local = config.issuer === LOCAL_STS_ISSUER;
  const environment: VerifierConfig['environment'] = local ? 'development' : config.environment;
  const issuer = UTS_ENDPOINTS[environment].issuer;
  const key = `${environment}:${issuer}`;
  let byKey = deploymentVerifiers.get(feed);
  if (byKey === undefined) {
    byKey = new Map();
    deploymentVerifiers.set(feed, byKey);
  }
  let verifier = byKey.get(key);
  if (verifier === undefined) {
    // Production reads the feed with STS's own token; a non-production or local STS reads it
    // tokenless, as every non-production worker does (`stsFeedAuthFromEnv`).
    const sources = feedReaderSources(
      feed,
      !local && environment === 'production' ? stsFeedAuth(env, config) : undefined
    );
    verifier = verifierFor({
      environment,
      issuer,
      sources: {
        jwks: sources.jwks,
        revocation: sources.feed,
        bootstrap: sources.bootstrap,
      },
    });
    byKey.set(key, verifier);
  }
  return activeFeedScope.run({}, () =>
    waitUntil
      ? activeFeedWaitUntil.run(waitUntil, () => verifyWith(verifier, token, presented, waitUntil))
      : verifyWith(verifier, token, presented, waitUntil)
  );
}

/**
 * Whether this staff token may approve: on the configured super-admin allowlist, with a
 * passkey `amr` and an `auth_time` inside the fresh step-up window.
 */
export function approverRefusal(
  staff: StaffIdentity,
  superAdmins: readonly string[],
  nowSeconds: number
): 'not_super_admin' | 'step_up_stale' | null {
  if (!superAdmins.includes(staff.sub)) return 'not_super_admin';
  return isFreshPasskeyAuth(
    staff.amr,
    staff.authTimeSeconds,
    APPROVER_STEP_UP_MAX_AGE_SECONDS,
    nowSeconds
  )
    ? null
    : 'step_up_stale';
}
