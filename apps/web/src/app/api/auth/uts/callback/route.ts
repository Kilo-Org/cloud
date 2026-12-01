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
  browserCohortSubjectCookieName,
  browserSessionCohortSecret,
  browserSessionCohortStage,
  browserSessionStaffSubject,
  clearBrowserCohortSubjectBinding,
  clearedBrowserCohortSubject,
  readBrowserCohortSubject,
  readBrowserCohortSubjectBinding,
} from '@/lib/auth/browser-session-cohort';
import {
  consumeBrowserContinuation,
  ownsBrowserReservation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const ROUTE = '/api/auth/uts/callback';

/**
 * The subject a D136 cohort launch was issued for, recorded by `/api/auth/uts/start` in the
 * continued attempt. Only a fresh launch carries one; reauth and recovery never do.
 */
function launchedSubject(facts: unknown): string | undefined {
  if (typeof facts !== 'object' || facts === null || !('expected_subject' in facts)) {
    return undefined;
  }
  const value = facts.expected_subject;
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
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
  const callbackState = request.nextUrl.searchParams.get('state');
  const subjectClear =
    callbackState !== null &&
    /^[A-Za-z0-9_-]{43}$/.test(callbackState) &&
    cookieValues(cookieHeader, browserCohortSubjectCookieName(secure, callbackState)).length > 0
      ? clearedBrowserCohortSubject(secure, callbackState)
      : undefined;
  // A nonterminal retry keeps the binding; a finished attempt clears it.
  const terminal = async (cookies: readonly string[]): Promise<string[]> => {
    if (callbackState !== null) await clearBrowserCohortSubjectBinding(callbackState);
    return subjectClear === undefined ? [...cookies] : [...cookies, subjectClear];
  };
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
    const cohortSecret = await browserSessionCohortSecret();
    const stateSubject =
      cohortSecret === null
        ? null
        : readBrowserCohortSubject({ secure, secret: cohortSecret, cookieHeader, state });
    const operation = createHash('sha256')
      .update(state)
      .update('\0')
      .update(code)
      .update(reauth ? '\0reauth' : '')
      .digest('hex');
    let expectedSubject: string | undefined;
    if (!ownsBrowserReservation(authority, operation, 'issue')) {
      const consumed = await consumeBrowserContinuation(
        state,
        authority,
        'uts_start',
        'issue',
        operation
      );
      if (!consumed) {
        return (await readBrowserContinuation(state, 'uts_start'))?.generation ===
          authority.generation
          ? { kind: 'retry' as const }
          : { kind: 'stale' as const };
      }
      if ((consumed.user_id ?? null) !== reauthSubject) {
        await releaseBrowserAuthority(authority, operation);
        return { kind: 'stale' as const };
      }
      if (reauthSubject === null && consumed.generation === authority.generation) {
        expectedSubject = launchedSubject(consumed.facts);
      }
    } else if (reauthSubject === null) {
      // A retry or resume: the continued attempt was already consumed, and the signed per-state
      // cookie still names the subject the launch was issued for.
      const continued = await readBrowserContinuation(state, 'uts_start').catch(() => undefined);
      if (continued?.generation === authority.generation) {
        expectedSubject = launchedSubject(continued.facts);
      }
    }
    const storedSubject =
      reauthSubject === null ? await readBrowserCohortSubjectBinding(state) : null;
    if (
      reauthSubject === null &&
      ((expectedSubject !== undefined &&
        stateSubject !== null &&
        stateSubject !== expectedSubject) ||
        (expectedSubject !== undefined &&
          storedSubject !== null &&
          storedSubject !== expectedSubject) ||
        (stateSubject !== null && storedSubject !== null && stateSubject !== storedSubject))
    ) {
      return { kind: 'stale' as const };
    }
    expectedSubject ??= stateSubject ?? storedSubject ?? undefined;
    if (
      reauthSubject === null &&
      expectedSubject === undefined &&
      browserSessionCohortStage() !== 'off' &&
      (await browserSessionStaffSubject(selected.kind === 'current' ? authority.user_id : null)) !==
        null
    ) {
      // A staff browser must never complete a fresh launch without its subject binding.
      return { kind: 'stale' as const };
    }
    attempt.reservation = { operation, authority };
    return {
      kind: 'ready' as const,
      ...(reauthSubject === null ? {} : { reauthSubject }),
      ...(expectedSubject === undefined ? {} : { expectedSubject }),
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
        setCookies: await terminal([...setCookies, ...outcome.setCookies.slice(1, 2)]),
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
        setCookies: await terminal(outcome.setCookies),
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
        setCookies: await terminal(outcome.setCookies),
        text:
          outcome.reason === 'account_refused'
            ? 'This account cannot sign in here.'
            : 'The sign-in did not complete. Start the sign-in again.',
      });
  }
}
