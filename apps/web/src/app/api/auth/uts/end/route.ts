import { randomBytes } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { kilocode_users } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

import {
  bumpBrowserSessionReadEpoch,
  cookieValues,
  isSecureBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  isWebSessionCurrent,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  advanceUserAuthorityVersion,
  holdsWebAuthority,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  browserSessionResponse,
  browserSessionSetup,
  endBrowserSession,
  isAppOriginSubmission,
  readBrowserSession,
  retiredNextAuthSessionCookies,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { expiredDbscCookies } from '@kilocode/web-shared/lib/uts-bff/dbsc';
import {
  browserReservation,
  browserReservationIsLive,
  completedBrowserEnd,
  consumeBrowserContinuation,
  deletedBrowserCookies,
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  markBrowserEndRotation,
  ownsBrowserReservation,
  pendingBrowserEnd,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  staleBrowserAuthorityCookies,
  retireBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { authAuditRequestFromHeaders } from '@/lib/auth/auth-audit';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { revokeLocalWebSession } from '@/lib/auth/revoke-local-web-session';
import {
  endUtsBrowserSessionsOf,
  recordSignOut,
  signOutEndedSession,
} from '@/lib/auth/uts-sign-out-everywhere';
import { SIGN_OUT_CLEAR_SITE_DATA } from '@/lib/auth/sign-out-scope';
import * as utsEndContract from '@/lib/auth/uts-end-contract';
import { getPostgresErrorCode } from '@/lib/db-errors';

const scopeSchema = z.enum(['end', 'end_all']);

const ROUTE = '/api/auth/uts/end';
const KNOWN_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'DOMException',
  'DrizzleQueryError',
  'DatabaseError',
  'PostgresError',
  'NeonDbError',
  'ZodError',
  'BoundedJsonTooLargeError',
  'ReplyError',
  'FetchError',
]);
const RECEIPT_LIFETIME_SECONDS = 120;
const MAX_UTS_END_BODY_BYTES = 16 * 1024;

type EndOperation =
  | 'read_authority'
  | 'read_auth'
  | 'read_browser_session'
  | 'store_continuation'
  | 'consume_continuation'
  | 'read_continuation'
  | 'release_authority'
  | 'revoke_web_sessions'
  | 'revoke_local_session'
  | 'end_browser_session'
  | 'end_uts_sessions'
  | 'retire_authority'
  | 'record_sign_out';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return KNOWN_ERROR_NAMES.has(error.name) ? error.name : 'Error';
}

/** One structured line per unexpected end exception: bounded operation and error metadata only. */
function reportEndError(operation: EndOperation, error: unknown): void {
  const errorCode = getPostgresErrorCode(error);
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'uts.end.error',
      route: ROUTE,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  const reported = new Error(
    `uts.end.error:${operation}:${errorName}${errorCode === null ? '' : `:${errorCode}`}`
  );
  reported.name = errorName;
  captureException(reported, {
    tags: {
      route: ROUTE,
      operation,
      ...(errorCode === null ? {} : { errorCode }),
    },
  });
}

function newEndReceipt(): string {
  const bytes = randomBytes(32);
  bytes.writeUInt32BE(Math.floor(Date.now() / 1000) + RECEIPT_LIFETIME_SECONDS);
  return bytes.toString('base64url');
}

function receiptIsLive(receipt: string): boolean {
  // Every admission and replay still matches the hash of the entire server-issued receipt.
  return Buffer.from(receipt, 'base64url').readUInt32BE() * 1000 > Date.now();
}

