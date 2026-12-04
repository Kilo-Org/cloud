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
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const ROUTE = '/api/auth/uts/callback';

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
  let reservation: { operation: string; authority: BrowserAuthority } | undefined;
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
    const operation = createHash('sha256')
      .update(state)
      .update('\0')
      .update(code)
      .update(reauth ? '\0reauth' : '')
      .digest('hex');
    if (!ownsBrowserReservation(authority, operation, 'issue')) {
      const consumed = await consumeBrowserContinuation(state, authority, 'uts_start', 'issue', {
        pending: operation,
        onClaim: row =>
          row.facts === null && row.user_id === reauthSubject ? operation : null,
      });
      if (!consumed) {
        const pending = await readBrowserContinuation(state, 'uts_start');
        return pending?.generation === authority.generation &&
          pending.binding_hash === authority.binding_hash &&
          pending.facts === null &&
          pending.user_id === reauthSubject
          ? { kind: 'retry' as const }
          : { kind: 'stale' as const };
      }
    }
    reservation = { operation, authority };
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
      let setCookies: readonly string[] | null = null;
      try {
        if (claim && credential) {
          setCookies = await publishBrowserAuthority(
            claim.authority,
            claim.operation,
            {
              generation,
              family: 'uts',
              userId: outcome.userId,
              credential,
              expiresAt: outcome.expiresAt,
            },
            secure,
            cookieHeader
          );
        }
      } catch {
        // The original claim can retry publication.
      }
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
        setCookies: [...setCookies, ...outcome.setCookies.slice(1)],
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
