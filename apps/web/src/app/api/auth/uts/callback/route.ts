import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  clearedCookie,
  completeBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { runAfterResponse } from '@/lib/after-response';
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
  restoreBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  prepareBrowserSessionRetirement,
  reconcileBrowserSessionRetirements,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-retirement';
const ROUTE = '/api/auth/uts/callback';

/**
 * The `kilo-web` redirect URI (`KILO_WEB_CALLBACK_PATH`): checks the transaction's `state` and
 * the issuer (RFC 9207), reserves the original Web generation, exchanges the code, and publishes
 * the admitted browser session under the reserved generation's successor cookie name.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null)
    return browserSessionResponse({
      status: 404,
      html: {
        title: 'Sign-in is not available',
        message: 'Sign-in is not available on this deployment.',
        tone: 'error',
        primaryAction: { kind: 'link', label: 'Return to Kilo', href: '/' },
      },
    });
  const secure = setup.appOrigin.startsWith('https://');
  const retryHref = `${ROUTE}${request.nextUrl.search}`;
  const cookieHeader = request.headers.get('cookie');
  let reservation:
    | { operation: string; authority: BrowserAuthority; continuation?: BrowserContinuation }
    | undefined;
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
        pending: operation,
        onClaim: row => (scopeMatches(row) ? operation : null),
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
  const outcome = await completeBrowserSignIn(setup, request, undefined, reserve).catch(() => ({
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
          } catch {
            // The proof never came back; the reservation is the only remaining record.
          }
          if (restored) {
            await releaseBrowserAuthority(claim.authority, claim.operation).catch(() => undefined);
          }
        }
        return browserSessionResponse({
          status: 503,
          html: {
            title: 'Sign-in could not be confirmed',
            message: 'This browser could not confirm its sign-in.',
            tone: 'warning',
            primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
            secondaryAction: { label: 'Start sign-in again', href: '/users/sign_in' },
            appOrigin: setup.appOrigin,
          },
        });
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
        userId: outcome.userId,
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
    case 'retry':
      // The retry page tells the browser to reload, so the claim must be claimable again once the
      // reservation's own lease ends. Restoring it changes no session state and the row's deadline
      // bounds the retry; the reservation still pins this operation while it is live.
      if (claim !== undefined && claim.continuation !== undefined) {
        await restoreBrowserContinuation(claim.continuation).catch(() => undefined);
      }
      return browserSessionResponse({
        status: 503,
        retryAfterSeconds: outcome.retryAfterSeconds,
        setCookies: [...outcome.setCookies],
        html: {
          title: 'Sign-in could not finish yet',
          message: 'The sign-in could not finish yet. Reload this page to try again.',
          tone: 'warning',
          primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
          secondaryAction: { label: 'Start sign-in again', href: '/users/sign_in' },
          appOrigin: setup.appOrigin,
        },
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
        setCookies: [...outcome.setCookies],
        html: {
          title: 'This sign-in can no longer finish',
          message: 'This sign-in can no longer finish. Start the sign-in again.',
          tone: 'error',
          primaryAction: { kind: 'link', label: 'Start sign-in again', href: '/users/sign_in' },
          secondaryAction: { label: 'Return to Kilo', href: '/' },
          appOrigin: setup.appOrigin,
        },
      });
    case 'failed':
      if (claim !== undefined) {
        try {
          await releaseBrowserAuthority(claim.authority, claim.operation);
        } catch {
          return browserSessionResponse({
            status: 503,
            html: {
              title: 'Sign-in could not be confirmed',
              message: 'This browser could not confirm its sign-in.',
              tone: 'warning',
              primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
              secondaryAction: { label: 'Start sign-in again', href: '/users/sign_in' },
              appOrigin: setup.appOrigin,
            },
          });
        }
      }
      await recordAuthEvent(audit, {
        action: 'auth.sign_in',
        outcome: 'failure',
        method: 'uts',
        failureReason: outcome.code ?? outcome.reason,
        ...(outcome.userId === undefined ? {} : { userId: outcome.userId }),
      }).catch(() => warnExceptInTest('Could not schedule the UTS sign-in audit'));
      return browserSessionResponse({
        status: outcome.reason === 'account_refused' ? 403 : 400,
        setCookies: [...outcome.setCookies],
        html: {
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
        },
      });
  }
}
