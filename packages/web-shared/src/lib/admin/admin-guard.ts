import 'server-only';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isAdminStepUpEnabled } from '@kilocode/web-shared/lib/config.server';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';

import { isWebSessionCurrent } from '@kilocode/web-shared/lib/web-session-revocation';

import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { methodFromHeaders } from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  adminNetworkRefusal,
  type AdminNetworkRefusal,
} from '@kilocode/web-shared/lib/admin/admin-network';
import {
  ADMIN_STEP_UP_ABSENT,
  isBrowserSessionCredential,
  StepUpRequiredError,
  type AdminStepUpDecision,
  type AdminStepUpState,
  type PrivilegedActionClass,
  type PrivilegedCredentialKind,
  type PrivilegedTarget,
  type StepUpSurface,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  BROWSER_SESSION_REQUIRED_MESSAGE,
  runStepUpGuard,
  stepUpRequirement,
} from '@kilocode/web-shared/lib/admin/step-up-guard';
import { AuthContextError } from '@kilocode/web-shared/lib/trpc/transport';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { isOperationStepUpClass } from '@kilocode/web-shared/lib/admin/step-up-policy';
import { ADMIN_REST_WRITING_GET_ROUTES } from '@kilocode/web-shared/lib/admin/privileged-inventory';

/**
 * How the admission treats the passkey step-up for one request.
 *
 * - `request`: the guard checks the proof now. A session class needs a live
 *   session proof; an operation class claims the one proof minted for this
 *   action class, route, method and target. A target given as a function is
 *   resolved only after the role, network and session checks pass.
 * - `bootstrap`: no proof. Only `stepUp.getStatus` and `POST /api/auth/step-up`
 *   use it, because they exist to report or mint the proof.
 * - `resolver`: no proof here. Only the admin procedures listed in
 *   `ADMIN_STEP_UP_SELF_GUARDED_ROUTES` use it: each resolver resolves its
 *   organization first and then requires a proof bound to it, also when the
 *   switch is off.
 */
/**
 * A caller's own check that this staff request may proceed, such as a live
 * organization or an approved support grant. It receives the current primary
 * row and throws to refuse. It runs after the role, network and session checks
 * and before the proof, so a refused request never spends or asks for one.
 */
export type StaffAuthorization = (currentUser: User) => Promise<void>;

export type StaffProof =
  | {
      kind: 'request';
      target: PrivilegedTarget | (() => Promise<PrivilegedTarget>);
      authorize?: StaffAuthorization;
    }
  | { kind: 'bootstrap' }
  | { kind: 'resolver' };

export type StaffAdmissionRequest = {
  /** The row the transport authenticated. Only its id and role precheck are read. */
  user: User;
  /** The primary row, when the transport already read it for this request. */
  primaryUser?: User;
  /**
   * The provenance the request boundary established. A missing value is not a
   * browser session: a context that did not prove one never gets staff authority.
   */
  credential: PrivilegedCredentialKind | undefined;
  webSessionId: string | null | undefined;
  webSessionPepper: string | null | undefined;
  utsPasskeyVerifiedAt?: Date | null;
  headers: Headers;
  surface: StepUpSurface;
  route: string | null;
  /**
   * The tRPC procedure type (`query`, `mutation`, `subscription`) on the `trpc` surface, the HTTP
   * method on the `rest` surface.
   */
  method: string | null;
  actionClass: PrivilegedActionClass;
  proof: StaffProof;
  /**
   * Asks the session's issuer whether it still holds the browser session, after the network,
   * credential and origin checks and before the primary row or any proof is read. A request's
   * session read can trail the issuer by its cache window; staff authority never does. It is told
   * whether the request only reads, so a read may reuse a confirmation a few seconds old while a
   * write always asks again.
   */
  freshSession?: (readOnly: boolean) => Promise<StaffRefusal | null>;
};

export type StaffAdmission = {
  /** The current primary row: the role, block and session pepper this request acts with. */
  user: User;
  stepUp: AdminStepUpState;
  /** What a `request` proof covered; null for `bootstrap` and `resolver`. */
  decision: AdminStepUpDecision | null;
};

