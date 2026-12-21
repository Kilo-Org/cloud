import { createHash, timingSafeEqual } from 'node:crypto';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import type { TRPCError } from '@trpc/server';
import { SESSION_CHECK_UNAVAILABLE_DIGEST } from '@kilocode/web-shared/lib/uts-bff/session-check';

/**
 * The switch and the cookie names of the `kilo-web` browser sessions (design 5.1, 5.5). This
 * module stays light, so the session read can ask whether the deployment serves UTS browser
 * sessions, and whether the request carries their cookie, without loading the UTS client.
 *
 * `UTS_BROWSER_SESSIONS=on` selects UTS browser sign-in, and only in the deployments UTS registers a
 * `kilo-web` callback for: Vercel production and a process outside Vercel (local development and
 * tests: `VERCEL` unset, and `VERCEL_ENV` and `VERCEL_TARGET_ENV` each unset or `development`, the
 * value the tracked `apps/web/.env.test` carries; `adminNetworkDecision` reads it the same way). A
 * deployment is `production` or `preview`, so a Vercel build with a missing variable never gets
 * cookies without the `__Host-` prefix. Any other value, and every other deployment (a preview),
 * keeps the NextAuth sign-in and session exactly as before. The UTS issuer reads the same switch
 * name for its `kilo-web` authorization. Scoped read and end still use their registered deployment.
 */
export function utsBrowserSessionEnvironment(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  return runtime.UTS_BROWSER_SESSIONS === 'on'
    ? utsBrowserSessionServingEnvironment(runtime)
    : null;
}

export function utsBrowserSessionServingEnvironment(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  const { VERCEL: vercel, VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production' && target === 'production') return 'production';
  const local = (value: string | undefined) => value === undefined || value === 'development';
  if (vercel === undefined && local(environment) && local(target)) return 'development';
  return null;
}

/**
 * A UTS browser session that could not be checked (UTS, its client key or its answer unavailable).
 * The request is neither signed in nor signed out: a page shows the retry state of the global
 * error boundary, found by its digest (Next keeps a thrown error's own digest), instead of the
 * sign-in redirect, and an API answers 503 with `Retry-After`.
 */
export class SessionCheckUnavailableError extends Error {
  readonly digest = SESSION_CHECK_UNAVAILABLE_DIGEST;

  constructor(readonly retryAfterSeconds: number | null) {
    super('The browser session could not be checked; retry later');
    this.name = 'SessionCheckUnavailableError';
  }
}

/**
 * For a page: throws `SessionCheckUnavailableError` when the auth answer's UTS browser session
 * could not be checked, so the page never treats that request as signed out. Where UTS browser
 * sessions are off no answer carries `sessionCheckUnavailable`, and this never throws.
 */
export function throwIfSessionCheckUnavailable(auth: {
  sessionCheckUnavailable?: { retryAfterSeconds: number | null };
}): void {
  if (auth.sessionCheckUnavailable) {
    throw new SessionCheckUnavailableError(auth.sessionCheckUnavailable.retryAfterSeconds);
  }
}

/**
 * The `Retry-After` header of a tRPC response whose context refused an unchecked UTS browser
 * session (`contextAuthRefusal`), for the route adapter's `responseMeta`; empty otherwise.
 */
export function sessionCheckResponseHeaders(errors: readonly TRPCError[]): Record<string, string> {
  for (const error of errors) {
    if (
      error.cause instanceof SessionCheckUnavailableError &&
      error.cause.retryAfterSeconds !== null
    ) {
      return { 'Retry-After': String(error.cause.retryAfterSeconds) };
    }
  }
  return {};
}

export type BrowserSessionCookieNames = { session: string; transaction: string };

/**
 * The scoped UTS session facts a request's auth read already resolved: the opaque handle, its hard
 * expiry in Unix seconds, the authority generation it was read from, and whether that generation
 * still holds a live reservation (a mutation in flight). This module defines it so the auth
 * boundary, the tRPC context and the BFF share one shape without loading the UTS client.
 */
export type RequestSessionMintSession = {
  handle: string;
  /** Unix seconds: the hard expiry of the session the handle names. */
  expiresAt: number;
  generation: string | null;
  reservationLive: boolean;
  /**
   * The WorkOS identity the live session signed through, when its `amr` records an SSO
   * sign-in. Resolved with the session, so a mint for an organization-bound target never
   * re-reads the issuer to learn it.
   */
  sso: { connection: string; organization: string | null } | null;
};

/** A resolved request session that passes {@link isLiveRequestSession}. */
export type LiveRequestSession = RequestSessionMintSession & { generation: string };

/**
 * The single liveness rule for a resolved scoped UTS browser session: the session exists, its
 * generation is scoped and non-null, no authority reservation is live, and its hard expiry (Unix
 * seconds) is still ahead. Every credential-minting path uses this predicate.
 */
export function isLiveRequestSession(
  session: RequestSessionMintSession | undefined,
  nowMs: number = Date.now()
): session is LiveRequestSession {
  return (
    session !== undefined &&
    session.generation !== null &&
    !session.reservationLive &&
    session.expiresAt > Math.floor(nowMs / 1000)
  );
}

/**
 * Over HTTPS both cookies carry the `__Host-` prefix, so the browser accepts them only Secure, on
 * `Path=/`, without `Domain`, from a secure origin: a sibling subdomain or a plain-HTTP response
 * cannot plant or overwrite them. Local development runs on plain-HTTP localhost.
 */
export function browserSessionCookieNames(environment: UtsEnvironment): BrowserSessionCookieNames {
  const prefix = environment === 'development' ? '' : '__Host-';
  return { session: `${prefix}kilo-web-session`, transaction: `${prefix}kilo-web-tx` };
}

/**
 * The NextAuth session cookie and its chunks (`.0`, `.1`, …), under NextAuth's own default name:
 * `next-auth.session-token`, prefixed `__Secure-` where the app runs over HTTPS.
 */
export const NEXTAUTH_SESSION_COOKIE = /^(?:__Secure-)?next-auth\.session-token(?:\.\d{1,2})?$/;

/**
 * Whether the request carries a legacy NextAuth session cookie. This answers presence only: the
 * cookie is a credential of the retired browser sign-in and is never decoded or admitted. A
 * browser that holds one is offered the Reconnect page, and its next UTS sign-in expires it.
 */
export function hasNextAuthSessionCookie(header: string | null): boolean {
  if (header === null) return false;
  return header.split(';').some(pair => {
    const separator = pair.indexOf('=');
    return (
      separator !== -1 &&
      pair.slice(separator + 1).trim() !== '' &&
      NEXTAUTH_SESSION_COOKIE.test(pair.slice(0, separator).trim())
    );
  });
}

/** Every value of cookie `name` in a `Cookie` request header. */
export function cookieValues(header: string | null, name: string): string[] {
  if (header === null) return [];
  const values: string[] = [];
  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator !== -1 && pair.slice(0, separator).trim() === name) {
      values.push(pair.slice(separator + 1).trim());
    }
  }
  return values;
}

