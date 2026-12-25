/**
 * One classification for a sign-in HTTP response, shared by the native auth
 * POST helper (`auth-fetch`) and the refresh rotation (`credentials`).
 *
 * The production defect this encodes: a terminal refusal (the credential is
 * gone, or the server sent a 4xx with no retry guidance) was treated as a
 * transient one, so the client kept the dead credential and kept asking — the
 * same request reported over and over. A terminal answer must stop the loop,
 * clear the credential it proves dead, and put the person back on sign-in.
 *
 * Pure apart from the telemetry sink and the zod schema that reads one refusal
 * body, so both the fetch boundary and the node test environment can import it.
 */

import * as z from 'zod';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { addTelemetryBreadcrumb, captureTelemetry } from '@/lib/telemetry/error-sink';

/**
 * The one route whose 401 proves the *stored* credential is gone.
 *
 * `native/refresh` consumes the stored refresh token, so a 401 there (unknown,
 * expired, or reused refresh token — see the frozen route contract) is the
 * pair itself being refused: it is cleared, the loop stops, and the person
 * signs in again. A 401 on `native/token` is different: that route takes no
 * bearer, so it refuses the provider credential the *attempt* presented (an
 * email code, a one-time ticket, an Apple/Google ID token). It is terminal for
 * that attempt — never retried — but it is not proof a stored session is dead,
 * and clearing one on a mistyped code would sign out a healthy device.
 */
const STORED_CREDENTIAL_ROUTE = '/api/auth/native/refresh';

/**
 * The refusal bodies the frozen native refresh contract lets that route write
 * beside a refusal of the *stored* credential:
 * `401 { error: 'INVALID_REFRESH_TOKEN' | 'SESSION_REVOKED' | 'USER_BLOCKED' }`.
 * The route's fourth body, `400 { error: 'INVALID_REQUEST' }`, is its
 * unreadable-body answer: it says nothing about a stored pair, and a 400 is
 * already terminal here, so it has no place in a 403 discriminator — a gateway
 * that answers 403 with the same generic word would otherwise end a session the
 * route never refused. The route has no other status, so a body outside this
 * schema did not come from it.
 */
const RefreshRefusalBodySchema = z.object({
  error: z.enum(['INVALID_REFRESH_TOKEN', 'SESSION_REVOKED', 'USER_BLOCKED']),
});

/** True when a response body is one the native refresh route writes for a refusal. */
function isRefreshRefusalBody(body: unknown): boolean {
  return RefreshRefusalBodySchema.safeParse(body).success;
}

/**
 * Every route whose terminal refusal {@link reportAuthTerminalFailure} reports:
 * the native auth POSTs (`postAuth`) and the refresh rotation. The
 * network-error fetch wrapper reads this list so it does not file a second
 * event for the same refusal (KILO-APP-2N2 duplicated KILO-APP-2VV). Typing
 * the callers' `route` with it keeps the list complete.
 */
const AUTH_TERMINAL_ROUTES = [
  '/api/auth/native/otp',
  '/api/auth/native/token',
  STORED_CREDENTIAL_ROUTE,
  '/api/auth/passkey/authenticate',
  '/api/auth/passkey/register',
  '/api/auth/passkey/management/authorize',
  '/api/auth/passkey/management/email-code',
  '/api/auth/passkey/management/sso/start',
  '/api/auth/passkey/management/sso/collect',
] as const;

export type AuthTerminalRoute = (typeof AUTH_TERMINAL_ROUTES)[number];

/** True when the auth layer reports this route's terminal refusals itself. */
export function isAuthTerminalRoute(path: string): path is AuthTerminalRoute {
  return AUTH_TERMINAL_ROUTES.some(route => route === path);
}

export type AuthResponseClass =
  /** 2xx: the route answered. */
  | { readonly kind: 'success' }
  /**
   * Do not retry. `clearCredential` is true when the refusal proves the stored
   * pair is dead (a 401 on the refresh route).
   */
  | { readonly kind: 'terminal'; readonly status: number; readonly clearCredential: boolean }
  /** Retryable: a 408, 429 or 5xx carries the server's own back-off, if it named one. */
  | { readonly kind: 'retry'; readonly status: number; readonly retryAfterMs: number | undefined };

/**
 * `Retry-After` as milliseconds from `now`. Accepts both forms RFC 9110 allows
 * — delta-seconds and an HTTP-date — and returns `undefined` for anything else
 * so an unparseable header never invents a wait. A date in the past is 0.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  if (header === null || header === undefined) {
    return undefined;
  }
  const trimmed = header.trim();
  if (trimmed === '') {
    return undefined;
  }
  if (/^\d+$/u.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  // HTTP-date headers (RFC 9110 IMF-fixdate) contain spaces that parseTimestamp's
  // PostgreSQL space-to-T normalization would break, so parse the header directly.
  // eslint-disable-next-line no-direct-date-parse/no-direct-date-parse -- HTTP-date headers are not backend timestamps
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return undefined;
  }
  return Math.max(0, parsed - now);
}

/**
 * Classify a sign-in response. A 401 is terminal (and clears the stored
 * credential on a credential route). A 408, 429 or 5xx is retryable and carries
 * the server's `Retry-After` when it sent one. A 403 on the refresh route is
 * retryable too unless its body is one the route itself writes: the route has
 * no 403 branch, so the answer came from an intermediary in front of it. Every
 * other 4xx — and the 1xx/3xx a sign-in route never returns — is terminal:
 * retrying it cannot change it.
 */