export type StaffRefusal =
  | { kind: 'not_staff' }
  | { kind: 'network'; denial: AdminNetworkRefusal & { clientAddress: string | null } }
  | { kind: 'reauth' }
  | { kind: 'cross_origin' }
  /** The issuer no longer holds the browser session. */
  | { kind: 'session_ended' }
  /** The issuer could not be asked; the request may be retried. */
  | { kind: 'session_unavailable'; retryAfterSeconds: number | null }
  | { kind: 'step_up'; cause: StepUpRequiredError; message: string };

export type StaffAdmissionResult =
  | { ok: true; admission: StaffAdmission }
  | { ok: false; refusal: StaffRefusal };

function refused(refusal: StaffRefusal): StaffAdmissionResult {
  return { ok: false, refusal };
}

/** The HTTP methods that change nothing. */
const SAFE_HTTP_METHODS: Record<string, true> = { GET: true, HEAD: true, OPTIONS: true };

function isAdminRestWritingGetRoute(route: string | null): boolean {
  if (route === null) return false;
  const normalized = route.length > 1 ? route.replace(/\/+$/, '') : route;
  return ADMIN_REST_WRITING_GET_ROUTES.includes(normalized);
}

/**
 * Whether a staff browser-session request may change state: a safe HTTP method, or a
 * request the app's own pages sent. `Origin` must name the app origin exactly; a
 * request without one must carry `Sec-Fetch-Site: same-origin`. A sibling origin
 * under the same site gets the `SameSite=Lax` cookies on a simple POST (a tRPC
 * `multipart/form-data` mutation included), so the cookie alone never proves the app sent it.
 *
 * A tRPC mutation always needs that proof, whatever HTTP method `proxy.ts` stamped or whether it
 * stamped one: only an in-process caller, with neither a stamp nor a cookie, has no browser request
 * behind it. A tRPC query reads the stamp, and a REST caller names its own HTTP method; a null
 * method there is an in-process caller.
 */
/**
 * Whether a tRPC mutation arriving over HTTP was sent by the app's own
 * pages: `Origin` names the app origin exactly, or carries no `Origin` and
 * `Sec-Fetch-Site: same-origin`. An in-process caller — neither a method
 * stamp from `proxy.ts` nor a cookie — has no browser request behind it and
 * passes. Shared by the staff admission above and the ordinary
 * cookie-authenticated mutation gate in `trpc/init.ts`, so both surfaces
 * apply the one origin rule.
 */
export function isAppOriginMutationRequest(headers: Headers): boolean {
  if (methodFromHeaders(headers) === null && !headers.has('cookie')) return true;
  const origin = headers.get('origin');
  if (origin !== null) return origin === APP_URL;
  return headers.get('sec-fetch-site') === 'same-origin';
}

/**
 * Whether a request demonstrably came from the app's own origin: an exact app
 * `Origin` with no contradictory fetch metadata, or no `Origin` and
 * `Sec-Fetch-Site: same-origin`. Fail-closed: missing, opaque, foreign or
 * contradictory provenance is refused.
 */
export function isAppOriginRequest(headers: Headers): boolean {
  const origin = headers.get('origin');
  const fetchSite = headers.get('sec-fetch-site');
  if (origin !== null) {
    return origin === APP_URL && (fetchSite === null || fetchSite === 'same-origin');
  }
  return fetchSite === 'same-origin';
}

function isAppOriginStaffRequest(request: StaffAdmissionRequest): boolean {
  const { headers } = request;
  if (request.surface === 'trpc' && request.method === 'mutation') {
    return isAppOriginMutationRequest(headers);
  }
  if (request.surface === 'rest' && isAdminRestWritingGetRoute(request.route)) {
    return isAppOriginRequest(headers);
  }
  const method = request.surface === 'trpc' ? methodFromHeaders(headers) : request.method;
  if (method === null || SAFE_HTTP_METHODS[method.toUpperCase()] === true) return true;
  const origin = headers.get('origin');
  if (origin !== null) return origin === APP_URL;
  return headers.get('sec-fetch-site') === 'same-origin';
}

