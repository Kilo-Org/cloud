import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  clearedCookie,
  completeBrowserSignIn,
  nextAuthSessionCookieWrite,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readBrowserSignInStage,
  utsCallbackMayPublish,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { runAfterResponse } from '@/lib/after-response';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  consumeBrowserContinuation,
  deleteBrowserContinuation,
  ownsBrowserReservation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  prepareBrowserSessionRetirement,
  reconcileBrowserSessionRetirements,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-retirement';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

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

function expectedSubjectOf(continuation: BrowserContinuation): string | null {
  const facts = continuation.facts;
  return typeof facts === 'object' &&
    facts !== null &&
    'expected_subject' in facts &&
    typeof facts.expected_subject === 'string'
    ? facts.expected_subject
    : null;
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
  let conversionProof: string | null = null;
  const attempt: {
    reservation?: { operation: string; authority: BrowserAuthority };
    /** Only the consumed start named the account: a reload cannot claim this sign-in again. */
    boundByStart?: true;
  } = {};
  const reserve = async (state: string, code: string, reauth?: true) => {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return { kind: 'retry' as const };
    if (selected.kind === 'unbound' || selected.kind === 'recoverable')
      return { kind: 'stale' as const };
    const { authority } = selected;
    const ordinaryOperation = createHash('sha256')
      .update(state)
      .update('\0')
      .update(code)
      .update(reauth ? '\0reauth' : '')
      .digest('hex');
    // The issue claim keeps the verified subject after the continuation.
    const forSubject = (subject: string | null) =>
      subject === null ? null : { subject, operation: `${ordinaryOperation}\0cohort\0${subject}` };
    // A conversion was started for a signed-in NextAuth account with a concrete session id. Every
    // attempt, including a retry of a bound reservation, must still resolve that same cookie
    // session server-side; a signed-out or revoked session refuses before any exchange.
    const conversion = reauth ? undefined : await readBrowserContinuation(state, 'conversion');
    let conversionSubject: string | null = null;
    if (conversion !== undefined) {
      const facts = conversion.facts;
      const fact = (name: string): string | null => {
        if (typeof facts !== 'object' || facts === null || !(name in facts)) return null;
        const value = (facts as Record<string, unknown>)[name];
        return typeof value === 'string' ? value : null;
      };
      const expected = expectedSubjectOf(conversion);
      const webSessionId = fact('nextauth_web_session_id');
      const refuse = async () => {
        // A definitive refusal frees the reservation this flow claimed, so the browser can start
        // over immediately. A backend that could not answer is retried instead, unreserved.
        if (expected !== null) {
          const owned = forSubject(expected);
          if (owned !== null) {
            await releaseBrowserAuthority(authority, owned.operation).catch(() => undefined);
          }
        }
        return { kind: 'stale' as const };
      };
      if (expected === null || webSessionId === null) return refuse();
      const auth = await getUserFromSessionForCredentialIssuance();
      if (auth.authFailedResponse?.status === 503) return { kind: 'retry' as const };
      if (
        auth.user === null ||
        auth.user.id !== expected ||
        auth.webSessionId !== webSessionId
      ) {
        return refuse();
      }
      conversionSubject = expected;
      conversionProof = state;
    }
    const continuationKind = conversion === undefined ? 'uts_start' : 'conversion';
    const reauthSubject =
      reauth && selected.kind === 'current' && authority.family === 'uts'
        ? authority.user_id
        : null;
    if (reauth && reauthSubject === null) return { kind: 'stale' as const };
    let bound = !reauth && selected.kind === 'current' ? forSubject(authority.user_id) : null;
    // A conversion's subject is the continuation's, so an initial (null-family) binding claims
    // and retries it exactly like a current authority's ordinary flow.
    if (conversionSubject !== null) bound = forSubject(conversionSubject);
    const ordinaryOwned = ownsBrowserReservation(authority, ordinaryOperation, 'issue');
    const initial = !reauth && selected.kind === 'initial';
    const mayBeBoundRetry =
      initial &&
      !ordinaryOwned &&
      browserReservationIsLive(authority) &&
      (cookieValues(cookieHeader, setup.cookies.session).length > 0 ||
        cookieHeader?.split(';').some(pair => nextAuthSessionCookieWrite(pair) === 'issue'));
    const readInitialSubject = async () => {
      const auth = await getUserFromSessionForCredentialIssuance();
      if (auth.authFailedResponse?.status === 503) throw new Error('Cannot verify prior session');
      return forSubject(auth.user?.id ?? null);
    };
    if (mayBeBoundRetry) bound = await readInitialSubject();

    let operation = ordinaryOperation;
    if (bound !== null && ownsBrowserReservation(authority, bound.operation, 'issue')) {
      operation = bound.operation;
    } else if (!ordinaryOwned) {
      const onClaim = (row: BrowserContinuation) =>
        callbackOperation(row, ordinaryOperation, bound);
      const consume = () =>
        consumeBrowserContinuation(
          state,
          authority,
          continuationKind,
          'issue',
          reauth ? ordinaryOperation : { pending: ordinaryOperation, onClaim },
          undefined,
          conversion !== undefined
        );
      let consumed = await consume();
      if (!consumed) {
        const pending = await readBrowserContinuation(state, continuationKind);
        if (
          pending?.generation !== authority.generation ||
          (!reauth && pending.binding_hash !== authority.binding_hash)
        ) {
          return { kind: 'stale' as const };
        }
        // A signed-out binding, never used (initial) or signed out normally (ended), holds no
        // session: a guided start on either resolves its subject the same way. A pre-authority
        // session can authenticate beside an initial binding. Verify that credential only for a
        // bound claim, then use the same atomic claim and scope checks. With no such session, a
        // guided move's verified passkey proof bound this start to the proved account; the
        // exchanged session must then be that account.
        const signedOut = initial || selected.kind === 'ended';
        if (signedOut && !mayBeBoundRetry && pending.user_id == null && onClaim(pending) === null) {
          const prior = await readInitialSubject();
          bound = prior ?? forSubject(expectedSubjectOf(pending));
          if (onClaim(pending) !== null) {
            consumed = await consume();
            if (consumed && prior === null) attempt.boundByStart = true;
          }
        }
        if (!consumed) {
          return reauth || onClaim(pending) !== null
            ? { kind: 'retry' as const }
            : { kind: 'stale' as const };
        }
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
  const stage = await readBrowserSignInStage();
  const outcome = await completeBrowserSignIn(
    setup,
    request,
    undefined,
    reserve,
    async context => {
      // Every flow that reaches here was started for a UTS-bound browser or the ramp, so a
      // rollback never discards a valid flow. An internal reauth still needs the internal tester,
      // decided before the exchange (which would rotate the existing handle).
      if (stage.kind === 'internal' && context.kind === 'reauth') {
        const account = (await findUserById(context.subject)) ?? null;
        return utsCallbackMayPublish(stage, account);
      }
      return true;
    },
    async session => {
      const account =
        stage.kind === 'internal' ? ((await findUserById(session.subject)) ?? null) : null;
      return utsCallbackMayPublish(stage, account);
    }
  ).catch(() => ({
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
      } catch {
        // The publication and its retirement receipt commit together, or the original claim can retry.
      }
      if (setCookies === null) {
        // Publication failed after the exchange consumed the reservation: release it before
        // answering, so the user's next start can claim the browser immediately.
        if (claim !== undefined) {
          await releaseBrowserAuthority(claim.authority, claim.operation).catch(() => undefined);
        }
        return browserSessionResponse({
          status: 503,
          text: 'This browser could not confirm its sign-in.',
        });
      }
      if (conversionProof !== null) {
        await deleteBrowserContinuation(conversionProof, 'conversion').catch(() => undefined);
      }
      if (priorHandles.length > 0) {
        await runAfterResponse(() =>
          reconcileBrowserSessionRetirements(setup, generation).catch(() =>
            warnExceptInTest('Could not reconcile a replaced UTS browser session')
          )
        );
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'success',
        method: 'uts',
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: 303,
        location: outcome.location,
        setCookies: [
          ...setCookies,
          ...outcome.setCookies.slice(1),
          ...(priorHandles.length > 0 &&
          cookieValues(cookieHeader, setup.cookies.session).length > 0
            ? [clearedCookie(setup, setup.cookies.session)]
            : []),
        ],
      });
    }
    case 'stage_refused': {
      if (claim !== undefined) {
        await releaseBrowserAuthority(claim.authority, claim.operation).catch(() => undefined);
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: stage.kind === 'internal' ? 'not_internal' : 'stage_off',
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: 303,
        location: `${setup.appOrigin}/users/sign_in`,
        setCookies: [...outcome.setCookies],
      });
    }
    case 'retry':
      if (claim !== undefined && attempt.boundByStart) {
        // The claim consumed the only record of the account this start was bound to, so a reload
        // would find nothing to claim. Free the browser for a new sign-in and say so.
        try {
          await releaseBrowserAuthority(claim.authority, claim.operation);
        } catch {
          return browserSessionResponse({
            status: 503,
            text: 'This browser could not confirm its sign-in.',
          });
        }
        return browserSessionResponse({
          status: 503,
          text: 'The sign-in could not finish. Start the sign-in again.',
          setCookies: [...outcome.setCookies],
        });
      }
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
