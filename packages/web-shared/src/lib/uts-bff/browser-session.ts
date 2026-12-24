import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  BROWSER_SESSION_COALESCABLE_SCOPES,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_WEB_CALLBACK_PATH,
  KILO_WEB_CLIENT_ID,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD_SCOPE,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_RECOVERY_REQUEST_PARAM,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_BROWSER_SESSION_READ_SCOPE,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_ENDPOINTS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
  firstPartyClient,
  isKiloWebLoopbackRedirect,
  utsScopeEntry,
  type UtsAccessTokenClaims,
  type UtsEnvironment,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import type { User } from '@kilocode/db/schema';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  resolveSsoAuthorityForDomain,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { findUserWithSsoAuthority } from '@kilocode/web-shared/lib/uts-bff/user-sso-authority';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
  browserSessionReadEpoch,
  bumpBrowserSessionReadEpoch,
  cookieValues,
  isBrowserSessionBindingCurrent,
  isLiveRequestSession,
  MAX_RETIRED_HANDLES,
  NEXTAUTH_SESSION_COOKIE,
  utsBrowserSessionEnvironment,
  utsBrowserSessionServingEnvironment,
  type BrowserSessionCookieNames,
  type RequestSessionMintSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createKiloWebClient,
  type AccountTokenTarget,
  type BrowserSession,
  type KiloWebClient,
  type KiloWebOutcome,
} from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { kiloWebSigningKeyProvider } from '@kilocode/web-shared/lib/uts-bff/kilo-web-key';
import { utsErrorCodeOr } from '@kilocode/web-shared/lib/uts-bff/authority-error';
import type { SignInRoutingHint } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import {
  renderUtsHandoffPage,
  renderUtsHtmlPage,
  utsHandoffSecurityHeaders,
  utsHtmlSecurityHeaders,
  type UtsHandoffPageSpec,
  type UtsHtmlPageSpec,
} from '@kilocode/web-shared/lib/uts-bff/html-page';
export type { UtsHandoffPageSpec, UtsHtmlPageSpec };

/**
 * The browser sign-in of the web BFF `kilo-web` (design 5.1, 5.4, 5.5): an OAuth 2.1 authorization
 * code request with PKCE S256 to the environment's UTS issuer, its callback on the fixed redirect
 * URI that `UTS_FIRST_PARTY_CLIENTS` registers, the session read and the session end.
 *
 * The pending sign-in lives only in a short HTTP-only transaction cookie; the browser session lives
 * in UTS, and the browser holds only an HTTP-only cookie with the opaque session handle and the
 * pepper binding (`browser-session-config.ts`). No token reaches the browser: the exchange's access
 * token is dropped. A browser holds one session family: an accepted sign-in retires its NextAuth
 * session cookies, and from then on its UTS cookie alone decides who it is. Every result here that
 * carries a `Set-Cookie` value or a handle is never logged; every other member is a code.
 */

/** UTS moves the idle clock at most every 5 minutes; the BFF asks at most every 10. */
const TOUCH_AFTER_SECONDS = 10 * 60;
/** Design 5.3: a browser session lives 14 days idle. */
const IDLE_LIFETIME_SECONDS = UTS_BROWSER_SESSION_IDLE_SECONDS;

const RandomValueSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const PepperBindingSchema = z.union([z.literal('none'), RandomValueSchema]);
/** A UTS authorization code is opaque; this bounds what the callback forwards. */
const CODE_PATTERN = /^[\x21-\x7e]{1,1024}$/;
const MAX_RETURN_PATH_LENGTH = 2048;
/**
 * One `/`, then unencoded RFC 3986 path characters not starting with `/`, then an optional query
 * whose every `%` starts a valid escape. A `%` in the path, a backslash, `//`, a fragment and
 * whitespace are refused rather than decoded, because browsers and servers decode them differently.
 */