/** Whether a staff request only reads: a tRPC query or a safe HTTP method, never an operation. */
function isReadOnlyStaffRequest(request: StaffAdmissionRequest): boolean {
  if (isOperationStepUpClass(request.actionClass)) return false;
  if (request.surface === 'rest' && isAdminRestWritingGetRoute(request.route)) return false;
  if (request.surface === 'trpc') return request.method === 'query';
  return request.method !== null && SAFE_HTTP_METHODS[request.method.toUpperCase()] === true;
}

/**
 * The one admission for staff authority. Ordinary requests never call it.
 *
 * In order: the transport's row must be an admin (no I/O), the network must be
 * allowed, the request must come from a browser session (NextAuth or UTS), the
 * primary row must still be an unblocked admin, the session pepper must match
 * that row, and the proof the request names must hold, bound to that session's
 * own id.
 *
 * A browser session without a web-session id is refused with `SESSION_UNBOUND`
 * before any action or resolver proof: it can never bind one, so it never holds
 * staff authority. A `bootstrap` proof is the

 * exception: `stepUp.getStatus` and `POST /api/auth/step-up` exist to report or
 * mint the proof, so they read the session's state and answer `sessionBound:
 * false` rather than refusing an unbound session in a loop.
 *
 * Returns a refusal for a policy verdict. Throws only for an unexpected failure
 * (a database error, or an operation that cannot name a proof binding).
 */
export async function admitStaff(request: StaffAdmissionRequest): Promise<StaffAdmissionResult> {
  if (!request.user.is_admin) return refused({ kind: 'not_staff' });

  const denial = adminNetworkRefusal(request.headers, {
    route: request.route,
    kiloUserId: request.user.id,
  });
  if (denial) return refused({ kind: 'network', denial });

  if (!isBrowserSessionCredential(request.credential)) {
    return refused({
      kind: 'step_up',
      cause: stepUpRequirement({
        code: 'BEARER_NOT_ALLOWED',
        actionClass: request.actionClass,
        operation: null,
      }),
      message: BROWSER_SESSION_REQUIRED_MESSAGE,
    });
  }

  // Before any proof is read or spent: a mutation another origin sent never holds staff authority.
  if (!isAppOriginStaffRequest(request)) {
    return refused({ kind: 'cross_origin' });
  }

  if (request.freshSession) {
    const sessionRefusal = await request.freshSession(isReadOnlyStaffRequest(request));
    // An ended session never reads step-up state. Only the issuer being unreachable lets the
    // `bootstrap` status read answer, since it grants nothing.
    if (
      sessionRefusal &&
      !(request.proof.kind === 'bootstrap' && sessionRefusal.kind === 'session_unavailable')
    ) {
      return refused(sessionRefusal);
    }
  }

  const current = request.primaryUser ?? (await findUserById(request.user.id, db));
  if (
    !current ||
    current.id !== request.user.id ||
    isBlockedAccount(current) ||
    !current.is_admin
  ) {
    return refused({ kind: 'not_staff' });
  }
  if (!isWebSessionCurrent(request.webSessionPepper, current)) {
    return refused({ kind: 'reauth' });
  }

  const { proof } = request;
  // The bootstrap proof exists to report or mint a proof, so it never refuses a session: an
  // unbound legacy session is told `sessionBound: false` instead of looping on a refusal.
  if (proof.kind === 'bootstrap') {
    return { ok: true, admission: { user: current, stepUp: ADMIN_STEP_UP_ABSENT, decision: null } };
  }
  // A legacy browser session carries no web-session id, so no step-up proof can bind it. It is
  // refused before any action or resolver proof, whichever proof kind the route names; a
  // resolver route's own guard could only refuse it the same way.
  if (!request.webSessionId) {
    return refused({
      kind: 'step_up',
      cause: stepUpRequirement({
        code: 'SESSION_UNBOUND',
        actionClass: request.actionClass,
        operation: null,
      }),
      message: 'MFA is required for this action',
    });
  }
  if (proof.kind === 'resolver') {
    return { ok: true, admission: { user: current, stepUp: ADMIN_STEP_UP_ABSENT, decision: null } };
  }

  await proof.authorize?.(current);
  const target = typeof proof.target === 'function' ? await proof.target() : proof.target;
  try {
    const stepUp = await runStepUpGuard({
      userId: current.id,
      credential: request.credential,
      webSessionId: request.webSessionId,
      utsPasskeyVerifiedAt: request.utsPasskeyVerifiedAt,
      actionClass: request.actionClass,
      target,
      enabled: isAdminStepUpEnabled(),

      route: request.route,
      method: request.method,
      surface: request.surface,
    });
    return {
      ok: true,
      admission: {
        user: current,
        stepUp,
        decision: { actionClass: request.actionClass, target },
      },
    };
  } catch (error) {
    if (error instanceof TRPCError && error.cause instanceof StepUpRequiredError) {
      return refused({ kind: 'step_up', cause: error.cause, message: error.message });
    }
    throw error;
  }
}