export function classifyAuthResponse(args: {
  path: string;
  status: number;
  retryAfterHeader?: string | null;
  /**
   * The parsed response body, when the caller read it; consulted only for the
   * refresh route's 403.
   */
  body?: unknown;
  now?: number;
}): AuthResponseClass {
  const { path, status } = args;
  if (status >= 200 && status < 300) {
    return { kind: 'success' };
  }
  if (status === 401) {
    return { kind: 'terminal', status, clearCredential: path === STORED_CREDENTIAL_ROUTE };
  }
  if (status === 408 || status === 429 || status >= 500) {
    return {
      kind: 'retry',
      status,
      retryAfterMs: parseRetryAfterMs(args.retryAfterHeader, args.now),
    };
  }
  // A 403 on the refresh route without the route's refusal body is an edge or
  // proxy refusal (a WAF blocks a region, a VPN exit, or a network that answers
  // every request): it proves nothing about the stored pair, so the session
  // stays and the rotation retries later instead of signing the person out.
  if (status === 403 && path === STORED_CREDENTIAL_ROUTE && !isRefreshRefusalBody(args.body)) {
    return {
      kind: 'retry',
      status,
      retryAfterMs: parseRetryAfterMs(args.retryAfterHeader, args.now),
    };
  }
  return { kind: 'terminal', status, clearCredential: false };
}

/**
 * The stable fingerprint of one terminal sign-in failure. It names the route
 * and the status only — never the retry count, a duration, or a token — so
 * every repeat collapses into the same issue instead of counting once per try.
 */
export function authTerminalFingerprint(route: string, status: number): string[] {
  return ['auth-terminal', route, String(status)];
}

// One report per terminal failure per auth epoch, keyed by the route, status
// and the bounded refusal class the answer names. The retry loop is what
// produced a report per try; once it stops, this is the belt-and-braces that
// keeps a late duplicate from opening a second event for the same refusal.
//
// The class is part of the key because one status carries materially different
// refusals: the refresh route's 401 names INVALID_REFRESH_TOKEN, SESSION_REVOKED
// or USER_BLOCKED, and an ordinary expiry must never spend the report a later
// revocation or block owes. The epoch is part of it because a new sign-in opens
// a new session whose refusals are new events, so a previous session's report
// can never suppress this one's. An answer this process cannot classify is
// never claimed at all: an unknown cause keeps its event.
const reportedTerminalFailures = new Set<string>();
let reportedTerminalFailuresEpoch = -1;

/** The bounded refusal classes the terminal reporter tells apart. */
type AuthRefusalClass =
  | 'invalid_refresh_token'
  | 'session_revoked'
  | 'user_blocked'
  | 'attempt_refused'
  | 'attempt_blocked'
  | 'admission_required';

/** What the answer itself names: its parsed body, its server error code, or both. */
export type AuthRefusalAnswer = { readonly body?: unknown; readonly code?: string };

/** The 403 code an attempt route writes for a refused device admission. */
const ADMISSION_REQUIRED_CODE = 'ADMISSION_REQUIRED';
/** The 403 code the sign-in routes write for a blocked account. */
const ATTEMPT_BLOCKED_CODE = 'BLOCKED';

/**
 * The refusal class an answer names, or undefined when this process cannot
 * tell: the refresh route's 401 is classified from its typed refusal body,
 * an attempt route's 401 refuses that attempt's credential, and its 403 is
 * classified only from a bounded server code — a bodyless or unrecognized 403
 * stays unknown. Never reads raw body text.
 */
function refusalClassOf(
  route: string,
  status: number,
  answer: AuthRefusalAnswer | undefined
): AuthRefusalClass | undefined {
  if (route === STORED_CREDENTIAL_ROUTE) {
    if (status !== 401) {
      return undefined;
    }
    const parsed = RefreshRefusalBodySchema.safeParse(answer?.body);
    if (!parsed.success) {
      return undefined;
    }
    // The schema admits exactly these three refusal bodies; the switch names
    // them instead of indexing a map with a server-controlled string.
    switch (parsed.data.error) {
      case 'INVALID_REFRESH_TOKEN': {
        return 'invalid_refresh_token';
      }
      case 'SESSION_REVOKED': {
        return 'session_revoked';
      }
      case 'USER_BLOCKED': {
        return 'user_blocked';
      }
      default: {
        return undefined;
      }
    }
  }
  if (status === 401) {
    return 'attempt_refused';
  }
  // The code is server-controlled and may be any string (`constructor`,
  // `toString`, …), so it is compared, never used as an object key.
  if (status === 403 && answer?.code === ATTEMPT_BLOCKED_CODE) {
    return 'attempt_blocked';
  }
  if (status === 403 && answer?.code === ADMISSION_REQUIRED_CODE) {
    return 'admission_required';
  }
  return undefined;
}

