import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  clearedCookie,
  completeBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readBrowserSignInStage,
  utsBrowserSessionServesAccount,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { runAfterResponse } from '@/lib/after-response';
import { recordAuthEvent } from '@/lib/auth/auth-audit';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  consumeBrowserContinuation,
  deleteBrowserContinuation,
  isBrowserStartRecovery,
  ownsBrowserReservation,
  publishBrowserAuthority,
  readBrowserAuthority,
  readBrowserContinuation,
  releaseBrowserAuthority,
  retireBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  prepareBrowserSessionRetirement,
  reconcileBrowserSessionRetirements,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-retirement';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

const ROUTE = '/api/auth/uts/callback';
const conversionFacts = z.object({
  nextauth_web_session_id: z.string(),
});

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
  let reservation: { operation: string; authority: BrowserAuthority } | undefined;
  const reserve = async (state: string, code: string, reauth?: true) => {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return { kind: 'retry' as const };
    if (selected.kind === 'unbound' || selected.kind === 'recoverable')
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
    // A kept conversion proof also fences retries: the same NextAuth session must still be live.
    const conversion = reauth ? undefined : await readBrowserContinuation(state, 'conversion');
    let expectedSubject: string | undefined;
    let expectedSessionId: string | undefined;
    let operation = ordinaryOperation;
    if (conversion !== undefined) {
      const proof = conversionFacts.safeParse(conversion.facts);
      if (
        conversion.user_id === null ||
        !proof.success ||
        conversion.generation !== authority.generation ||
        conversion.binding_hash !== authority.binding_hash
      ) {
        return { kind: 'stale' as const };
      }
      expectedSubject = conversion.user_id;
      expectedSessionId = proof.data.nextauth_web_session_id;
      operation = `${ordinaryOperation}\0conversion\0${expectedSubject}`;
      const auth = await getUserFromSessionForCredentialIssuance();
      if (auth.authFailedResponse?.status === 503) return { kind: 'retry' as const };
      if (auth.user?.id !== expectedSubject || auth.webSessionId !== expectedSessionId) {
        await releaseBrowserAuthority(authority, operation).catch(() => undefined);
        return { kind: 'stale' as const };
      }
      conversionProof = state;
    }

    const kind = conversion === undefined ? 'uts_start' : 'conversion';
    if (!ownsBrowserReservation(authority, operation, 'issue')) {
      const scopeMatches = (row: NonNullable<typeof conversion>) => {
        if (conversion === undefined) return row.facts === null && row.user_id === reauthSubject;
        const facts = conversionFacts.safeParse(row.facts);
        return (
          row.user_id === expectedSubject &&
          facts.success &&
          facts.data.nextauth_web_session_id === expectedSessionId
        );
      };
      const consumed = await consumeBrowserContinuation(
        state,
        authority,
        kind,
        'issue',
        { pending: operation, onClaim: row => (scopeMatches(row) ? operation : null) },
        undefined,
        expectedSubject
      );
      if (consumed === undefined) {
        const pending = await readBrowserContinuation(state, kind);
        return pending?.generation === authority.generation &&
          pending.binding_hash === authority.binding_hash &&
          scopeMatches(pending)
          ? { kind: 'retry' as const }
          : { kind: 'stale' as const };
      }
    }
    reservation = { operation, authority };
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
  const stage = await readBrowserSignInStage();
  const outcome = await completeBrowserSignIn(
    setup,
    request,
    undefined,
    reserve,
    stage.kind === 'internal'
      ? async subject =>
          utsBrowserSessionServesAccount(stage, (await findUserById(subject)) ?? null)
      : undefined
  ).catch(() => ({
    kind: 'retry' as const,
    retryAfterSeconds: null,
    setCookies: [],
    reason: 'browser_authority_unavailable',
  }));
  const claim = reservation;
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
        // The retirement receipt and the new authority either both commit or neither does.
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
      let legacyCookies: readonly string[] = [];
      if (claim !== undefined) {
        const owner = claim.authority.family === 'uts' ? claim.authority.user_id : null;
        const stillEligible =
          !isBrowserStartRecovery(claim.authority, 'uts') &&
          (owner === null ||
            (owner !== outcome.userId &&
              (await utsBrowserSessionServesAccount(stage, (await findUserById(owner)) ?? null))));
        if (stillEligible === null) {
          return browserSessionResponse({ status: 503, text: 'Could not check your sign-in.' });
        }
        if (stillEligible) {
          await releaseBrowserAuthority(claim.authority, claim.operation).catch(() => undefined);
        } else {
          const retired = await retireBrowserAuthority(
            claim.authority,
            claim.operation,
            secure,
            cookieHeader,
            'rollout_refusal'
          ).catch(() => null);
          if (retired === null) {
            return browserSessionResponse({ status: 503, text: 'Could not check your sign-in.' });
          }
          legacyCookies = retired;
        }
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: 'not_internal',
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: 303,
        location: `${setup.appOrigin}/users/sign_in?${new URLSearchParams({ entry: 'legacy', callbackPath: outcome.returnTo })}`,
        setCookies: [
          ...outcome.setCookies,
          ...legacyCookies,
          ...(cookieValues(cookieHeader, setup.cookies.session).length === 0
            ? []
            : [clearedCookie(setup, setup.cookies.session)]),
        ],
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