async function revokeCurrentWebSessions(
  userId: string,
  pepper: string | null,
  scoped?: { authority: BrowserAuthority; receipt: string }
): Promise<boolean> {
  const copy = webAccountCopyEnabled();
  const rotate = async (tx: DrizzleTransaction) => {
    const [user] = await tx
      .select({ web_session_pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('update');
    if (!user || !isWebSessionCurrent(pepper, user)) return false;
    if (scoped && !(await markBrowserEndRotation(scoped.authority, scoped.receipt, tx)))
      return false;
    await revokeWebSessions(userId, tx);
    // A hold-enrolled account's authority row belongs to its prepared hold: advancing it would
    // throw, while the pepper rotation above already ends the account's web sessions.
    if (copy && !(await holdsWebAuthority(tx, userId))) {
      await advanceUserAuthorityVersion(tx, userId, { invalidates: true });
    }
    return true;
  };
  if (copy) return withWebAuthorityWriter(rotate);
  const rotated = await db.transaction(rotate);
  if (rotated) bumpBrowserSessionReadEpoch();
  return rotated;
}

export async function POST(request: Request): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const tagged = hasScopedBrowserAuthority(cookieHeader);
  const scoped = tagged || hasBrowserBinding(cookieHeader);
  const setup = browserSessionSetup(undefined, undefined, scoped ? 'existing' : 'issue');
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (request.headers.has('authorization') || !isAppOriginSubmission(setup, request)) {
    return browserSessionResponse({ status: 403, json: { status: 'forbidden' } });
  }
  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_UTS_END_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return browserSessionResponse({ status: 413, json: { status: 'payload_too_large' } });
    }
    throw error;
  }
  const body = utsEndContract.utsEndRequestSchema.safeParse(rawBody);
  if (!body.success)
    return browserSessionResponse({ status: 400, json: { status: 'invalid_request' } });

  const secure = isSecureBrowserAuthority(setup);
  let expiryCookies: readonly string[] = [];
  // Every `ended` answer confirms this browser signed out (including one-step legacy sign-out from
  // `prepare`), expiring any DBSC bound cookie and clearing the HTTP cache; a `prepared` receipt
  // and every refusal or retry keep the cache.
  const ended = (setCookies: readonly string[] = expiryCookies) => {
    const response = browserSessionResponse({
      status: 200,
      json: { status: 'ended' } satisfies utsEndContract.UtsEndEndedResponse,
      setCookies: [...setCookies, ...expiredDbscCookies(cookieHeader)],
    });
    response.headers.set('Clear-Site-Data', SIGN_OUT_CLEAR_SITE_DATA);
    return response;
  };
  const refused = () =>
    browserSessionResponse({
      status: 409,
      json: { status: 'fresh_action_required' },
      setCookies: expiryCookies,
    });
  const retry = (retryAfterSeconds: number | null = null) =>
    browserSessionResponse({
      status: 503,
      json: { status: 'retry' },
      retryAfterSeconds,
      setCookies: expiryCookies,
    });
  // The account this action was rendered for is no longer the session's. Nothing may be ended or
  // retired, and no cookie is touched: the newer sign-in stays intact for its own action.
  const sessionChanged = () =>
    browserSessionResponse({ status: 409, json: { error: 'session_changed' } });
  const nothingPending = () =>
    browserSessionResponse({
      status: 409,
      json: { status: 'nothing_pending' } satisfies utsEndContract.UtsEndNothingPendingResponse,
      setCookies: expiryCookies,
    });
  const pendingEndOnly = body.data.action === 'prepare' && body.data.pendingEndOnly === true;

  const expired = body.data.action === 'commit' && !receiptIsLive(body.data.receipt);
  let operation: EndOperation = 'read_authority';
  let originalBinding: string | undefined;
  const settledAfterLoss = async (fallback: () => Response) => {
    if (originalBinding === undefined) return fallback();
    operation = 'read_authority';
    const current = await readBrowserAuthority(cookieHeader, secure);
    if (
      current.kind === 'unavailable' ||
      current.kind === 'stale' ||
      current.kind === 'unbound' ||
      current.kind === 'initial' ||
      current.authority.binding_hash !== originalBinding
    )
      return fallback();
    const setCookies = deletedBrowserCookies(current, cookieHeader, secure);
    if (setCookies !== null) return ended(setCookies);
    expiryCookies = staleBrowserAuthorityCookies(current, cookieHeader, secure);
    return fallback();
  };

  try {
    operation = 'read_authority';
    const selected = await readBrowserAuthority(cookieHeader, secure);
    expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    const deleted = deletedBrowserCookies(selected, cookieHeader, secure);
    if (deleted !== null) return ended(deleted);
    if (expired) return refused();
    if (selected.kind === 'unavailable') return retry();
    if (selected.kind === 'unbound' || selected.kind === 'initial' || selected.kind === 'stale') {
      if (pendingEndOnly) return nothingPending();
      if (body.data.action !== 'prepare' || tagged) return refused();
      if (cookieValues(cookieHeader, setup.cookies.session).length !== 0) {
        // A browser holding only the bare UTS session cookie predates scoped authority. It ends
        // through its own handle, as a scoped UTS browser does.
        operation = 'read_auth';
        const auth = await getUserFromAuth({
          adminOnly: false,
          allowRefusedAccountSelfCleanup: true,
          requestHeaders: request.headers,
        });
        if (auth.sessionCheckUnavailable)
          return retry(auth.sessionCheckUnavailable.retryAfterSeconds);
        const { revokeAllBrowsers } = body.data;
        const endThroughHandle = async (refuseOnUnconfirmed = false) => {
          operation = 'end_browser_session';
          const outcome = await endBrowserSession(
            setup,
            cookieHeader,
            true,
            revokeAllBrowsers ? 'all' : 'this'
          );
          if (outcome.kind === 'retry') return retry(outcome.retryAfterSeconds);
          if (!outcome.othersEnded) return refuseOnUnconfirmed ? refused() : retry();
          return outcome.setCookies;
        };
        if (!auth.user) {
          // A sign-out everywhere whose pepper rotation committed but whose UTS end or feed
          // publish did not: the rotation ended every Web session of the account, so Web refuses
          // this cookie as stale. For a live handle enforce expectedUserId before ending; for an
          // already-ended handle still allow UTS's historical end-all replay (which cannot start a
          // new revocation and only republishes that handle's committed batch), refusing cleanly
          // if UTS does not confirm a replay so a dead handle never loops 503.
          if (!revokeAllBrowsers || auth.credentialsRejected !== true) return refused();
          if (cookieValues(cookieHeader, setup.cookies.session).length !== 1) return refused();
          operation = 'read_browser_session';
          const handleSession = await readBrowserSession(setup, cookieHeader);
          if (handleSession.status === 'unavailable') return retry(handleSession.retryAfterSeconds);
          if (
            handleSession.status === 'absent' ||
            (handleSession.status === 'ended' && !handleSession.wellFormedHandle)
          )
            return refused();
          // handle could also be concurrently renewed before end-all locks it), so refuse when the
          // caller bound the request to expectedUserId; unbound retries still replay confirmation.
          if (handleSession.status === 'ended' && body.data.expectedUserId !== undefined)
            return refused();
          if (
            handleSession.status === 'active' &&
            body.data.expectedUserId !== undefined &&
            handleSession.session.subject !== body.data.expectedUserId
          )
            return sessionChanged();
          const finished = await endThroughHandle(handleSession.status === 'ended');
          if (finished instanceof Response) return finished;
          if (handleSession.status === 'active') {
            operation = 'record_sign_out';
            await recordSignOut(authAuditRequestFromHeaders(request.headers, '/api/auth/uts/end'), {
              outcome: 'success',
              method: 'uts',
              userId: handleSession.session.subject,
            });
          }
          return ended([...finished, ...expiryCookies]);
        }
        if (auth.browserSessionFamily !== 'uts') return refused();
        if (body.data.expectedUserId !== undefined && auth.user.id !== body.data.expectedUserId)
          return sessionChanged();
        if (revokeAllBrowsers) {
          if (auth.webSessionPepper === undefined) return refused();
          // The pepper rotates first, as on the scoped path: it ends every bridge session and
          // revokes every step-up proof before UTS is asked, and a failure here leaves the UTS
          // handle untouched for a retry.
          const pepper = auth.webSessionPepper;
          operation = 'revoke_web_sessions';
          const rotated = await revokeCurrentWebSessions(auth.user.id, pepper);
          if (!rotated) return retry();
        }
        const finished = await endThroughHandle();
        if (finished instanceof Response) return finished;
        operation = 'record_sign_out';
        await recordSignOut(authAuditRequestFromHeaders(request.headers, '/api/auth/uts/end'), {
          outcome: 'success',
          method: 'uts',
          userId: auth.user.id,
        });
        return ended([...finished, ...expiryCookies]);
      }
      const setCookies = retiredNextAuthSessionCookies(cookieHeader);
      if (setCookies.length === 0) return refused();

      // No scoped generation to claim. Verify and retire the same legacy request in one step.
      operation = 'read_auth';
      const auth = await getUserFromAuth({
        adminOnly: false,
        allowRefusedAccountSelfCleanup: true,
        requestHeaders: request.headers,
      });
      if (auth.sessionCheckUnavailable)
        return retry(auth.sessionCheckUnavailable.retryAfterSeconds);
      if (!auth.user || auth.browserSessionFamily === 'uts' || auth.webSessionPepper === undefined)
        return refused();
      if (body.data.expectedUserId !== undefined && auth.user.id !== body.data.expectedUserId) {
        // Another tab signed in as someone else between rendering this control and pressing it.
        // Ending now would sign the newer account out, so answer before any cookie or pepper move.
        return sessionChanged();
      }
      if (body.data.revokeAllBrowsers) {
        // No UTS handle here: UTS ends the account's other browser sessions by subject, and
        // only its confirmation lets the sign-out succeed. It repeats safely, so it goes first.
        const endedSession = signOutEndedSession(auth);
        operation = 'end_uts_sessions';
        if (!(await endUtsBrowserSessionsOf(setup.environment, auth.user.id, endedSession)))
          return retry();
        operation = 'revoke_web_sessions';
        if (!(await revokeCurrentWebSessions(auth.user.id, auth.webSessionPepper))) return retry();
      }
      if (!body.data.revokeAllBrowsers && auth.webSessionId) {
        operation = 'revoke_local_session';
        if (!(await revokeLocalWebSession(auth.user.id, auth.webSessionId))) {
          expiryCookies = [];
          return retry();
        }
      }
      operation = 'record_sign_out';
      await recordSignOut(authAuditRequestFromHeaders(request.headers, '/api/auth/uts/end'), {
        outcome: 'success',
        method: 'web',
        userId: auth.user.id,
      });
      return ended([...setCookies, ...expiryCookies]);
    }
    const { authority } = selected;
    originalBinding = authority.binding_hash;
    const reservation = browserReservation(authority);
    // A sign-out everywhere is never narrowed to this browser. In production one that already
    // rotated the account pepper has not been confirmed by UTS until it retires the browser, so any
    // new sign-out here continues it as one.
    const production = setup.environment === 'production';
    const rotatedAll = reservation.kind === 'end_all' && reservation.phase === 'retire';
    const pendingAll = production && rotatedAll;
    // Production ends a rotated sign-out everywhere by subject, never through this browser's
    // handle, so a browser that lost its credential cookie can still finish one. Every other end
    // of a live UTS session needs that handle.
    const endsWithoutCredential =
      selected.kind === 'recoverable' || (selected.kind === 'missing_credential' && pendingAll);
    if (body.data.action === 'prepare') {
      // Checked on the same read the receipt is bound to: a newer generation never inherits it.
      if (pendingEndOnly && pendingBrowserEnd(authority) === null) {
        // A sign-out still in flight (another tab's, or this page's before a reload) is not
        // finished yet: the page waits for it instead of leaving for a sign-in it would block.
        if (
          (reservation.kind === 'end' || reservation.kind === 'end_all') &&
          reservation.expiresAt > Date.now()
        )
          return retry(Math.max(1, Math.ceil((reservation.expiresAt - Date.now()) / 1000)));
        return nothingPending();
      }
      const revokeAll = pendingAll || body.data.revokeAllBrowsers;
      if (
        (selected.kind !== 'current' && (!endsWithoutCredential || (revokeAll && !pendingAll))) ||
        authority.user_id === null ||
        browserReservationIsLive(authority) ||
        (revokeAll && reservation.kind === 'end')
      ) {
        return refused();
      }
      if (
        body.data.expectedUserId !== undefined &&
        authority.user_id !== body.data.expectedUserId
      ) {
        // The authority now names another account than the page rendered. A receipt would outlive
        // the check and end that newer account, so refuse before issuing or storing one.
        return sessionChanged();
      }
      const receipt = newEndReceipt();
      operation = 'store_continuation';
      const stored = await storeBrowserContinuation(receipt, authority, {
        kind: 'sign_out',
        user_id: authority.user_id,
        facts: revokeAll ? 'end_all' : 'end',
      });
      // A generation holds a few live sign-out receipts at most; a flood of prepares is refused.
      if (!stored) return refused();
      return browserSessionResponse({
        status: 200,
        json: { status: 'prepared', receipt } satisfies utsEndContract.UtsEndPreparedResponse,
        setCookies: expiryCookies,
      });
    }

    const { receipt } = body.data;
    if (completedBrowserEnd(authority, receipt)) return ended();
    if ((selected.kind !== 'current' && !endsWithoutCredential) || authority.user_id === null)
      return refused();
    const resumed = scopeSchema.safeParse(reservation.kind);
    let action: z.infer<typeof scopeSchema>;
    if (resumed.success && ownsBrowserReservation(authority, receipt, resumed.data)) {
      action = resumed.data;
    } else {
      // The consume derives the reservation action from the claimed row's own facts and
      // claims nothing when they name neither scope, so no proof read precedes it on the
      // success path (the plain `end` under an abandoned rotated `end_all` likewise cannot
      // claim its reservation, exactly as the pre-check refused it).
      operation = 'consume_continuation';
      const consumed = await consumeBrowserContinuation(
        receipt,
        authority,
        'sign_out',
        'sign_out_facts',
        receipt,
        undefined,
        production
      );
      if (consumed === undefined) {
        // Only a matched row whose facts name no scope keeps the plain refusal the
        // read-first sequence gave it; every other lost claim settles as before. The
        // failed claim consumed nothing, so that row is still there to classify.
        operation = 'read_continuation';
        const proof = await readBrowserContinuation(receipt, 'sign_out');
        if (
          proof?.binding_hash === authority.binding_hash &&
          proof.generation === authority.generation &&
          proof.user_id === authority.user_id &&
          !scopeSchema.safeParse(proof.facts).success
        )
          return refused();
        return settledAfterLoss(refused);
      }
      const scope = scopeSchema.safeParse(consumed.facts);
      if (!scope.success) return refused();
      action = scope.data;
    }

    // A refused end-all that has not rotated the pepper changed nothing and its receipt is spent,
    // so it gives its reservation back: holding it would block every sign-in on this browser.
    // The release never clears a rotated reservation, which still awaits UTS confirmation.
    const refusedEndAll = async () => {
      operation = 'release_authority';
      await releaseBrowserAuthority(authority, receipt);
      return settledAfterLoss(refused);
    };
    if (action === 'end_all' && selected.kind !== 'current' && !rotatedAll)
      return await refusedEndAll();
    if (action === 'end_all' && !rotatedAll) {
      operation = 'read_auth';
      const auth = await getUserFromAuth({
        adminOnly: false,
        allowRefusedAccountSelfCleanup: true,
      });
      if (auth.sessionCheckUnavailable) {
        const { retryAfterSeconds } = auth.sessionCheckUnavailable;
        return settledAfterLoss(() => retry(retryAfterSeconds));
      }
      if (!auth.user || auth.user.id !== authority.user_id || auth.webSessionPepper === undefined)
        return await refusedEndAll();
      operation = 'revoke_web_sessions';
      if (
        !(await revokeCurrentWebSessions(authority.user_id, auth.webSessionPepper, {
          authority,
          receipt,
        }))
      ) {
        return settledAfterLoss(retry);
      }
    }

    const audit = authAuditRequestFromHeaders(request.headers, '/api/auth/uts/end');
    // In production every sign-out everywhere ends the account's UTS browser sessions by subject,
    // under one operation id for this authority generation, so a retry or a fresh sign-out
    // everywhere replays the same UTS batch until UTS confirms it (a subject UTS does not hold, or
    // one without browser sessions, confirms as a no-op). Outside production the Web workload has
    // no grant for that call: a UTS browser ends the others only through its own handle, and
    // succeeds only once that end-all ends them, while a bridge browser asks UTS by subject.
    const bySubject = action === 'end_all' && (production || authority.family !== 'uts');
    if (authority.family === 'uts' && !bySubject) {
      if (selected.kind !== 'current') {
        if (action === 'end_all') return settledAfterLoss(retry);
      } else {
        operation = 'end_browser_session';
        const outcome = await endBrowserSession(
          setup,
          `${setup.cookies.session}=${selected.credential}`,
          true,
          action === 'end_all' ? 'all' : 'this'
        );
        if (outcome.kind === 'retry') {
          const settled = await settledAfterLoss(() => retry(outcome.retryAfterSeconds));
          if (settled.status === 200) return settled;
          operation = 'record_sign_out';
          await recordSignOut(audit, {
            outcome: 'failure',
            method: authority.family === 'uts' ? 'uts' : 'web',
            failureReason: outcome.reason,
            userId: authority.user_id,
          });
          return settled;
        }
        if (!outcome.othersEnded) return settledAfterLoss(retry);
      }
    }
    if (bySubject) operation = 'end_uts_sessions';
    if (
      bySubject &&
      !(await endUtsBrowserSessionsOf(setup.environment, authority.user_id, authority.generation))
    ) {
      // Deletion can retire this binding while the UTS call is in flight; the
      // reread settles that as a successful end, so no failure is recorded
      // before it decides. Only a still-unsettled attempt is the failure.
      const settled = await settledAfterLoss(retry);
      if (settled.status === 200) return settled;
      operation = 'record_sign_out';
      await recordSignOut(audit, {
        outcome: 'failure',
        method: authority.family === 'uts' ? 'uts' : 'web',
        failureReason: 'uts_sign_out_unavailable',
        userId: authority.user_id,
      });
      return settled;
    }
    operation = 'retire_authority';
    const setCookies = await retireBrowserAuthority(
      authority,
      receipt,
      secure,
      cookieHeader,
      authority.family === 'uts' && selected.kind === 'recoverable' ? 'issuer_expiry' : 'confirmed'
    );
    if (setCookies === null) return settledAfterLoss(retry);
    operation = 'record_sign_out';
    await recordSignOut(audit, {
      outcome: 'success',
      method: authority.family === 'uts' ? 'uts' : 'web',
      userId: authority.user_id,
    });
    return ended(setCookies);
  } catch (error) {
    reportEndError(operation, error);
    return settledAfterLoss(expired ? refused : retry);
  }
}
