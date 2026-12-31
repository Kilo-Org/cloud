import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { KILO_WEB_CALLBACK_PATH } from '@kilocode/uts-contracts';
import {
  browserProblemResponse,
  browserSessionResponse,
  browserSessionSetup,
  clearedCookie,
  completeBrowserSignIn,
  signInNotConfirmedResponse,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { runAfterResponse } from '@/lib/after-response';
import { createAfterSignInAttributionProofCookie } from '@/lib/auth/after-sign-in-attribution-proof';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  cookieValues,
  isSecureBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { dbscOriginSupported, dbscRegistrationCookie } from '@kilocode/web-shared/lib/uts-bff/dbsc';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  consumeBrowserContinuation,
  ownsBrowserReservation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  restoreBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  prepareBrowserSessionRetirement,
  reconcileBrowserSessionRetirements,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-retirement';
const ROUTE = KILO_WEB_CALLBACK_PATH;

type CallbackOperation =
  | 'complete_sign_in'
  | 'publish_authority'
  | 'restore_continuation'
  | 'release_authority'
  | 'reconcile_retirements'
  | 'record_auth_event'
  | 'attribution_proof'
  | 'dbsc_registration';

const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return typeof error.name === 'string' && ERROR_NAME_PATTERN.test(error.name)
    ? error.name
    : 'Error';
}

function extractStackFrames(error: Error): string[] {
  const originalStack = error.stack;
  if (typeof originalStack !== 'string') return [];
  if (typeof error.name !== 'string' || typeof error.message !== 'string') return [];

  // V8 stack strings start with `Name: message` (or just `Name` when the
  // message is empty). The message may contain newlines and even lines shaped
  // like stack frames, so strip the exact header verbatim before parsing
  // frames. Unrecognized headers fail closed to no frames.
  const headers: string[] = [];
  if (error.name) {
    if (!error.message) headers.push(`${error.name}: `);
    headers.push(error.message ? `${error.name}: ${error.message}` : error.name);
  }
  if (error.message) headers.push(error.message);

  const header = headers.find(candidate => originalStack.startsWith(candidate));
  if (!header) return [];

  const remainder = originalStack.slice(header.length);
  if (!remainder.startsWith('\n')) return [];

  return remainder
    .split('\n')
    .slice(1)
    .filter(line => /^\s+at\s/.test(line));
}

function buildSanitizedCallbackError(
  error: unknown,
  errorName: string,
  operation: CallbackOperation
): Error {
  const sanitizedError = new Error(`UTS callback failed during ${operation}`);
  sanitizedError.name = errorName;

  const frameLines = error instanceof Error ? extractStackFrames(error) : [];
  const header = `${errorName}: ${sanitizedError.message}`;
  sanitizedError.stack = frameLines.length > 0 ? `${header}\n${frameLines.join('\n')}` : header;

  return sanitizedError;
}

/** One structured line per unexpected callback exception: bounded operation and error name only. */
function reportCallbackError(operation: CallbackOperation, error: unknown): void {
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'uts.callback.error',
      route: ROUTE,
      operation,
      errorName,
    })
  );
  captureException(buildSanitizedCallbackError(error, errorName, operation), {
    tags: { route: ROUTE, operation },
  });
}

/** One structured line per retryable 503: a fixed reason code only, never request values. */
function warnCallbackRetry503(reason: string, retryAfterSeconds: number | null = null): void {
  console.warn(JSON.stringify({ event: 'uts.callback.retry_503', reason, retryAfterSeconds }));
}

/**
 * DBSC §8.8 copies the initiating request's origin and initiator into the POST. On this
 * cross-site redirect Chrome can omit Lax cookies. Defer the offer to the app's session read.
 */
async function dbscRegistration(appOrigin: string, generation: string): Promise<string | null> {
  if (!dbscOriginSupported(appOrigin)) return null;
  try {
    return dbscRegistrationCookie(await readNextAuthSecret(), appOrigin, generation);
  } catch (error) {
    reportCallbackError('dbsc_registration', error);
    return null;
  }
}

