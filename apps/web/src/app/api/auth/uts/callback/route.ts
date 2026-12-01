import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  completeBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  consumeBrowserContinuation,
  ownsBrowserReservation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const ROUTE = '/api/auth/uts/callback';

function callbackOperation(
  continuation: BrowserContinuation,
  ordinary: string,
  bound: { subject: string; operation: string } | null
) {
  if (continuation.user_id != null) return null;
  const facts = continuation.facts;
  if (typeof facts !== 'object' || facts === null || !('expected_subject' in facts)) {
    return ordinary;
  }
  return bound !== null && facts.expected_subject === bound.subject ? bound.operation : null;
}

/**
 * The `kilo-web` redirect URI (`KILO_WEB_CALLBACK_PATH`): checks the transaction's `state` and
 * the issuer (RFC 9207), reserves the original Web generation, exchanges the code, and publishes
 * the admitted browser session under the reserved generation's successor cookie name.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  const attempt: { reservation?: { operation: string; authority: BrowserAuthority } } = {};
  const reserve = async (state: string, code: string, reauth?: true) => {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return { kind: 'retry' as const };
    if (
      selected.kind === 'unbound' ||
      selected.kind === 'recoverable' ||
      selected.kind === 'missing_credential'
    )
      return { kind: 'stale' as const };
    const { authority } = selected;
    const reauthSubject =
      reauth && selected.kind === 'current' && authority.family === 'uts'
        ? authority.user_id
        : null;
    if (reauth && reauthSubject === null) return { kind: 'stale' as const };
    const ordinaryOperation = createHash('sha256')
      .update(state)
      .update('\0')
      .update(code)
      .update(reauth ? '\0reauth' : '')
      .digest('hex');
    // A bound issue claim can be resumed only for the same subject on the original generation.
    // The authority transaction commits that claim together with consumption of the continuation.
    const boundSubject = !reauth && selected.kind === 'current' ? authority.user_id : null;
    const bound =
      boundSubject === null
        ? null
        : { subject: boundSubject, operation: `${ordinaryOperation}\0cohort\0${boundSubject}` };
    let operation = ordinaryOperation;
    if (bound !== null && ownsBrowserReservation(authority, bound.operation, 'issue')) {
      operation = bound.operation;
    } else if (!ownsBrowserReservation(authority, ordinaryOperation, 'issue')) {
      const onClaim = (row: BrowserContinuation) =>
        callbackOperation(row, ordinaryOperation, bound);
      const consumed = await consumeBrowserContinuation(
        state,
        authority,
        'uts_start',
        'issue',
        reauth ? ordinaryOperation : { pending: ordinaryOperation, onClaim }
      );
      if (!consumed) {
        const pending = await readBrowserContinuation(state, 'uts_start');
        return pending?.generation === authority.generation &&
          (reauth || (pending.binding_hash === authority.binding_hash && onClaim(pending) !== null))
          ? { kind: 'retry' as const }
          : { kind: 'stale' as const };
      }
      if (reauth) {
        if ((consumed.user_id ?? null) !== reauthSubject) {
          await releaseBrowserAuthority(authority, ordinaryOperation);
          return { kind: 'stale' as const };
        }
      } else {
        const claimedOperation = onClaim(consumed);
        if (claimedOperation === null) return { kind: 'stale' as const };
        operation = claimedOperation;
      }
    }
    attempt.reservation = { operation, authority };
    const expectedSubject = bound !== null && operation === bound.operation ? bound.subject : null;
    return {
      kind: 'ready' as const,
      ...(reauthSubject === null ? {} : { reauthSubject }),
      ...(expectedSubject === null ? {} : { expectedSubject }),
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
  const outcome = await completeBrowserSignIn(setup, request, undefined, reserve).catch(() => ({
    kind: 'retry' as const,
    retryAfterSeconds: null,
    setCookies: [],
    reason: 'browser_authority_unavailable',
  }));
  const claim = attempt.reservation;
  const audit = { route: ROUTE, ip: null };

  switch (outcome.kind) {
    case 'signed_in': {
      const [credential] = cookieValues(outcome.setCookies[0] ?? null, setup.cookies.session);
      const setCookies =
        claim && credential
          ? await publishBrowserAuthority(
              claim.authority,
              claim.operation,
              {
                generation: crypto.randomUUID(),
                family: 'uts',
                userId: outcome.userId,
                credential,
                expiresAt: outcome.expiresAt,
              },
              secure,
              cookieHeader
            ).catch(() => null)
          : null;
      if (setCookies === null)
        return browserSessionResponse({
          status: 503,
          text: 'This browser could not confirm its sign-in.',
        });
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'success',
        method: 'uts',
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: 303,
        location: outcome.location,
        setCookies: [...setCookies, ...outcome.setCookies.slice(1, 2)],
      });
    }
    case 'retry':
      return browserSessionResponse({
        status: 503,
        text: 'The sign-in could not finish yet. Reload this page to try again.',
        retryAfterSeconds: outcome.retryAfterSeconds,
        setCookies: [...outcome.setCookies],
      });
    case 'restart':
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: outcome.reason,
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: 400,
        text: 'This sign-in can no longer finish. Start the sign-in again.',
        setCookies: [...outcome.setCookies],
      });
    case 'failed':
      if (claim !== undefined) {
        try {
          await releaseBrowserAuthority(claim.authority, claim.operation);
        } catch {
          return browserSessionResponse({
            status: 503,
            text: 'This browser could not confirm its sign-in.',
          });
        }
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: outcome.code ?? outcome.reason,
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: outcome.reason === 'account_refused' ? 403 : 400,
        setCookies: [...outcome.setCookies],
        text:
          outcome.reason === 'account_refused'
            ? 'This account cannot sign in here.'
            : 'The sign-in did not complete. Start the sign-in again.',
      });
  }
}