/**
 * Whether the request carries a UTS browser session cookie for this deployment. Presence only:
 * the session read decides whether it is live. A browser that holds one stays on the UTS sign-in
 * at every ramp stage, including `off`.
 */
export function hasUtsSessionCookie(header: string | null): boolean {
  const environment = utsBrowserSessionEnvironment();
  return (
    environment !== null &&
    cookieValues(header, browserSessionCookieNames(environment).session).length > 0
  );
}

/** The generation-addressed authority cookie the callback publishes beside the session cookie. */
export const SCOPED_AUTHORITY_COOKIE_PREFIX = 'kilo-web-authority-';

// Exact-case on purpose: the strict cookie parser accepts only the exact
// `__Host-` prefix and lowercase name, so presence detection must agree with
// it or a planted marker selects a refusal-only branch over a real session.
const SCOPED_AUTHORITY_PAIR = new RegExp(`^\\s*(__Host-)?${SCOPED_AUTHORITY_COOKIE_PREFIX}`);

function cookieNamePrefix(environment: UtsEnvironment): string {
  return `${environment === 'development' ? '' : '__Host-'}${SCOPED_AUTHORITY_COOKIE_PREFIX}`;
}

/**
 * Whether the request carries any scoped authority cookie, whichever deployment serves it. The
 * authority reader uses this before it knows which environment's setup applies; the serving
 * check below narrows it to this deployment's exact name. A Vercel deployment serves HTTPS,
 * where only a `__Host-` cookie is this origin's own: a sibling subdomain can plant the bare name.
 */
export function hasScopedBrowserAuthorityCookie(
  header: string | null,
  runtime: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  if (header === null) return false;
  const bareAllowed = runtime.VERCEL === undefined;
  return header.split(';').some(pair => {
    const match = SCOPED_AUTHORITY_PAIR.exec(pair);
    return match !== null && (bareAllowed || match[1] !== undefined);
  });
}

/**
 * Whether the request carries a scoped UTS browser authority cookie (`kilo-web-authority-<gen>`).
 * A browser that holds one is a UTS browser even when its session cookie was cleared separately.
 */
export function hasScopedUtsBrowserCookie(header: string | null): boolean {
  const environment = utsBrowserSessionEnvironment();
  if (environment === null || header === null) return false;
  const prefix = cookieNamePrefix(environment);
  return header.split(';').some(pair => {
    const separator = pair.indexOf('=');
    return separator !== -1 && pair.slice(0, separator).trim().startsWith(prefix);
  });
}

/**
 * Whether the request carries any UTS browser cookie: the established session or a scoped
 * authority. This is the precedence check the ramp, the pages and the admin proxy use; a new
 * start still requires an established session (or the ramp decision), never just a marker.
 */
export function hasUtsBrowserCookie(header: string | null): boolean {
  return hasUtsSessionCookie(header) || hasScopedUtsBrowserCookie(header);
}

const PEPPER_BINDING_LABEL = 'kilo-web session pepper v1:';
const NO_PEPPER = 'none';

/**
 * The account's web-session pepper when the session was admitted, as the session cookie keeps it:
 * a labelled SHA-256, never the pepper. Rotating the pepper (sign out everywhere, a block, an
 * account recovery) ends the UTS browser sessions bound to the old one here, exactly as it ends
 * NextAuth sessions, before UTS learns of it.
 */
export function browserSessionPepperBinding(pepper: string | null): string {
  if (pepper === null) return NO_PEPPER;
  return createHash('sha256').update(`${PEPPER_BINDING_LABEL}${pepper}`).digest('base64url');
}

export function isBrowserSessionBindingCurrent(binding: string, pepper: string | null): boolean {
  const left = Buffer.from(binding);
  const right = Buffer.from(browserSessionPepperBinding(pepper));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The most prior handles one retirement receipt carries. */
export const MAX_RETIRED_HANDLES = 8;

declare global {
  var __kiloBrowserSessionReadEpoch: number | undefined;
}

/** Monotonic counter bumped whenever any UTS browser-session read is invalidated (sign-out, hold, fresh read). */
export function browserSessionReadEpoch(): number {
  return globalThis.__kiloBrowserSessionReadEpoch ?? 0;
}

export function bumpBrowserSessionReadEpoch(): void {
  globalThis.__kiloBrowserSessionReadEpoch = browserSessionReadEpoch() + 1;
}