/**
 * Cause of a staff refusal that is not a step-up refusal, so a handler can
 * recognize it without comparing messages. The tRPC error formatter does not
 * expose it; a step-up refusal keeps `StepUpRequiredError` as its cause, which
 * the formatter publishes as `data.stepUp`.
 */
export class StaffRefusalCause extends Error {
  readonly kind: StaffRefusalKind;

  constructor(kind: StaffRefusalKind) {
    super(kind);
    this.name = 'StaffRefusalCause';
    this.kind = kind;
  }
}

type StaffRefusalKind = Exclude<StaffRefusal['kind'], 'step_up'> | 'different_operation';

/**
 * The issuer no longer holds the staff request's session. It is the context's own sign-out
 * cause, so the formatter still tells the client to sign in again (`data.authRequired`).
 */
class StaffSessionEndedCause extends AuthContextError {}

/** The issuer could not be asked; it keeps the retryable 503 with `Retry-After`. */
class StaffSessionUnavailableCause extends SessionCheckUnavailableError {}

/**
 * Which staff admission refusal a tRPC error is, or null when it is not one.
 * A step-up refusal from any guard reports `step_up`.
 */
export function staffRefusalKind(error: unknown): StaffRefusalKind | 'step_up' | null {
  if (!(error instanceof TRPCError)) return null;
  if (error.code === 'UNAUTHORIZED' && error.cause instanceof StaffSessionEndedCause)
    return 'session_ended';
  if (error.code === 'SERVICE_UNAVAILABLE' && error.cause instanceof StaffSessionUnavailableCause)
    return 'session_unavailable';
  if (error.code !== 'FORBIDDEN') return null;
  if (error.cause instanceof StepUpRequiredError) return 'step_up';
  if (error.cause instanceof StaffRefusalCause) return error.cause.kind;
  return null;
}

/**
 * The refusal for a request whose measured step-up decision does not cover the
 * action, target or operation a later guard in the same request names. One
 * request is evaluated once, so it is never asked for a second proof.
 */
export function differentOperationError(): TRPCError {
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'This request was verified for a different operation',
    cause: new StaffRefusalCause('different_operation'),
  });
}

/** The tRPC refusal for a staff admission, in the shapes `adminProcedure` has always used. */
export function staffRefusalTrpcError(refusal: StaffRefusal): TRPCError {
  switch (refusal.kind) {
    case 'not_staff':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'Admin access required',
        cause: new StaffRefusalCause('not_staff'),
      });
    case 'network':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: refusal.denial.message,
        cause: new StaffRefusalCause('network'),
      });
    case 'reauth':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'Reauthentication required',
        cause: new StaffRefusalCause('reauth'),
      });
    case 'cross_origin':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cross-origin admin request refused',
        cause: new StaffRefusalCause('cross_origin'),
      });
    case 'session_ended':
      // The same answer as a context without a session, so the client signs in again.
      return new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'User not authenticated - no user to set on context',
        cause: new StaffSessionEndedCause(),
      });
    case 'session_unavailable':
      return new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'The browser session could not be checked; retry later',
        cause: new StaffSessionUnavailableCause(refusal.retryAfterSeconds),
      });
    case 'step_up':
      return new TRPCError({ code: 'FORBIDDEN', message: refusal.message, cause: refusal.cause });
  }
}