// The claims of the current epoch. A sign-in or sign-out bumps the shared auth
// epoch, and the first claim after that starts the new session's set, so the
// reset rides the existing auth lifecycle seam rather than a test-only call.
function currentEpochTerminalReports(): Set<string> {
  const epoch = currentAuthEpoch();
  if (epoch !== reportedTerminalFailuresEpoch) {
    reportedTerminalFailures.clear();
    reportedTerminalFailuresEpoch = epoch;
  }
  return reportedTerminalFailures;
}

/** Test seam: forget the current epoch's terminal reports. */
export function resetAuthTerminalReports(): void {
  reportedTerminalFailures.clear();
  reportedTerminalFailuresEpoch = -1;
}

/**
 * Claim the one report this epoch may file for this refusal: true on the first
 * call, false on every repeat of the same route, status and refusal class. An
 * answer with no known class is always claimed, so an unknown cause is never
 * collapsed with a distinguishable refusal or with itself.
 *
 * The call itself marks the failure as reported, so it is not a question to ask
 * out of curiosity: a claim spends this epoch's single report for that refusal,
 * and a `reportAuthTerminalFailure` after it files only a breadcrumb.
 */
export function claimAuthTerminalFailureReport(
  route: string,
  status: number,
  answer?: AuthRefusalAnswer
): boolean {
  const refusal = refusalClassOf(route, status, answer);
  if (refusal === undefined) {
    return true;
  }
  const claims = currentEpochTerminalReports();
  const key = `${route}:${status}:${refusal}`;
  if (claims.has(key)) {
    return false;
  }
  claims.add(key);
  return true;
}

/**
 * True when this epoch already filed a terminal event for the refresh route,
 * which is how the sign-out branch knows the refused refresh that ended the
 * session owns an event of its own. An answer no class covered records no
 * claim, so the sign-out keeps its event in that case too.
 */
export function hasCurrentEpochRefreshTerminalReport(): boolean {
  const prefix = `${STORED_CREDENTIAL_ROUTE}:`;
  for (const key of currentEpochTerminalReports()) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Report one terminal sign-in failure, at most once per epoch and refusal
 * class, with the stable fingerprint above. Two answers are expected rather
 * than defects, and they are filed at warning level: the expiry of the stored
 * credential on the refresh route, and a 401 on an attempt route, which
 * refuses the code, ticket, ID token or passkey the attempt presented. Every
 * other terminal refusal names a defect and stays at error. Same tags and
 * fingerprint either way, so one route and status keeps one issue and only its
 * severity moves; the refusal class rides in the tags. `answer` is the
 * already-parsed refusal body (never raw text) and the server error code, used
 * only to tell refusals the same status cannot. Never throws; a no-op until a
 * telemetry sink is installed.
 *
 * One exception: a 403 whose caller inspected the body and found no Kilo
 * `{ error: string }` code (`answer` present, `answer.code` undefined) is an
 * edge or WAF refusal in front of the route, not the server answering. It
 * leaves a breadcrumb only and files no event, so a firewall blocking a
 * region or network cannot open an auth-defect issue. A caller that omits
 * `answer` entirely never inspected the body, so its 403 keeps its event.
 */
export function reportAuthTerminalFailure(
  route: AuthTerminalRoute,
  status: number,
  answer?: AuthRefusalAnswer
): void {
  if (
    status === 403 &&
    answer !== undefined &&
    answer.code === undefined &&
    !isRefreshRefusalBody(answer.body)
  ) {
    addTelemetryBreadcrumb({
      category: 'auth',
      message: 'auth edge refusal',
      level: 'warning',
      data: { 'auth.route': route, 'http.status': 403, 'auth.outcome': 'edge_refusal' },
    });
    return;
  }
  const refusal = refusalClassOf(route, status, answer);
  if (!claimAuthTerminalFailureReport(route, status, answer)) {
    // This epoch already filed the one event for this refusal: a repeat is a
    // breadcrumb on that signal's trail, not a second event. The kept event
    // preserves the refusal class (and, for a 403, the admission signal) in
    // its tags and fingerprint.
    addTelemetryBreadcrumb({
      category: 'auth',
      message: 'auth terminal failure (repeat)',
      level: 'warning',
      data: {
        'auth.route': route,
        'http.status': status,
        'auth.outcome': 'terminal',
        ...(refusal === undefined ? {} : { 'auth.refusal': refusal }),
      },
    });
    return;
  }
  const expectedRefusal = status === 401;
  captureTelemetry({
    level: expectedRefusal ? 'warning' : 'error',
    error: new Error(`Terminal sign-in failure: ${status} on ${route}`),
    tags: {
      'error.subsystem': 'auth',
      'auth.outcome': 'terminal',
      'auth.route': route,
      'http.status': status,
      ...(refusal === undefined ? {} : { 'auth.refusal': refusal }),
    },
    contexts: { auth: { route, status, outcome: 'terminal' } },
    fingerprint: authTerminalFingerprint(route, status),
  });
}