const RETURN_PATH_PATTERN =
  /^\/(?:[\w\-.~!$&'()*+,;=:@][\w\-.~!$&'()*+,;=:@/]*)?(?:\?(?:[\w\-.~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?$/;
const RETURN_PATH_BASE = 'https://return-path.invalid';

/**
 * `candidate` when it is a canonical page path on the app origin, else null. Dot segments and
 * `/api` paths in any case are refused: a GET that follows a sign-in must not reach an API route.
 */
export function safeReturnPath(candidate: string): string | null {
  if (candidate.length > MAX_RETURN_PATH_LENGTH || !RETURN_PATH_PATTERN.test(candidate)) {
    return null;
  }
  const queryStart = candidate.indexOf('?');
  const path = queryStart === -1 ? candidate : candidate.slice(0, queryStart);
  if (path.split('/').some(segment => segment === '.' || segment === '..')) return null;
  const lowerPath = path.toLowerCase();
  if (lowerPath === '/api' || lowerPath.startsWith('/api/')) return null;
  const url = new URL(candidate, RETURN_PATH_BASE);
  return url.origin === RETURN_PATH_BASE && url.pathname + url.search === candidate
    ? candidate
    : null;
}

/** Where this deployment's browser sessions live; null when they are off here. */
export type BrowserSessionSetup = {
  environment: UtsEnvironment;
  issuer: string;
  /** The one `kilo-web` redirect URI UTS registers for this environment. */
  redirectUri: string;
  /** The origin of `redirectUri`: the only origin that starts, completes and ends a sign-in. */
  appOrigin: string;
  cookies: BrowserSessionCookieNames;
  client: KiloWebClient;
};

type BrowserSessionCaches = {
  defaultBrowserSessionSetups: Map<
    string,
    { runtime: Readonly<Record<string, string | undefined>>; setup: BrowserSessionSetup }
  >;
  sessionReadCache: Map<string, SessionReadCacheEntry>;
  sessionReadLoads: Map<string, PendingSessionRead>;
  activeTouchMarkers: Map<string, Set<ActiveTouchMarker>>;
  sessionTokens: Map<string, PendingSessionToken>;
};

declare global {
  var __kiloBrowserSessionCaches: BrowserSessionCaches | undefined;
}

function getBrowserSessionCaches(): BrowserSessionCaches {
  globalThis.__kiloBrowserSessionCaches ??= {
    defaultBrowserSessionSetups: new Map<
      string,
      { runtime: Readonly<Record<string, string | undefined>>; setup: BrowserSessionSetup }
    >(),
    sessionReadCache: new Map<string, SessionReadCacheEntry>(),
    sessionReadLoads: new Map<string, PendingSessionRead>(),
    activeTouchMarkers: new Map<string, Set<ActiveTouchMarker>>(),
    sessionTokens: new Map<string, PendingSessionToken>(),
  };
  return globalThis.__kiloBrowserSessionCaches;
}

const browserSessionCaches = getBrowserSessionCaches();
const defaultBrowserSessionSetups = browserSessionCaches.defaultBrowserSessionSetups;
const sessionReadCache = browserSessionCaches.sessionReadCache;
const sessionReadLoads = browserSessionCaches.sessionReadLoads;
const activeTouchMarkers = browserSessionCaches.activeTouchMarkers;
const sessionTokens = browserSessionCaches.sessionTokens;

export function browserSessionSetup(
  runtime: Readonly<Record<string, string | undefined>> = process.env,
  fetchImpl?: typeof fetch,
  mode: 'issue' | 'existing' = 'issue'
): BrowserSessionSetup | null {
  const environment =
    mode === 'issue'
      ? utsBrowserSessionEnvironment(runtime)
      : utsBrowserSessionServingEnvironment(runtime);
  if (environment === null) return null;
  const registered = firstPartyClient(KILO_WEB_CLIENT_ID);
  if (registered?.kind !== 'confidential_web') return null;
  // Local development moves the Web app with a port offset (and `APP_URL_OVERRIDE` may point it
  // at another loopback address), so the dev callback follows the app's own origin. The issuer
  // accepts that origin only in development; every deployed environment keeps the registered URI,
  // and `isAppOriginRequest` still requires this exact origin.
  const { issuer } = UTS_ENDPOINTS[environment];
  const [registeredRedirect, ...otherRedirects] = registered.redirectUris[environment];
  const developmentOrigin =
    environment === 'development'
      ? (runtime.APP_URL_OVERRIDE ?? `http://localhost:${runtime.PORT ?? '3000'}`)
      : null;
  const redirectUri =
    developmentOrigin === null
      ? registeredRedirect
      : `${new URL(developmentOrigin).origin}${KILO_WEB_CALLBACK_PATH}`;
  if (
    redirectUri === undefined ||
    (developmentOrigin === null && otherRedirects.length > 0) ||
    (developmentOrigin !== null && !isKiloWebLoopbackRedirect(redirectUri))
  ) {
    return null;
  }
  // Memoize default process.env setups (key provider still reads STS secret dynamically on each call).
  const cacheKey =
    runtime === process.env && fetchImpl === undefined
      ? `${mode}\n${environment}\n${issuer}\n${redirectUri}`
      : null;
  if (cacheKey !== null) {
    const existing = defaultBrowserSessionSetups.get(cacheKey);
    if (existing !== undefined && existing.runtime === runtime) return existing.setup;
  }
  const setup: BrowserSessionSetup = {
    environment,
    issuer,
    redirectUri,
    appOrigin: new URL(redirectUri).origin,
    cookies: browserSessionCookieNames(environment),
    client: createKiloWebClient({
      environment,
      issuer,
      signingKey: kiloWebSigningKeyProvider(environment, runtime),
      fetch: fetchImpl,
    }),
  };
  if (cacheKey !== null) defaultBrowserSessionSetups.set(cacheKey, { runtime, setup });
  return setup;
}

/** The setup for serving an already-established session, without new issuance. */
export function existingBrowserSessionSetup(
  runtime: Readonly<Record<string, string | undefined>> = process.env,
  fetchImpl?: typeof fetch
): BrowserSessionSetup | null {
  return browserSessionSetup(runtime, fetchImpl, 'existing');
}

export type MintFromRequestSessionInput = {
  /** Null or absent when the request's auth was not a scoped UTS browser session. */
  session: RequestSessionMintSession | undefined;
  userId: string;
  webSessionId: string;
  target: AccountTokenTarget;
  /** The setup the caller already built; the existing-session setup is the default. */
  setup?: BrowserSessionSetup | null;
  /** Bounds the UTS mint; defaults to the client call budget when absent. */
  signal?: AbortSignal;
  /**
   * Enforces the rolled-back-issuer deadline guard: a mint whose issuer omitted
   * `session_deadline` is refused instead of being bounded by the session's own
   * expiry alone. Resource-token routes set this; the other mint callers keep
   * serving a rolled-back issuer.
   */
  requireSessionDeadline?: boolean;
};

/**
 * `issued`: the one canonical UTS account token for this session. `invalid_session`: the handle
 * names no live session (or this auth carried no scoped UTS session). `retryable`: UTS or the key
 * asked for a retry. `refused`: UTS refused the target (`denied`), or no usable token came back
 * (`unavailable`).
 */
export type MintFromRequestSessionOutcome =
  | { kind: 'issued'; token: string; expiresAt: string; claims: UtsAccessTokenClaims }
  | { kind: 'invalid_session' }
  | { kind: 'retryable'; retryAfterSeconds: number | null; reason?: string }
  | {
      kind: 'refused';
      reason: 'denied' | 'unavailable' | 'invalid_request';
      /** UTS's stable error code when it named one. */
      error?: string;
      /** Typed internal failure reason from the UTS client when the call failed. */
      detail?:
        | 'refused'
        | 'redirect'
        | 'upstream_error'
        | 'malformed_response'
        | 'client_key_invalid';
      /** The first mint claim that did not carry as expected. */
      rejectedClaim?: string;
    };

type IssuedSessionToken = Extract<MintFromRequestSessionOutcome, { kind: 'issued' }>;
type PendingSessionToken = {
  sessionKey: string;
  promise: Promise<MintFromRequestSessionOutcome>;
  controller?: AbortController;
  waiters: number;
  /** Set only when this session handle is authoritatively invalidated mid-mint. */
  invalidated: boolean;
};

const MAX_SESSION_TOKENS = 256;

// Opt in only ordinary polling and service access. New scopes, privileged actions,
// account/staff credentials and one-time confirmations always mint against UTS.
// Coalescing covers only an in-flight burst; every sequential call mints live against
// UTS so prepared authority holds and live org-membership/SSO/role checks always run.
function canCoalesceSessionToken(target: AccountTokenTarget): boolean {
  if (
    target.confirmationCode !== undefined ||
    target.revokeKid !== undefined ||
    target.recoveryClear !== undefined ||
    target.secretCrudWrite !== undefined ||
    target.readProxyMint !== undefined ||
    target.org !== undefined ||
    !BROWSER_SESSION_COALESCABLE_SCOPES.has(target.scope)
  )
    return false;
  const entry = utsScopeEntry(target.scope);
  return (
    entry !== null &&
    !entry.stepUp &&
    !entry.privileged &&
    entry.subjects.kind !== 'staff' &&
    entry.subjects.kind !== 'org_member'
  );
}

async function awaitSessionToken(
  key: string,
  pending: PendingSessionToken,
  signal?: AbortSignal
): Promise<MintFromRequestSessionOutcome> {
  const controller = pending.controller;
  if (controller !== undefined) pending.waiters += 1;
  let onAbort: (() => void) | undefined;
  try {
    if (signal === undefined) return await pending.promise;
    const aborted = Promise.withResolvers<MintFromRequestSessionOutcome>();
    onAbort = () =>
      aborted.resolve({ kind: 'retryable', reason: 'timeout', retryAfterSeconds: null });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return await Promise.race([pending.promise, aborted.promise]);
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    if (controller !== undefined) {
      pending.waiters -= 1;
      if (pending.waiters === 0 && signal?.aborted && sessionTokens.get(key) === pending) {
        sessionTokens.delete(key);
        controller.abort();
      }
    }
  }
}

function claimsOf(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

/**
 * The one mint from an already-resolved request session. It re-reads neither the authority nor
 * the issuer's session: the auth boundary resolved both. Every result proves the same claims —
 * this issuer and environment, the `kilo-web` client, the target's audience and scope, the very
 * web session and account, no delegation or bot marking, and a lifetime the issuer capped at the
 * session's own deadline. A caller maps the outcome to its response; no caller re-verifies claims.
 */
export async function mintFromRequestSession(
  input: MintFromRequestSessionInput
): Promise<MintFromRequestSessionOutcome> {
  const setup = input.setup === undefined ? existingBrowserSessionSetup() : input.setup;
  if (setup === null) return { kind: 'refused', reason: 'unavailable' };
  const session = input.session;
  if (!isLiveRequestSession(session)) {
    return { kind: 'invalid_session' };
  }
  if (input.signal?.aborted) {
    return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
  }
  if (!canCoalesceSessionToken(input.target)) return mintSessionToken(setup, session, input);

  // Include the authority epoch in the coalescing key so a caller arriving after an
  // authority hold or write never joins a mint that started before it, while pre-bump
  // callers still receive their issued token unless their own handle was invalidated.
  const epoch = browserSessionReadEpoch();
  const sessionKey = sessionReadKey(setup, session.handle);
  const target = input.target;
  const key = JSON.stringify([
    sessionKey,
    input.userId,
    input.webSessionId,
    target.scope,
    target.org,
    target.cloudSession,
    target.revokeKid,
    target.recoveryClear,
    target.secretCrudWrite,
    target.readProxyMint,
    target.inheritedMembership,
    input.requireSessionDeadline === true,
    session.generation,
    session.expiresAt,
    epoch,
  ]);
  const cached = sessionTokens.get(key);
  if (cached !== undefined) {
    return await awaitSessionToken(key, cached, input.signal);
  }

  if (sessionTokens.size >= MAX_SESSION_TOKENS) {
    return mintSessionToken(setup, session, input);
  }

  // An individual caller's abort only ends its own wait. The shared mint
  // aborts when no callers are left, or at the client's own budget.
  const controller = input.signal === undefined ? undefined : new AbortController();
  const pending: PendingSessionToken = {
    sessionKey,
    controller,
    waiters: 0,
    invalidated: false,
    promise: mintSessionToken(setup, session, input, controller?.signal)
      .then((outcome): MintFromRequestSessionOutcome =>
        outcome.kind === 'issued' && pending.invalidated
          ? { kind: 'retryable', retryAfterSeconds: null }
          : outcome
      )
      .finally(() => {
        if (sessionTokens.get(key) === pending) sessionTokens.delete(key);
      }),
  };
  sessionTokens.set(key, pending);
  return await awaitSessionToken(key, pending, input.signal);
}

async function mintSessionToken(
  setup: BrowserSessionSetup,
  session: RequestSessionMintSession,
  input: MintFromRequestSessionInput,
  signal = input.signal
): Promise<MintFromRequestSessionOutcome> {
  const minted = await setup.client.mintAccountTokenWithDeadline(
    session.handle,
    input.target,
    signal
  );
  if (minted.kind === 'invalid_session') {
    invalidateSessionRead(sessionReadKey(setup, session.handle));
    return { kind: 'invalid_session' };
  }
  if (minted.kind === 'retryable') {
    if (minted.reason === 'account_held') forgetHeldSessionRead(setup, session.handle);
    return {
      kind: 'retryable',
      retryAfterSeconds: minted.retryAfterSeconds,
      reason: minted.reason,
    };
  }
  if (minted.kind !== 'ok') {
    const refusal: Extract<MintFromRequestSessionOutcome, { kind: 'refused' }> = {
      kind: 'refused',
      reason:
        minted.httpStatus === 403
          ? 'denied'
          : minted.httpStatus === 400
            ? 'invalid_request'
            : 'unavailable',
      detail: minted.reason,
      ...(minted.error === null ? {} : { error: minted.error }),
    };
    return refusal;
  }
  const { token, sessionDeadline } = minted.value;
  const claims = claimsOf(token);
  const now = Math.floor(Date.now() / 1000);
  let rejectedClaim: string | undefined;
  if (claims === undefined) {
    return { kind: 'refused', reason: 'unavailable', rejectedClaim: 'unreadable' };
  }
  if (claims.iss !== setup.issuer) rejectedClaim = 'iss';
  else if (claims.env !== setup.environment) rejectedClaim = 'env';
  else if (claims.client_id !== KILO_WEB_CLIENT_ID) rejectedClaim = 'client_id';
  else if (claims.aud !== audienceOfScope(input.target.scope)) rejectedClaim = 'aud';
  else if (claims.scope !== input.target.scope) rejectedClaim = 'scope';
  else if (claims.org !== input.target.org) rejectedClaim = 'org';
  else if (
    input.target.cloudSession !== undefined &&
    claims.cloud_session !== input.target.cloudSession
  ) {
    rejectedClaim = 'cloud_session';
  } else if (
    (input.target.scope === UTS_KEYS_REVOKE_KID_SCOPE || input.target.revokeKid !== undefined) &&
    (input.target.revokeKid === undefined ||
      claims.decision_binding === undefined ||
      claims.decision_binding.action !== 'revoke_kid' ||
      claims.decision_binding.kid !== input.target.revokeKid)
  ) {
    rejectedClaim = 'decision_binding';
  } else if (
    (input.target.scope === UTS_RECOVERY_CLEAR_SCOPE || input.target.recoveryClear !== undefined) &&
    (input.target.scope !== UTS_RECOVERY_CLEAR_SCOPE ||
      input.target.recoveryClear === undefined ||
      claims.decision_binding === undefined ||
      claims.decision_binding.action !== 'recovery_clear' ||
      claims.decision_binding.subject !== input.target.recoveryClear.subject ||
      claims.decision_binding.operation_id !== input.target.recoveryClear.operation_id)
  ) {
    rejectedClaim = 'decision_binding';
  } else if (
    input.target.secretCrudWrite !== undefined &&
    input.target.scope !== STS_SECRET_CRUD_SCOPE
  ) {
    rejectedClaim = 'decision_binding';
  } else if (
    input.target.scope === STS_SECRET_CRUD_SCOPE &&
    claims.decision_binding !== undefined &&
    (input.target.secretCrudWrite === undefined ||
      claims.decision_binding.action !== SECRET_CRUD_EXECUTE_WRITE_ACTION ||
      claims.decision_binding.request_id !== input.target.secretCrudWrite.request_id ||
      claims.decision_binding.value_sha256 !== input.target.secretCrudWrite.value_sha256)
  ) {
    rejectedClaim = 'decision_binding';
  } else if (
    input.target.readProxyMint !== undefined &&
    input.target.scope !== INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
  ) {
    rejectedClaim = 'decision_binding';
  } else if (
    input.target.scope === INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE &&
    claims.decision_binding !== undefined &&
    (input.target.readProxyMint === undefined ||
      claims.decision_binding.action !== 'read_proxy_mint' ||
      claims.decision_binding.service !== input.target.readProxyMint.service ||
      claims.decision_binding.ttl_days !== input.target.readProxyMint.ttl_days ||
      claims.decision_binding.params_hash !== input.target.readProxyMint.params_hash)
  ) {
    rejectedClaim = 'decision_binding';
  } else if (claims.sid !== input.webSessionId) rejectedClaim = 'sid';
  else if (claims.sub !== input.userId) rejectedClaim = 'sub';
  else if (claims.act !== undefined) rejectedClaim = 'act';
  else if (claims.req !== undefined) rejectedClaim = 'req';
  else if (claims.bot_user !== undefined) rejectedClaim = 'bot_user';
  else if (claims.exp <= now || claims.exp > session.expiresAt) rejectedClaim = 'exp';
  else if (sessionDeadline === null ? input.requireSessionDeadline : claims.exp > sessionDeadline) {
    rejectedClaim = 'session_deadline';
  }

  if (rejectedClaim !== undefined) return { kind: 'refused', reason: 'unavailable', rejectedClaim };
  const outcome: IssuedSessionToken = {
    kind: 'issued',
    token,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    claims,
  };
  return outcome;
}

/**
 * `started`: UTS opened the Tier A `method_add` pass of this very session and answered the
 * issuer link-start URL the browser follows. `invalid_session`: the handle names no live session
 * (or this auth carried no scoped UTS session). `retryable`: UTS or the key asked for a retry.
 * `unavailable`: anything else; nothing about the session.
 */
export type StartUtsBrowserMethodAddOutcome =
  | { kind: 'started'; linkStartUrl: string; expiresAt: number }
  | { kind: 'invalid_session' }
  | { kind: 'retryable'; retryAfterSeconds: number | null }
  | { kind: 'unavailable' };

/**
 * Starts a sign-in method link through UTS for the request's scoped UTS browser session. The
 * caller has already verified the emailed change code bound to this session: UTS records that
 * proof on the pass it opens, and binds the answered handoff to that pass, this session, its
 * account, `provider` and `returnPath`.
 */
export async function startUtsBrowserMethodAdd(input: {
  session: RequestSessionMintSession | undefined;
  provider: UtsOAuthProvider;
  returnPath: string;
  setup?: BrowserSessionSetup | null;
}): Promise<StartUtsBrowserMethodAddOutcome> {
  const setup = input.setup === undefined ? existingBrowserSessionSetup() : input.setup;
  if (setup === null) return { kind: 'unavailable' };
  const session = input.session;
  if (!isLiveRequestSession(session)) {
    return { kind: 'invalid_session' };
  }
  const started = await setup.client.startMethodAdd(session.handle, {
    provider: input.provider,
    returnPath: input.returnPath,
  });
  if (started.kind === 'ok') {
    return {
      kind: 'started',
      linkStartUrl: started.value.link_start_url,
      expiresAt: started.value.expires_at,
    };
  }
  if (started.kind === 'invalid_session') {
    invalidateSessionRead(sessionReadKey(setup, session.handle));
    return { kind: 'invalid_session' };
  }
  if (started.kind === 'retryable') {
    if (started.reason === 'account_held') forgetHeldSessionRead(setup, session.handle);
    return { kind: 'retryable', retryAfterSeconds: started.retryAfterSeconds };
  }
  return { kind: 'unavailable' };
}

/** The address `next dev` binds in local development (`scripts/dev.sh`), which its URLs carry. */
const DEVELOPMENT_BIND_HOSTNAME = '0.0.0.0';

/**
 * Whether the request addressed `setup.appOrigin`. Its URL must name that origin exactly, and
 * every `Host`, `X-Forwarded-Host` and `X-Forwarded-Proto` it carries must agree with it: a
 * conflicting signal is refused, never substituted. One exception, in development only: `next dev`
 * builds the URL from its bind address (`0.0.0.0` by default or `127.0.0.1` when explicitly bound).
 * The scheme and port must match, and a host signal must name the registered loopback host.
 */
export function isAppOriginRequest(
  setup: BrowserSessionSetup,
  request: Request,
  url: URL
): boolean {
  const app = new URL(setup.appOrigin);
  const exact = url.origin === setup.appOrigin;
  const developmentBind =
    setup.environment === 'development' &&
    url.protocol === app.protocol &&
    (url.hostname === DEVELOPMENT_BIND_HOSTNAME ||
      (url.hostname === '127.0.0.1' && process.env.NEXT_DEV_HOSTNAME === '127.0.0.1')) &&
    url.port === app.port;
  if (!exact && !developmentBind) return false;
  const proto = request.headers.get('x-forwarded-proto');
  if (proto !== null && `${proto}:` !== app.protocol) return false;
  const hosts = [request.headers.get('x-forwarded-host'), request.headers.get('host')];
  if (hosts.some(host => host !== null && host !== app.host)) return false;
  return exact || hosts.includes(app.host);
}

/**
 * Whether a state-changing request is a submission from the app origin to the app origin: the
 * request addressed `setup.appOrigin` (`isAppOriginRequest`), and its `Origin` is exactly that
 * origin, scheme and port included. Without `Origin`, `Sec-Fetch-Site: same-origin` stands in for
 * it. Any other origin, `Origin: null` and a request with neither signal are refused.
 */
export function isAppOriginSubmission(setup: BrowserSessionSetup, request: Request): boolean {
  if (!isAppOriginRequest(setup, request, new URL(request.url))) return false;
  const origin = request.headers.get('origin');
  if (origin !== null) return origin === setup.appOrigin;
  return request.headers.get('sec-fetch-site') === 'same-origin';
}

/**
 * Whether this request is a speculative fetch (a prefetch or prerender), which must never start a
 * transaction. Next's router marks its own prefetches; the Fetch Metadata and `Purpose` headers
 * cover the browser's own speculation.
 */
export function isSpeculativeHeaders(headers: Pick<Headers, 'get'>): boolean {
  if (headers.get('next-router-prefetch') === '1') return true;
  if (headers.get('x-middleware-prefetch') === '1') return true;
  const purpose = `${headers.get('sec-purpose') ?? ''},${headers.get('purpose') ?? ''}`;
  return purpose.split(',').some(value => /^\s*(?:prefetch|prerender)/i.test(value));
}

export function isSpeculativeRequest(request: Request): boolean {
  if (request.method === 'HEAD') return true;
  return isSpeculativeHeaders(request.headers);
}

/** `Lax` keeps the cookies on the top-level GET back from UTS, and off cross-site posts. */
function cookie(setup: BrowserSessionSetup, name: string, value: string, maxAge: number): string {
  const secure = setup.environment === 'development' ? '' : '; Secure';
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly${secure}; SameSite=Lax`;
}

export function clearedCookie(setup: BrowserSessionSetup, name: string): string {
  return cookie(setup, name, '', 0);
}

/**
 * Expires every NextAuth session cookie the request carries, chunks included, with NextAuth's own
 * attributes (`Path=/`, HttpOnly, Lax, Secure under the `__Secure-` prefix), so the browser keeps
 * one session family. Only names the request sent are expired.
 */
export function retiredNextAuthSessionCookies(cookieHeader: string | null): string[] {
  const names = new Set<string>();
  for (const pair of (cookieHeader ?? '').split(';')) {
    const name = pair.slice(0, Math.max(pair.indexOf('='), 0)).trim();
    if (NEXTAUTH_SESSION_COOKIE.test(name)) names.add(name);
  }
  return [...names].map(name => {
    const secure = name.startsWith('__Secure-') ? '; Secure' : '';
    return `${name}=; Path=/; Max-Age=0; HttpOnly${secure}; SameSite=Lax`;
  });
}

/**
 * What a response's `Set-Cookie` value does to the NextAuth session cookie (any chunk): `issue`
 * writes a session, `expire` clears one; null for any other cookie.
 */
export function nextAuthSessionCookieWrite(setCookie: string): 'issue' | 'expire' | null {
  const [pair = '', ...attributes] = setCookie.split(';');
  const separator = pair.indexOf('=');
  if (separator === -1 || !NEXTAUTH_SESSION_COOKIE.test(pair.slice(0, separator).trim())) {
    return null;
  }
  const expired =
    pair.slice(separator + 1).trim() === '' ||
    attributes.some(attribute => /^\s*max-age\s*=\s*(?:0+|-\d+)\s*$/i.test(attribute));
  return expired ? 'expire' : 'issue';
}

/**
 * Expires the session cookies that the request carried after UTS confirms sign-out.
 * An older NextAuth session must not answer after the UTS session ends.
 */
function endedSessionCookies(setup: BrowserSessionSetup, cookieHeader: string | null): string[] {
  return [
    ...(cookieValues(cookieHeader, setup.cookies.session).length === 0
      ? []
      : [clearedCookie(setup, setup.cookies.session)]),
    ...retiredNextAuthSessionCookies(cookieHeader),
  ];
}

const TransactionSchema = z.strictObject({
  v: z.literal(1),
  state: RandomValueSchema,
  verifier: RandomValueSchema,
  return_to: z.string(),
  exp: z.int().positive(),
  recovery_request: z
    .string()
    .max(1536)
    .regex(/^[A-Za-z0-9_.-]+$/)
    .optional(),
});
type Transaction = z.infer<typeof TransactionSchema>;

function decodeTransaction(value: string): Transaction | null {
  if (value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = TransactionSchema.safeParse(json);
  return parsed.success && safeReturnPath(parsed.data.return_to) !== null ? parsed.data : null;
}

/** The session cookie: the UTS handle, then the pepper binding. */
type SessionCookie = { handle: string; binding: string };

export function decodeBrowserSessionCookie(value: string): SessionCookie | null {
  const [handle, binding, ...rest] = value.split('.');
  if (rest.length > 0 || handle === undefined || binding === undefined) return null;
  if (!RandomValueSchema.safeParse(handle).success) return null;
  if (!PepperBindingSchema.safeParse(binding).success) return null;
  return { handle, binding };
}

/**
 * The request's session cookies. `none`: no cookie of that name. `invalid`: one malformed value,
 * or more than one value, which is ambiguous; neither names a session. `one`: a well-formed cookie.
 * `handles` lists the distinct well-formed handles, for ending them all, at most as many as one
 * retirement receipt carries: a header can repeat the cookie without bound.
 */
type RequestSessionCookies =
  | { status: 'none' }
  | { status: 'invalid'; handles: string[] }
  | { status: 'one'; cookie: SessionCookie };

function requestSessionCookies(
  setup: BrowserSessionSetup,
  cookieHeader: string | null
): RequestSessionCookies {
  const values = cookieValues(cookieHeader, setup.cookies.session);
  if (values.length === 0) return { status: 'none' };
  const decoded = values.map(decodeBrowserSessionCookie);
  const [only] = decoded;
  if (decoded.length === 1 && only) return { status: 'one', cookie: only };
  return {
    status: 'invalid',
    handles: [...new Set(decoded.flatMap(value => (value === null ? [] : [value.handle])))].slice(
      0,
      MAX_RETIRED_HANDLES
    ),
  };
}

function randomValue(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

function sameValue(received: string, expected: string): boolean {
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The one value of a query parameter; absent and repeated are both null. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
}

function transactionCookieName(setup: BrowserSessionSetup, state: string): string {
  return `${setup.cookies.transaction}-${state}`;
}

function prepareBrowserSignIn(
  setup: BrowserSessionSetup,
  returnTo: string | null,
  hint?: SignInRoutingHint,
  connectionId?: string | null,
  mode?: 'signup'
) {
  const startedAt = Date.now();
  const transaction: Transaction = {
    v: 1,
    state: randomValue(),
    verifier: randomValue(),
    return_to: (returnTo === null ? null : safeReturnPath(returnTo)) ?? '/',
    exp: Math.floor(startedAt / 1000) + UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  };
  const codeChallenge = createHash('sha256').update(transaction.verifier).digest('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: KILO_WEB_CLIENT_ID,
    redirect_uri: setup.redirectUri,
    scope: UTS_BROWSER_SESSION_READ_SCOPE,
    resource: setup.issuer,
    state: transaction.state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  // The local issuer approves a synthetic account with no browser session; `kilo-web` needs a
  // real one, so development asks it for the sign-in pages (services/uts/src/dev.ts).
  if (setup.environment === 'development') query.set('dev_handoff', 'signin');
  // Routing context only: UTS re-validates it and shows its SSO form first. It cannot change the
  // issuer, audience, organization, callback or return host.
  if (hint?.sso) query.set('sso', 'true');
  if (hint?.domain) query.set('domain', hint.domain);
  // The sign-in page's display mode only; UTS validates it and it changes no authority.
  if (mode === 'signup') query.set('mode', 'signup');
  // The IdP-initiated sign-in's connection: UTS starts that connection's SSO flow at once. It is
  // a selector, never authority; the callback checks the profile's connection and organization.
  if (connectionId !== undefined && connectionId !== null) query.set('connection_id', connectionId);
  return { transaction, query, codeChallenge, startedAt };
}

function browserSignInRedirect(
  setup: BrowserSessionSetup,
  transaction: Transaction,
  query: URLSearchParams
) {
  return {
    state: transaction.state,
    location: `${setup.issuer}${UTS_AUTHORIZE_PATH}?${query}`,
    setCookie: cookie(
      setup,
      transactionCookieName(setup, transaction.state),
      Buffer.from(JSON.stringify(transaction)).toString('base64url'),
      UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS
    ),
  };
}

/**
 * Redirect to the UTS authorization endpoint with a new transaction cookie. `connectionId` is the
 * IdP-initiated sign-in's WorkOS connection (`connection_id`), which UTS turns into an immediate
 * SSO start; it is a selector only.
 */
export function startBrowserSignIn(
  setup: BrowserSessionSetup,
  returnTo: string | null,
  hint?: SignInRoutingHint,
  connectionId?: string | null,
  mode?: 'signup'
) {
  const { transaction, query } = prepareBrowserSignIn(setup, returnTo, hint, connectionId, mode);
  return browserSignInRedirect(setup, transaction, query);
}

/** Recovery fails before setting any transaction cookie if the BFF cannot sign its request. */
export async function startBrowserRecovery(
  setup: BrowserSessionSetup,
  returnTo: string | null,
  hint?: SignInRoutingHint,
  mode?: 'signup'
) {
  const { transaction, query, codeChallenge, startedAt } = prepareBrowserSignIn(
    setup,
    returnTo,
    hint,
    undefined,
    mode
  );
  const signed = await setup.client.signRecoveryRequest({
    state: transaction.state,
    codeChallenge,
    freshAfterMs: startedAt,
  });
  if (signed.kind !== 'ok') return null;
  query.set(UTS_BROWSER_RECOVERY_REQUEST_PARAM, signed.value);
  return browserSignInRedirect(setup, { ...transaction, recovery_request: signed.value }, query);
}

/**
 * The app's SSO policy for the account's primary email domain, checked against what UTS verified
 * for the session (design 5.8). The app's organizations stay the authority: a domain that requires
 * SSO admits a session only when UTS says it signed in through SSO (`amr` has `sso`) and the
 * WorkOS organization of that verified profile is the one the claiming organization is bound to
 * (`organizations.external_org_id`, the same mapping UTS signs in against). A missing binding
 * refuses. Gmail is exempt, as for a NextAuth sign-in.
 */
export type BrowserSessionSsoDecision =
  | { decision: 'admit'; ssoSourceOrganizationId?: string }
  | {
      decision: 'refuse';
      reason:
        | 'email_domain_invalid'
        | 'sso_misconfigured'
        | 'sso_required'
        | 'sso_organization_mismatch';
    };

export async function browserSessionSsoDecision(
  user: Pick<User, 'google_user_email'>,
  session: Pick<BrowserSession, 'amr' | 'sso_organization'>,
  /** Live authority read beside the user row this request; trusted only for its own domain. */
  preloadedAuthority?: SsoDomainAuthority
): Promise<BrowserSessionSsoDecision> {
  const domain = getLowerDomainFromEmail(user.google_user_email);
  if (!domain) return { decision: 'refuse', reason: 'email_domain_invalid' };
  if (domain === 'gmail.com') return { decision: 'admit' };
  const normalizedDomain = normalizeSsoDomain(domain);
  const authority =
    normalizedDomain !== null && preloadedAuthority?.domain === normalizedDomain
      ? preloadedAuthority
      : await resolveSsoAuthorityForDomain(domain);
  if (authority.status === 'misconfigured')
    return { decision: 'refuse', reason: 'sso_misconfigured' };
  if (authority.status === 'not_required') return { decision: 'admit' };
  if (!session.amr.includes('sso') || session.sso_organization === undefined) {
    return { decision: 'refuse', reason: 'sso_required' };
  }
  if (authority.workosOrganizationId !== session.sso_organization) {
    return { decision: 'refuse', reason: 'sso_organization_mismatch' };
  }
  return { decision: 'admit', ssoSourceOrganizationId: authority.sourceOrganizationId };
}

type Failure = Exclude<KiloWebOutcome<never>, { kind: 'ok' }>;

/**
 * `signed_in`: redirect to `location`. `retry`: the same callback URL can succeed later (UTS
 * answers a repeat of the exchange inside the code's 60 seconds with the same session and handle);
 * the transaction and the browser's cookies stay. `restart`: this callback cannot complete the
 * pending sign-in; a forged one (wrong `state` or `iss`) leaves the transaction in place. `failed`:
 * the sign-in is over. Only `signed_in` returns the session credential and the cookies the caller
 * retires (the transaction and the NextAuth ones), so a failed or retried sign-in never signs the
 * browser out of the session it holds.
 */
export type BrowserCallbackOutcome =
  | {
      kind: 'signed_in';
      location: string;
      userId: string;
      expiresAt: string;
      /** The bare session cookie value (`handle.pepperBinding`); publish it under the cookie name the caller uses for a scoped authority. */
      credential: string;
      priorHandlesToEnd?: string[];
      /** Cleanup cookies only (transaction + retired NextAuth); the session cookie itself is `credential`, published with a lifetime the caller derives from `expiresAt`. */
      setCookies: string[];
    }
  | {
      kind: 'retry';
      reason: string;
      retryAfterSeconds: number | null;
      setCookies: string[];
    }
  | {
      kind: 'restart';
      reason:
        | 'stale_authority'
        | 'no_transaction'
        | 'transaction_expired'
        | 'state_mismatch'
        | 'issuer_mismatch'
        | 'malformed_callback';
      setCookies: string[];
    }
  | {
      kind: 'failed';
      reason: 'authorization_refused' | 'exchange_failed' | 'account_refused';
      code: string | null;
      /** The refused account, when the app has one. */
      userId?: string;
      /** The transaction's validated return path, for a refusal that must go back where it began. */
      returnPath?: string;
      setCookies: string[];
    };

/** Whether the app lets the UTS subject hold a web session, and the pepper it binds to. */
export type BrowserSessionAdmission =
  | { decision: 'admit'; userId: string; pepper: string | null }
  | {
      decision: 'refuse';
      reason:
        | 'no_account'
        | 'account_blocked'
        | 'email_domain_blocked'
        | Extract<BrowserSessionSsoDecision, { decision: 'refuse' }>['reason'];
      userId?: string;
    };

/**
 * The app's own gates on the subject, as the NextAuth sign-in applies them: an app account with this
 * id (an account UTS created on its own, `uts_…`, has none yet), not blocked, not on a blacklisted
 * email domain, and the SSO policy of its domain. The row and its pepper come from the primary.
 */
async function admitSubject(session: BrowserSession): Promise<BrowserSessionAdmission> {
  // The user row and its SSO authority arrive in one primary read, taken after the issuer
  // confirmed this session, so the block and pepper checks below stay on fresh state. The
  // preloaded authority is undefined exactly when the SSO decision must resolve live.
  const loaded = await findUserWithSsoAuthority(session.subject, db);
  if (!loaded) return { decision: 'refuse', reason: 'no_account' };
  const { user, ssoAuthority } = loaded;
  if (isBlockedAccount(user)) {
    return { decision: 'refuse', reason: 'account_blocked', userId: user.id };
  }
  const [blacklistedResult, ssoResult] = await Promise.allSettled([
    isUserBlacklistedByDomain(user, readDb),
    browserSessionSsoDecision(user, session, ssoAuthority),
  ]);
  if (blacklistedResult.status === 'rejected') throw blacklistedResult.reason;
  if (blacklistedResult.value) {
    return { decision: 'refuse', reason: 'email_domain_blocked', userId: user.id };
  }
  if (ssoResult.status === 'rejected') throw ssoResult.reason;
  if (ssoResult.value.decision === 'refuse')
    return { decision: 'refuse', reason: ssoResult.value.reason, userId: user.id };
  return { decision: 'admit', userId: user.id, pepper: user.web_session_pepper ?? null };
}

function failureCode(failure: Failure): string {
  if (failure.kind === 'invalid_session') return 'invalid_session';
  if (failure.kind === 'retryable') return failure.reason;
  return failure.error ?? failure.reason;
}

export async function completeBrowserSignIn(
  setup: BrowserSessionSetup,
  request: Request,
  admit: (session: BrowserSession) => Promise<BrowserSessionAdmission> = admitSubject,
  reserve?: (
    state: string,
    code: string,
    reauth?: true
  ) => Promise<
    | {
        kind: 'ready';
        priorCookieHeader: string | null;
        scoped?: boolean;
        reauthSubject?: string;
      }
    | { kind: 'retry' }
    | { kind: 'stale' }
  >
): Promise<BrowserCallbackOutcome> {
  const restart = (
    reason: Extract<BrowserCallbackOutcome, { kind: 'restart' }>['reason'],
    setCookies: string[] = []
  ): BrowserCallbackOutcome => ({ kind: 'restart', reason, setCookies });
  const retry = (reason: string, retryAfterSeconds: number | null): BrowserCallbackOutcome => ({
    kind: 'retry',
    reason,
    retryAfterSeconds,
    setCookies: [],
  });

  // Only the registered redirect URI on the app origin completes a sign-in: checked before the
  // transaction cookie is read or cleared and before UTS sees the code.
  const url = new URL(request.url);
  if (
    !isAppOriginRequest(setup, request, url) ||
    `${setup.appOrigin}${url.pathname}` !== setup.redirectUri
  ) {
    return restart('malformed_callback');
  }
  const params = url.searchParams;
  const cookieHeader = request.headers.get('cookie');

  const state = single(params, 'state');
  if (!RandomValueSchema.safeParse(state).success || state === null)
    return restart('state_mismatch');
  const name = transactionCookieName(setup, state);
  const clearTransaction = clearedCookie(setup, name);
  const stored = cookieValues(cookieHeader, name);
  if (stored.length === 0) return restart('no_transaction');
  const transaction = stored.length === 1 ? decodeTransaction(stored[0]) : null;
  if (transaction === null) return restart('no_transaction', [clearTransaction]);
  if (transaction.exp <= Math.floor(Date.now() / 1000)) {
    return restart('transaction_expired', [clearTransaction]);
  }

  if (!sameValue(state, transaction.state)) return restart('state_mismatch');
  // RFC 9207: the response names its issuer; any other issuer is a mix-up.
  if (single(params, 'iss') !== setup.issuer) return restart('issuer_mismatch');

  const error = single(params, 'error');
  const code = single(params, 'code');
  if (params.has('error') && !params.has('code')) {
    return {
      kind: 'failed',
      reason: 'authorization_refused',
      code: utsErrorCodeOr(error, 'unrecognized'),
      setCookies: [clearTransaction],
    };
  }
  if (code === null || params.has('error') || !CODE_PATTERN.test(code)) {
    return restart('malformed_callback');
  }

  const recoveryRequest = transaction.recovery_request;
  const reservation =
    reserve === undefined
      ? undefined
      : await reserve(state, code, recoveryRequest === undefined ? undefined : true);
  if (reservation?.kind === 'retry') return retry('browser_authority_unavailable', null);
  if (reservation?.kind === 'stale') return restart('stale_authority');
  const reauthSubject = reservation?.reauthSubject;
  if ((recoveryRequest === undefined) !== (reauthSubject === undefined))
    return restart('stale_authority');

  const subject = reauthSubject;
  const exchange = await setup.client.exchangeCode({
    code,
    codeVerifier: transaction.verifier,
    redirectUri: setup.redirectUri,
    ...(recoveryRequest === undefined || reauthSubject === undefined
      ? {}
      : { recovery: { request: recoveryRequest, subject: reauthSubject, state } }),
  });
  if (exchange.kind === 'retryable') {
    return retry(exchange.reason, exchange.retryAfterSeconds);
  }
  if (exchange.kind !== 'ok') {
    if (
      reauthSubject !== undefined &&
      exchange.kind === 'failed' &&
      exchange.error === 'invalid_grant'
    ) {
      return {
        kind: 'failed',
        reason: 'account_refused',
        code: 'reauth_not_confirmed',
        userId: reauthSubject,
        returnPath: transaction.return_to,
        setCookies: [clearTransaction],
      };
    }
    return {
      kind: 'failed',
      reason: 'exchange_failed',
      code: failureCode(exchange),
      setCookies: [clearTransaction],
    };
  }
  const { handle, session } = exchange.value;
  if (subject !== undefined && session.subject !== subject) {
    // The fresh session belongs to another account than the one re-authenticating; it ends at once.
    const ended = await setup.client.endSession(handle);
    if (ended.kind !== 'ok' && ended.kind !== 'invalid_session') {
      return retry(
        'session_end_unavailable',
        ended.kind === 'retryable' ? ended.retryAfterSeconds : null
      );
    }
    return {
      kind: 'failed',
      reason: 'account_refused',
      code: 'reauth_not_confirmed',
      userId: subject,
      returnPath: transaction.return_to,
      setCookies: [clearTransaction],
    };
  }

  let admission: BrowserSessionAdmission;
  try {
    admission = await admit(session);
  } catch {
    return retry('admission_unavailable', null);
  }
  if (admission.decision !== 'admit') {
    // The refused subject's new session ends at once; a repeat of an end changes nothing more.
    const ended = await setup.client.endSession(handle);
    if (ended.kind !== 'ok' && ended.kind !== 'invalid_session') {
      return retry(
        'session_end_unavailable',
        ended.kind === 'retryable' ? ended.retryAfterSeconds : null
      );
    }
    return {
      kind: 'failed',
      reason: 'account_refused',
      code: admission.reason,
      ...(admission.userId === undefined ? {} : { userId: admission.userId }),
      setCookies: [clearTransaction],
    };
  }

  // One session cookie per browser: every session it held before ends, unless it is this one (a
  // repeated callback). The end is always deferred to the caller after it publishes the
  // replacement, so a refused or failed publication never retires the session the browser still
  // holds. A handle UTS already replaced answers `invalid_session` during that reconciliation.
  const prior = requestSessionCookies(
    setup,
    reservation === undefined ? cookieHeader : reservation.priorCookieHeader
  );
  if (reservation?.scoped && prior.status !== 'one') return retry('missing_original_handle', null);
  const priorHandles = (
    prior.status === 'one' ? [prior.cookie.handle] : prior.status === 'invalid' ? prior.handles : []
  ).filter(priorHandle => !sameValue(priorHandle, handle));

  const maxAge = session.expires_at - Math.floor(Date.now() / 1000);
  if (maxAge <= 0) {
    return {
      kind: 'failed',
      reason: 'exchange_failed',
      code: 'session_expired',
      userId: admission.userId,
      setCookies: [clearTransaction],
    };
  }
  return {
    kind: 'signed_in',
    location: `${setup.appOrigin}${transaction.return_to}`,
    userId: admission.userId,
    expiresAt: new Date(session.expires_at * 1000).toISOString(),
    credential: `${handle}.${browserSessionPepperBinding(admission.pepper)}`,
    ...(priorHandles.length > 0 ? { priorHandlesToEnd: priorHandles } : {}),
    // Cleanup only: the caller publishes `credential` under the cookie name that matches its
    // authority, so this never serializes a bare session cookie it must drop again.
    setCookies: [clearTransaction, ...retiredNextAuthSessionCookies(cookieHeader)],
  };
}

/**
 * What the request's session cookie names. `absent`: no cookie of that name. `ended`: the cookie
 * names no session this request may use. `wellFormedHandle` when it still holds a handle UTS can
 * be asked to end: UTS answered `invalid_session` (it may have committed an end whose feed entry
 * it has not published yet; only another end asks it to publish), or the cookie is ambiguous with
 * a well-formed handle UTS has not ended. Such a cookie stays until an explicit end that UTS
 * confirms. False for a cookie with no well-formed handle, which names nothing UTS could end.
 * `unavailable`: UTS or the client key cannot answer now; the cookie is kept and the request is
 * never treated as signed out. `active` carries the handle in memory for `touchBrowserSession`;
 * the caller checks `binding` against the current pepper.
 */
export type BrowserSessionRead =
  | { status: 'absent' }
  | { status: 'ended'; wellFormedHandle: boolean }
  | {
      status: 'unavailable';
      reason: string;
      retryAfterSeconds: number | null;
      /** The BFF already wrote this refusal's counted warning, once per issuer call. */
      counted?: true;
    }
  | {
      status: 'active';
      handle: string;
      binding: string;
      session: BrowserSession;
      /** True when served synchronously from this isolate's warm read cache (no issuer HTTP wait). */
      fromCache?: true;
    };

/** The issuer's answer for one handle, without the request's cookie binding. */
type IssuerSessionRead =
  | {
      status: 'active';
      session: BrowserSession;
      /** When this issuer call started; the stale bound counts from here, not from its answer. */
      readAt: number;
      /** Served from the last good read after a rate-limited refusal, not freshly confirmed. */
      fromCache?: true;
    }
  | { status: 'ended' }
  | {
      status: 'unavailable';
      reason: string;
      retryAfterSeconds: number | null;
      /** The counted warning for this refusal was already written here. */
      counted?: true;
    };

async function readIssuerSession(
  setup: BrowserSessionSetup,
  handle: string
): Promise<IssuerSessionRead> {
  // The cache counts its revocation window from when UTS read the session, so the clock starts
  // before the call: a slow answer must not extend how long its result is served.
  const startedAt = Date.now();
  const read = await setup.client.readSession(handle);
  if (read.kind === 'ok') return { status: 'active', session: read.value, readAt: startedAt };
  if (read.kind === 'invalid_session') return { status: 'ended' };
  const reason = failureCode(read);
  // A prepared hold is authoritative on every read path, cached or not: drop what this isolate
  // cached so no later request serves it until UTS confirms recovery.
  if (reason === 'account_held') forgetHeldSessionRead(setup, handle);
  return {
    status: 'unavailable',
    reason,
    retryAfterSeconds: read.kind === 'retryable' ? read.retryAfterSeconds : null,
  };
}

export function readBrowserSession(
  setup: BrowserSessionSetup,
  cookieHeader: string | null
): Promise<BrowserSessionRead> {
  return readBrowserSessionCookie(setup, cookieHeader, 'fresh');
}

/**
 * How long one handle's issuer read is reused in this isolate. The browser-session API counts every
 * call against a handle's 60-a-minute allowance (`services/uts/src/bff/limits.ts`), and the app reads
 * the session on every request that carries its cookie, so ordinary polling would spend that
 * allowance by itself. A session ended at UTS elsewhere is still accepted here for at most this
 * long, and this isolate drops it immediately when it ends or touches that handle itself.
 */
export const BROWSER_SESSION_READ_REUSE_MS = 30_000;

/**
 * The longest a transient issuer refusal (429, or a 5xx) serves the last good session, so a burst
 * or a short outage does not fail every procedure. It is measured from the last authoritative read
 * and never exceeds the 60-second revocation SLA: a session ended elsewhere is accepted here for at
 * most that long. Every other failure (a timeout, a network error, a missing client key) stays an
 * outage and is answered as one.
 */
export const BROWSER_SESSION_READ_STALE_MAX_AGE_MS = 60_000;

/** The longest a cached read may answer after UTS last confirmed it. */
const BROWSER_SESSION_READ_MAX_AGE_MS = BROWSER_SESSION_READ_STALE_MAX_AGE_MS;

/** Every cached read in this isolate; past this bound, the oldest entry is dropped. */
const MAX_CACHED_SESSION_READS = 10_000;

type SessionReadCacheEntry = {
  session: BrowserSession;
  /** When UTS began reading the session; the revocation bound counts from here. */
  readAt: number;
  /** When a read last used the entry, so a rate-limited entry is not retried on every request. */
  usedAt: number;
};

/** One issuer read that concurrent requests share, and whether an end or touch invalidated it. */
type PendingSessionRead = {
  promise: Promise<IssuerSessionRead>;
  invalidated: boolean;
};

type ActiveTouchMarker = {
  invalidated: boolean;
};

let countedIssuerRefusalWarnings = 0;

/** Test seam: counted refusal warnings written since the last reset. */
export function countedIssuerRefusalWarningsForTest(): number {
  return countedIssuerRefusalWarnings;
}

/** Test seam: the maps live for the life of an isolate. */
export function resetBrowserSessionReadCacheForTest(): void {
  sessionReadCache.clear();
  sessionReadLoads.clear();
  activeTouchMarkers.clear();
  defaultBrowserSessionSetups.clear();
  sessionTokens.clear();
  countedIssuerRefusalWarnings = 0;
  bumpBrowserSessionReadEpoch();
}

/**
 * Drops only this handle's cached and in-flight reads without advancing the global authority epoch,
 * so a cache-only touch refresh never cascades evictions onto unrelated sessions' in-flight touches.
 * In-flight token mints stay live here: only an authoritative invalidation of this handle
 * (`invalidateSessionRead`) fences them.
 */
function dropSessionReadCache(key: string): void {
  sessionReadCache.delete(key);
  const pending = sessionReadLoads.get(key);
  if (pending !== undefined) {
    pending.invalidated = true;
    sessionReadLoads.delete(key);
  }
}

/**
 * Authoritatively invalidates a session handle (ended, account_held, or sign-out): advances the
 * global read epoch, drops the cached and in-flight reads, and marks every in-flight touch on this
 * handle invalidated so no concurrent touch can admit the session on a pre-hold success or timeout.
 */
function invalidateSessionRead(key: string): void {
  bumpBrowserSessionReadEpoch();
  dropSessionReadCache(key);
  for (const [tokenKey, token] of sessionTokens) {
    if (token.sessionKey === key) {
      token.invalidated = true;
      sessionTokens.delete(tokenKey);
    }
  }
  const touches = activeTouchMarkers.get(key);
  if (touches !== undefined) {
    for (const marker of touches) marker.invalidated = true;
    activeTouchMarkers.delete(key);
  }
}

function sessionReadKey(setup: BrowserSessionSetup, handle: string): string {
  return `${setup.environment}\n${setup.issuer}\n${handle}`;
}

/**
 * Every observation of a prepared authority hold drops the cached read for that handle: a cached
 * `active` is proof from before the hold and must never answer it. The cached read, the uncached
 * read and the touch all call this, from the one place each learns the hold.
 */
function forgetHeldSessionRead(setup: BrowserSessionSetup, handle: string): void {
  invalidateSessionRead(sessionReadKey(setup, handle));
}

/** A session the issuer confirmed is only served while its own two deadlines hold. */
function sessionIsLive(session: BrowserSession, now: number): boolean {
  const seconds = Math.floor(now / 1000);
  return session.expires_at > seconds && session.idle_expires_at > seconds;
}

function rememberSessionRead(key: string, session: BrowserSession, readAt: number): void {
  const current = sessionReadCache.get(key)?.session;
  // UTS adds passkey to an existing handle and reports auth_time in whole seconds.
  if (
    current !== undefined &&
    (current.auth_time > session.auth_time ||
      (current.auth_time === session.auth_time &&
        current.amr.includes('passkey') &&
        !session.amr.includes('passkey')))
  ) {
    return;
  }
  sessionReadCache.delete(key);
  sessionReadCache.set(key, { session, readAt, usedAt: readAt });
  if (sessionReadCache.size > MAX_CACHED_SESSION_READS) {
    const oldest = sessionReadCache.keys().next();
    if (!oldest.done) sessionReadCache.delete(oldest.value);
  }
}

/**
 * Whether an issuer refusal is transient enough to answer from the last good read: a spent
 * allowance (429), or a 503 carrying the recognized transient code, which the client reports
 * as `unavailable`. A deliberate prepared hold (`account_held`) is answered before this and is
 * never transient: its cached session was proof from before the hold. Every other failure —
 * an indeterminate 503, another 5xx, a timeout, a network error, or a missing client key —
 * says nothing about whether the session is live yet, so it stays an outage and never serves
 * the cached session.
 */
function isTransientIssuerRefusal(
  read: IssuerSessionRead
): read is Extract<IssuerSessionRead, { status: 'unavailable' }> {
  return (
    read.status === 'unavailable' &&
    (read.reason === 'rate_limited' || read.reason === 'unavailable')
  );
}

/**
 * The issuer's answer for one handle, plus the stale-serve grace. It runs once per issuer call,
 * even when several requests share it, so one refusal writes one counted warning.
 */
async function readIssuerSessionWithGrace(
  setup: BrowserSessionSetup,
  key: string,
  handle: string
): Promise<IssuerSessionRead> {
  const epochBefore = browserSessionReadEpoch();
  const read = await readIssuerSession(setup, handle);
  if (read.status === 'unavailable' && read.reason === 'account_held') {
    // The read itself already dropped the cached entry and any in-flight answer racing the hold.
    countedIssuerRefusalWarnings += 1;
    warnExceptInTest('UTS browser session read held; served no cached session');
    return { ...read, counted: true };
  }
  if (!isTransientIssuerRefusal(read)) return read;
  // Bound from the last authoritative read, checked after the issuer answers: a slow refusal must
  // not serve a session that passed the stale bound or its own deadlines while the call was in
  // flight. Past the bound the refusal stands, and the browser keeps its cookies.
  const after = Date.now();
  const fallback = sessionReadCache.get(key);
  if (
    fallback !== undefined &&
    // Grace is generation-bound: a hold prepared or an authoritative end
    // during the issuer call advances the epoch and retires the fallback.
    browserSessionReadEpoch() === epochBefore &&
    sessionIsLive(fallback.session, after) &&
    after - fallback.readAt <= BROWSER_SESSION_READ_MAX_AGE_MS
  ) {
    fallback.usedAt = after;
    countedIssuerRefusalWarnings += 1;
    warnExceptInTest('UTS browser session read unavailable; served the last good session');
    return {
      status: 'active',
      session: fallback.session,
      readAt: fallback.readAt,
      fromCache: true,
    };
  }
  if (fallback !== undefined && after - fallback.readAt > BROWSER_SESSION_READ_MAX_AGE_MS) {
    sessionReadCache.delete(key);
  }
  countedIssuerRefusalWarnings += 1;
  warnExceptInTest(`UTS browser session read unavailable: ${read.reason}`);
  return { ...read, counted: true };
}

/** One issuer read for concurrent requests of the same handle; the binding stays per request. */
async function sharedIssuerSessionRead(
  setup: BrowserSessionSetup,
  key: string,
  handle: string
): Promise<IssuerSessionRead> {
  const pending = sessionReadLoads.get(key);
  if (pending !== undefined) return pending.promise;
  // The promise starts below with the entry in scope, so an invalidation is seen before the cache
  // write, and the entry stays pending until that write finishes. There is no gap in which a
  // sign-out can complete and the answer still restore the entry afterwards.
  const entry: PendingSessionRead = {
    promise: Promise.resolve({ status: 'ended' }),
    invalidated: false,
  };
  entry.promise = (async () => {
    const read = await readIssuerSessionWithGrace(setup, key, handle);
    if (read.status === 'active' && read.fromCache !== true && !entry.invalidated) {
      rememberSessionRead(key, read.session, read.readAt);
    }
    return read;
  })();
  sessionReadLoads.set(key, entry);
  try {
    return await entry.promise;
  } finally {
    if (sessionReadLoads.get(key) === entry) sessionReadLoads.delete(key);
  }
}

/**
 * Synchronous check of whether a request carrying scoped authority cookies already has a warm,
 * unexpired UTS session read in this isolate's cache. Callers use this to join `kilocode_users`
 * onto `web_browser_authorities` only when the preloaded row will actually be reused (avoiding a
 * duplicate full-account read on cold isolates, expired reuse windows, or NextAuth cookies).
 */
export function hasWarmScopedUtsSessionRead(cookieHeader: string | null): boolean {
  if (cookieHeader === null || sessionReadCache.size === 0) return false;
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) return false;
  const now = Date.now();
  for (const pair of cookieHeader.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    const name = pair.slice(0, separator).trim();
    if (!name.includes('kilo-web-authority-')) continue;
    const decoded = decodeBrowserSessionCookie(pair.slice(separator + 1).trim());
    if (decoded === null) continue;
    const cached = sessionReadCache.get(sessionReadKey(setup, decoded.handle));
    if (
      cached !== undefined &&
      now - cached.readAt <= BROWSER_SESSION_READ_MAX_AGE_MS &&
      sessionIsLive(cached.session, now) &&
      now - cached.usedAt < BROWSER_SESSION_READ_REUSE_MS
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The session read the app's per-request auth uses. It shares one issuer read per handle for a short
 * window, and shares a concurrent read (a page load's batch) too, so ordinary polling stays far
 * below the handle's allowance. A transient refusal (429, or a 5xx) serves the last good session
 * for at most 60 seconds from the last authoritative read; every other failure is reported
 * unchanged. `readBrowserSession` remains the uncached read for flows that must ask the issuer
 * each time.
 */
export function readBrowserSessionForRequest(
  setup: BrowserSessionSetup,
  cookieHeader: string | null
): Promise<BrowserSessionRead> {
  return readBrowserSessionCookie(setup, cookieHeader, 'reuse');
}

async function readBrowserSessionCookie(
  setup: BrowserSessionSetup,
  cookieHeader: string | null,
  policy: 'fresh' | 'reuse'
): Promise<BrowserSessionRead> {
  const stored = requestSessionCookies(setup, cookieHeader);
  if (stored.status === 'none') return { status: 'absent' };
  if (stored.status === 'invalid') {
    return { status: 'ended', wellFormedHandle: stored.handles.length > 0 };
  }
  const { handle, binding } = stored.cookie;
  const key = sessionReadKey(setup, handle);
  let read: IssuerSessionRead;
  if (policy === 'fresh') {
    // An older shared read must not overwrite this read with pre-step-up `amr`/`auth_time`.
    const olderPending = sessionReadLoads.get(key);
    if (olderPending !== undefined) {
      olderPending.invalidated = true;
      sessionReadLoads.delete(key);
    }
    const epochBefore = browserSessionReadEpoch();
    read = await readIssuerSession(setup, handle);
    if (read.status === 'active' && browserSessionReadEpoch() === epochBefore) {
      rememberSessionRead(key, read.session, read.readAt);
    }
  } else {
    const now = Date.now();
    const cached = sessionReadCache.get(key);
    if (cached !== undefined) {
      if (
        now - cached.readAt > BROWSER_SESSION_READ_MAX_AGE_MS ||
        !sessionIsLive(cached.session, now)
      ) {
        // The grace path moves `usedAt`; that window alone does not bound reuse.
        sessionReadCache.delete(key);
      } else if (now - cached.usedAt < BROWSER_SESSION_READ_REUSE_MS) {
        return { status: 'active', handle, binding, session: cached.session, fromCache: true };
      }
    }
    read = await sharedIssuerSessionRead(setup, key, handle);
  }
  if (read.status === 'active') {
    return { status: 'active', handle, binding, session: read.session };
  }
  if (read.status === 'ended') {
    // A confirmed end supersedes every cached answer for this handle.
    invalidateSessionRead(key);
    return { status: 'ended', wellFormedHandle: true };
  }
  return read;
}

/**
 * Checks the current subject without touching the idle clock or retiring any cookie.
 * A live issuer session with no app account is distinct from an app policy refusal.
 */
export async function readBoundBrowserSubject(
  setup: BrowserSessionSetup,
  cookieHeader: string | null
): Promise<
  | { status: 'admitted'; userId: string }
  | { status: 'missing_account' }
  | { status: 'refused' }
  | Extract<BrowserSessionRead, { status: 'ended' | 'unavailable' }>
> {
  const read = await readBrowserSession(setup, cookieHeader);
  if (read.status === 'ended' || read.status === 'unavailable') return read;
  if (read.status !== 'active') return { status: 'refused' };
  const admission = await admitSubject(read.session);
  if (admission.decision === 'refuse') {
    return { status: admission.reason === 'no_account' ? 'missing_account' : 'refused' };
  }
  if (!isBrowserSessionBindingCurrent(read.binding, admission.pepper)) {
    return { status: 'ended', wellFormedHandle: true };
  }
  return { status: 'admitted', userId: admission.userId };
}

/**
 * Whether the session's 14-day idle window should move: `read` moves no clock, so once the session
 * was last seen more than 10 minutes ago the BFF mints the bootstrap scope, which moves it.
 */
export function isBrowserSessionTouchDue(session: BrowserSession): boolean {
  const now = Math.floor(Date.now() / 1000);
  const fullWindow = Math.min(session.expires_at, now + IDLE_LIFETIME_SECONDS);
  return session.idle_expires_at <= fullWindow - TOUCH_AFTER_SECONDS;
}

/**
 * What an idle-clock touch found. `account_held`: UTS answered its prepared-hold 503, so the
 * session must not answer this request even though this isolate's read is cached, and the cached
 * entry is already dropped. `failed`: any other failure, which leaves the session as last read.
 */
export type BrowserSessionTouchResult =
  | { kind: 'touched' }
  | { kind: 'ended' }
  | { kind: 'account_held'; retryAfterSeconds: number | null }
  | { kind: 'failed' };

/**
 * Moves an admitted session's idle clock. The caller touches only a session the app authorized
 * this request for. `ended` and `account_held` retire the cached read; the other failures leave
 * the session as read.
 */
export async function touchBrowserSession(
  setup: BrowserSessionSetup,
  handle: string
): Promise<BrowserSessionTouchResult> {
  const key = sessionReadKey(setup, handle);
  const epochBefore = browserSessionReadEpoch();
  const marker: ActiveTouchMarker = { invalidated: false };
  let markers = activeTouchMarkers.get(key);
  if (markers === undefined) {
    markers = new Set();
    activeTouchMarkers.set(key, markers);
  }
  markers.add(marker);
  try {
    const touched = await setup.client.touchSession(handle);
    if (touched.kind === 'retryable' && touched.reason === 'account_held') {
      // UTS masks the account: a cached `active` must not answer this request or any next one.
      forgetHeldSessionRead(setup, handle);
      return { kind: 'account_held', retryAfterSeconds: touched.retryAfterSeconds };
    }
    if (touched.kind === 'invalid_session') {
      invalidateSessionRead(key);
      return { kind: 'ended' };
    }
    // A local sign-out or authority hold invalidated this handle while the touch was in flight:
    // fail closed on both pre-hold `ok` replies and indeterminate timeouts/5xx failures.
    if (marker.invalidated) {
      dropSessionReadCache(key);
      return { kind: 'account_held', retryAfterSeconds: null };
    }
    if (touched.kind !== 'ok') return { kind: 'failed' };
    const deadline = touched.value.sessionDeadline;
    if (deadline !== null && browserSessionReadEpoch() === epochBefore) {
      // Advance `idle_expires_at` in place without extending `readAt` (preserving the 60s
      // revocation bound) so the next request skips an extra `/bff/session/read` round-trip.
      const cached = sessionReadCache.get(key);
      if (cached !== undefined) {
        cached.session = {
          ...cached.session,
          idle_expires_at: Math.min(cached.session.expires_at, deadline),
        };
      }
    } else {
      // Rolled-back issuer omitted `session_deadline` or an authority commit/hold advanced the
      // epoch while the touch was in flight: drop only the cached read so the next read asks UTS
      // freshly without marking overlapping sibling touches as held or revoked.
      dropSessionReadCache(key);
    }
    return { kind: 'touched' };
  } finally {
    markers.delete(marker);
    if (markers.size === 0 && activeTouchMarkers.get(key) === markers) {
      activeTouchMarkers.delete(key);
    }
  }
}

/**
 * Ends the request's browser sessions at UTS, every well-formed handle of the cookie. With `all`,
 * each handle ends every browser session of its subject, on every browser (sign out everywhere).
 * `ended`: authoritative (ended now, already ended, or nothing to end); the caller clears the UTS
 * cookie and any NextAuth session cookie. With `all`, `othersEnded` is false when no handle was
 * still live: UTS then ended nothing, which proves nothing about the subject's other sessions.
 * `retry`: not yet counted as ended; every cookie stays.
 */
export async function endBrowserSession(
  setup: BrowserSessionSetup,
  cookieHeader: string | null,
  requireScopedHandle = false,
  extent: 'this' | 'all' = 'this'
): Promise<
  | { kind: 'ended'; setCookies: string[]; othersEnded: boolean }
  | { kind: 'retry'; reason: string; retryAfterSeconds: number | null }
> {
  const stored = requestSessionCookies(setup, cookieHeader);
  if (requireScopedHandle && stored.status !== 'one')
    return { kind: 'retry', reason: 'missing_original_handle', retryAfterSeconds: null };
  const handles =
    stored.status === 'one'
      ? [stored.cookie.handle]
      : stored.status === 'invalid'
        ? stored.handles
        : [];
  let othersEnded = extent === 'this';
  for (const handle of handles) {
    const ended =
      extent === 'all'
        ? await setup.client.endAllSessions(handle)
        : await setup.client.endSession(handle);
    if (ended.kind !== 'ok' && ended.kind !== 'invalid_session') {
      if (ended.kind === 'retryable' && ended.reason === 'account_held') {
        forgetHeldSessionRead(setup, handle);
      }
      return {
        kind: 'retry',
        reason: failureCode(ended),
        retryAfterSeconds: ended.kind === 'retryable' ? ended.retryAfterSeconds : null,
      };
    }
    invalidateSessionRead(sessionReadKey(setup, handle));
    if (
      ended.kind === 'ok' &&
      ended.value !== null &&
      (ended.value.ended > 0 || ended.value.replayed === true)
    ) {
      othersEnded = true;
    }
  }
  return {
    kind: 'ended',
    setCookies: endedSessionCookies(setup, cookieHeader),
    othersEnded,
  };
}

/**
 * Every response of the browser-session routes: `no-store`, its cookies, and `Retry-After` when
 * UTS named one. A `location` makes it a redirect; otherwise the body is HTML (`html`), JSON or
 * plain text (kept for machine callers). HTML carries the strict page headers; `referrerPolicy`
 * defaults to `no-referrer` and is `same-origin` only where the page posts back to this origin
 * (the Continue page), because `no-referrer` makes Chromium send `Origin: null`.
 */
export function browserSessionResponse(init: {
  status: number;
  location?: string;
  json?: unknown;
  text?: string;
  html?: UtsHtmlPageSpec;
  handoff?: UtsHandoffPageSpec;
  referrerPolicy?: 'no-referrer' | 'same-origin';
  setCookies?: readonly string[];
  retryAfterSeconds?: number | null;
}): Response {
  const retryAfterSeconds = init.retryAfterSeconds ?? init.html?.retryAfterSeconds ?? null;
  const referrerPolicy = init.html?.referrerPolicy ?? init.referrerPolicy ?? 'no-referrer';
  const headers =
    init.handoff !== undefined
      ? new Headers(utsHandoffSecurityHeaders())
      : init.html !== undefined
        ? new Headers(utsHtmlSecurityHeaders({ ...init.html, referrerPolicy }))
        : new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': referrerPolicy });
  if (init.location !== undefined) headers.set('Location', init.location);
  if (retryAfterSeconds !== null) {
    headers.set('Retry-After', String(retryAfterSeconds));
  }
  for (const value of init.setCookies ?? []) headers.append('Set-Cookie', value);
  let body: string | null = null;
  if (init.handoff !== undefined) {
    body = renderUtsHandoffPage(init.handoff);
  } else if (init.html !== undefined) {
    body = renderUtsHtmlPage({ ...init.html, retryAfterSeconds });
  } else if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  } else if (init.text !== undefined) {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    body = init.text;
  }
  return new Response(body, { status: init.status, headers });
}

/**
 * One styled HTML problem page for the browser-session routes: the caller's exact copy,
 * status, app origin, retry delay and cookies, through `browserSessionResponse`.
 */
export function browserProblemResponse(init: {
  status: number;
  title: string;
  message: string;
  tone?: UtsHtmlPageSpec['tone'];
  primaryAction?: UtsHtmlPageSpec['primaryAction'];
  secondaryAction?: UtsHtmlPageSpec['secondaryAction'];
  appOrigin?: string | null;
  retryAfterSeconds?: number | null;
  setCookies?: readonly string[];
  formActionOrigins?: readonly string[];
  referrerPolicy?: UtsHtmlPageSpec['referrerPolicy'];
}): Response {
  return browserSessionResponse({
    status: init.status,
    retryAfterSeconds: init.retryAfterSeconds,
    setCookies: init.setCookies,
    html: {
      title: init.title,
      message: init.message,
      tone: init.tone,
      primaryAction: init.primaryAction,
      secondaryAction: init.secondaryAction,
      appOrigin: init.appOrigin,
      formActionOrigins: init.formActionOrigins,
      referrerPolicy: init.referrerPolicy,
    },
  });
}

/** The same-origin POST route (`apps/web`) that expires this browser's sign-in cookies. */
const BROWSER_RESET_PATH = '/api/auth/uts/reset-browser';

/**
 * The page for a browser whose cookies hold competing sign-ins. No retry can choose between them,
 * so its button posts to {@link BROWSER_RESET_PATH}, which expires this browser's sign-in cookies
 * and returns to sign-in. `same-origin` keeps the form's `Origin`, which the route requires.
 */
export function browserResetResponse(appOrigin: string): Response {
  return browserProblemResponse({
    status: 503,
    title: 'Reset this browser to sign in',
    message:
      'This browser holds more than one sign-in. Reset this browser session, then sign in again.',
    tone: 'warning',
    primaryAction: {
      kind: 'post',
      label: 'Reset this browser session',
      action: `${appOrigin}${BROWSER_RESET_PATH}`,
    },
    secondaryAction: { label: 'Return to Kilo', href: '/' },
    appOrigin,
    formActionOrigins: [appOrigin],
    referrerPolicy: 'same-origin',
  });
}

/**
 * The sign-in that could not be confirmed: a 503 warning page whose Try again link goes to
 * the sign-in entry (or the caller's retry href), with the app origin named when the caller
 * has a setup. The callback route overrides the message, retry href and secondary label.
 */
export function signInNotConfirmedResponse(
  init: {
    appOrigin?: string | null;
    retryAfterSeconds?: number | null;
    href?: string;
    message?: string;
    secondaryAction?: UtsHtmlPageSpec['secondaryAction'];
  } = {}
): Response {
  return browserProblemResponse({
    status: 503,
    title: 'Sign-in could not be confirmed',
    message: init.message ?? 'The sign-in could not be confirmed. Try again in a moment.',
    tone: 'warning',
    primaryAction: { kind: 'link', label: 'Try again', href: init.href ?? '/users/sign_in' },
    secondaryAction: init.secondaryAction ?? { label: 'Return to Kilo', href: '/' },
    appOrigin: init.appOrigin,
    retryAfterSeconds: init.retryAfterSeconds,
  });
}