/**
 * The `kilo-web` redirect URI (`KILO_WEB_CALLBACK_PATH`): checks the transaction's `state` and
 * the issuer (RFC 9207), reserves the original Web generation, exchanges the code, and publishes
 * the admitted browser session under the reserved generation's successor cookie name.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null)
    return browserProblemResponse({
      status: 404,
      title: 'Sign-in is not available',
      message: 'Sign-in is not available on this deployment.',
      tone: 'error',
      primaryAction: { kind: 'link', label: 'Return to Kilo', href: '/' },
    });
  const secure = isSecureBrowserAuthority(setup);
  const retryHref = `${ROUTE}${request.nextUrl.search}`;
  const cookieHeader = request.headers.get('cookie');
  let reservation:
    | { operation: string; authority: BrowserAuthority; continuation?: BrowserContinuation }
    | undefined;
  const reserve = async (state: string, code: string, reauth?: true) => {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return { kind: 'retry' as const };
    // Stale cookies name no session and cannot change on a reload, so the retry page would loop.
    if (selected.kind === 'stale' || selected.kind === 'unbound' || selected.kind === 'recoverable')
      return { kind: 'stale' as const };
    const { authority } = selected;
    const reauthSubject =
      reauth && selected.kind === 'current' && authority.family === 'uts'
        ? authority.user_id
        : null;
    if (reauth && reauthSubject === null) return { kind: 'stale' as const };
    const operation = createHash('sha256')
      .update(state)
      .update('\0')
      .update(code)
      .update(reauth ? '\0reauth' : '')
      .digest('hex');
    let claimed: BrowserContinuation | undefined;
    if (!ownsBrowserReservation(authority, operation, 'issue')) {
      const scopeMatches = (row: BrowserContinuation) =>
        row.facts === null && row.user_id === reauthSubject;
      const consumed = await consumeBrowserContinuation(state, authority, 'uts_start', 'issue', {
        operation,
        facts: null,
        userId: reauthSubject,
      });
      if (consumed === undefined) {
        const pending = await readBrowserContinuation(state, 'uts_start');
        return pending?.generation === authority.generation &&
          pending.binding_hash === authority.binding_hash &&
          scopeMatches(pending)
          ? { kind: 'retry' as const }
          : { kind: 'stale' as const };
      }
      claimed = consumed;
    }
    reservation = {
      operation,
      authority,
      ...(claimed === undefined ? {} : { continuation: claimed }),
    };
    return {
      kind: 'ready' as const,
      ...(reauthSubject === null ? {} : { reauthSubject }),
      scoped: selected.kind === 'current' && authority.family === 'uts',
      priorCookieHeader:
        selected.kind === 'current'
          ? authority.family === 'uts'
            ? `${setup.cookies.session}=${selected.credential}`
            : null
          : selected.kind === 'initial'
            ? cookieHeader
            : null,
    };
  };
  const outcome = await completeBrowserSignIn(setup, request, undefined, reserve).catch(error => {
    reportCallbackError('complete_sign_in', error);
    return {
      kind: 'retry' as const,
      retryAfterSeconds: null,
      setCookies: [],
      reason: 'browser_authority_unavailable',
    };
  });
  const claim = reservation;
  const audit = authAuditRequestFromHeaders(request.headers, ROUTE);

  switch (outcome.kind) {
    case 'signed_in': {
      const credential = outcome.credential;
      const generation = crypto.randomUUID();
      const priorHandles = outcome.priorHandlesToEnd ?? [];
      let setCookies: readonly string[] | null = null;
      try {
        if (claim && credential) {
          const retirement =
            priorHandles.length === 0
              ? undefined
              : await prepareBrowserSessionRetirement(setup.environment, generation, priorHandles);
          setCookies = await publishBrowserAuthority(
            claim.authority,
            claim.operation,
            {
              generation,
              family: 'uts',
              userId: outcome.userId,
              credential,
              expiresAt: outcome.expiresAt,
              ...(retirement === undefined ? {} : { retirement }),
            },
            secure,
            cookieHeader
          );
        }
      } catch (error) {
        // The retirement receipt and the new authority either both commit or neither does.
        reportCallbackError('publish_authority', error);
      }
      if (setCookies === null) {
        // Publication failed after the exchange consumed the continuation: put the claim back, so
        // reloading this callback finishes the sign-in the exchange already secured instead of
        // reporting a stale callback. The reservation is released only once its proof is back:
        // releasing it after a failed restore would destroy both the proof and the reservation.
        // A reload that already owns the reservation has no separate continuation to restore, so
        // it keeps that reservation instead; releasing it would leave the next reload nothing to
        // claim. The row's own deadline bounds a reservation that stays behind.
        if (claim !== undefined && claim.continuation !== undefined) {
          let restored = false;
          try {
            await restoreBrowserContinuation(claim.continuation);
            restored = true;
          } catch (error) {
            // The proof never came back; the reservation is the only remaining record.
            reportCallbackError('restore_continuation', error);
          }
          if (restored) {
            await releaseBrowserAuthority(claim.authority, claim.operation).catch(error =>
              reportCallbackError('release_authority', error)
            );
          }
        }
        warnCallbackRetry503('publish_failed');
        return signInNotConfirmedResponse({
          appOrigin: setup.appOrigin,
          href: retryHref,
          message: 'This browser could not confirm its sign-in.',
          secondaryAction: { label: 'Start sign-in again', href: '/users/sign_in' },
        });
      }
      if (priorHandles.length > 0) {
        await runAfterResponse(
          () => reconcileBrowserSessionRetirements(setup, generation),
          error => reportCallbackError('reconcile_retirements', error)
        );
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'success',
        method: 'uts',
        userId: outcome.userId,
      }).catch(error => reportCallbackError('record_auth_event', error));
      const [attributionProofCookie, registration] = await Promise.all([
        createAfterSignInAttributionProofCookie({
          userId: outcome.userId,
          destination: outcome.location,
          secure,
        }).catch(error => {
          reportCallbackError('attribution_proof', error);
          return null;
        }),
        dbscRegistration(setup.appOrigin, generation),
      ]);
      return browserSessionResponse({
        status: 303,
        location: outcome.location,
        setCookies: [
          ...setCookies,
          ...outcome.setCookies,
          ...(attributionProofCookie === null ? [] : [attributionProofCookie]),
          ...(registration === null ? [] : [registration]),
          ...(priorHandles.length > 0 &&
          cookieValues(cookieHeader, setup.cookies.session).length > 0
            ? [clearedCookie(setup, setup.cookies.session)]
            : []),
        ],
      });
    }
    case 'retry':
      // The retry page tells the browser to reload, so the claim must be claimable again once the
      // reservation's own lease ends. Restoring it changes no session state and the row's deadline
      // bounds the retry; the reservation still pins this operation while it is live.
      if (claim !== undefined && claim.continuation !== undefined) {
        await restoreBrowserContinuation(claim.continuation).catch(error =>
          reportCallbackError('restore_continuation', error)
        );
      }
      warnCallbackRetry503(outcome.reason, outcome.retryAfterSeconds);
      return browserProblemResponse({
        status: 503,
        retryAfterSeconds: outcome.retryAfterSeconds,
        setCookies: [...outcome.setCookies],
        title: 'Sign-in could not finish yet',
        message: 'The sign-in could not finish yet. Reload this page to try again.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
        secondaryAction: { label: 'Start sign-in again', href: '/users/sign_in' },
        appOrigin: setup.appOrigin,
      });
    case 'restart':
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: outcome.reason,
      }).catch(error => reportCallbackError('record_auth_event', error));
      return browserProblemResponse({
        status: 400,
        setCookies: [...outcome.setCookies],
        title: 'This sign-in can no longer finish',
        message: 'This sign-in can no longer finish. Start the sign-in again.',
        tone: 'error',
        primaryAction: { kind: 'link', label: 'Start sign-in again', href: '/users/sign_in' },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
        appOrigin: setup.appOrigin,
      });
    case 'failed':
      if (claim !== undefined) {
        try {
          await releaseBrowserAuthority(claim.authority, claim.operation);
        } catch (error) {
          reportCallbackError('release_authority', error);
          warnCallbackRetry503('release_failed');
          return signInNotConfirmedResponse({
            appOrigin: setup.appOrigin,
            href: retryHref,
            message: 'This browser could not confirm its sign-in.',
            secondaryAction: { label: 'Start sign-in again', href: '/users/sign_in' },
          });
        }
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: outcome.code ?? outcome.reason,
        ...(outcome.userId === undefined ? {} : { userId: outcome.userId }),
      }).catch(error => reportCallbackError('record_auth_event', error));
      return browserProblemResponse({
        status: outcome.reason === 'account_refused' ? 403 : 400,
        setCookies: [...outcome.setCookies],
        title:
          outcome.reason === 'account_refused'
            ? outcome.code === 'reauth_not_confirmed'
              ? 'Verify your current account'
              : 'Account cannot sign in here'
            : 'The sign-in did not complete',
        message:
          outcome.reason === 'account_refused'
            ? outcome.code === 'reauth_not_confirmed'
              ? 'You must verify the currently signed-in account. This sign-in did not confirm that account: sign in again with the account already signed in on this browser, from the page that started the reauthentication.'
              : 'This account cannot sign in here.'
            : 'The sign-in did not complete. Start the sign-in again.',
        tone: 'error',
        primaryAction:
          outcome.reason === 'account_refused' && outcome.code === 'reauth_not_confirmed'
            ? {
                kind: 'link' as const,
                label: 'Return to account page',
                href: outcome.returnPath ?? '/profile',
              }
            : outcome.reason === 'account_refused'
              ? { kind: 'link' as const, label: 'Use another account', href: '/users/sign_in' }
              : { kind: 'link' as const, label: 'Start sign-in again', href: '/users/sign_in' },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
        appOrigin: setup.appOrigin,
      });
  }
}
