import { createHash, timingSafeEqual } from 'node:crypto';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import type { TRPCError } from '@trpc/server';
import { SESSION_CHECK_UNAVAILABLE_DIGEST } from '@kilocode/web-shared/lib/uts-bff/session-check';

/**
 * The serving environment and the cookie names of the `kilo-web` browser sessions (design 5.1,
 * 5.5). This module stays light, so the session read can ask whether the deployment serves UTS
 * browser sessions, and whether the request carries their cookie, without loading the UTS client.
 *
 * Issuance and the unscoped transition read are on wherever UTS registers a `kilo-web` callback:
 * Vercel production, the `staging` custom environment, and a process outside Vercel (local
 * development and tests: `VERCEL` unset, and `VERCEL_ENV` and `VERCEL_TARGET_ENV` each unset or
 * `development`, the value the tracked `apps/web/.env.test` carries; `adminNetworkDecision` reads
 * it the same way). A deployment is `production` or `preview`, so a Vercel build with a missing
 * variable never gets cookies without the `__Host-` prefix. Any other deployment (a preview)
 * serves no UTS browser session: its untagged NextAuth session is read as before. Scoped read and
 * end still use their registered deployment.
 */
export function utsBrowserSessionEnvironment(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  return utsBrowserSessionServingEnvironment(runtime);
}

export function utsBrowserSessionServingEnvironment(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  const { VERCEL: vercel, VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production' && target === 'production') return 'production';
  if (environment === 'preview' && target === 'staging') return 'staging';
  const local = (value: string | undefined) => value === undefined || value === 'development';
  if (vercel === undefined && local(environment) && local(target)) return 'development';
  return null;
}

/**
 * Where this deployment starts a new UTS browser sign-in: the serving environment while
 * `UTS_BROWSER_SESSIONS=on`, otherwise null. The UTS issuer reads the same switch name and serves
 * the `kilo-web` authorization, with guided account migration in place of account creation, only
 * while its own is on. Both sides fail closed: off here, sign-in is unavailable and never falls
 * back to a legacy sign-in; off at the issuer, its `kilo-web` authorization answers unavailable.
 * Sessions already issued are still read and ended.
 */
export function utsBrowserSignInEnvironment(
  runtime: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  return runtime.UTS_BROWSER_SESSIONS === 'on'
    ? utsBrowserSessionServingEnvironment(runtime)
    : null;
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
    return separator !== -1 && NEXTAUTH_SESSION_COOKIE.test(pair.slice(0, separator).trim());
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
