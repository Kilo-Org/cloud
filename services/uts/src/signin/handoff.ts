import type { ConsentStep } from '../third-party/consent';
import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
} from '@kilocode/uts-contracts';
import type { AuthorizationHandoff } from '../oauth/authorize';
import { classifyFailure } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { sha256 } from '../token/credentials';
import type { SignInDeps } from './deps';
import { beginConnectionFlow, returnPathOf, signInChoices } from './flows';
import { confirmAppPage, messagePage, signInPage, unavailablePage } from './pages';
import { authorizationFormBinding, isSameOriginPost } from './requests';
import { sessionCookieValue } from './session';
import type { BrowserSession } from './store';

/** The browser session the request's cookie names, or null. */
export async function requestSession(
  request: Request,
  deps: SignInDeps,
  selectedOrganizationId?: string
): Promise<BrowserSession | null> {
  const value = sessionCookieValue(request);
  if (value === null) return null;
  const tokenHash = await sha256(value);
  return await deps.signIn(store =>
    selectedOrganizationId === undefined
      ? store.readSession(tokenHash)
      : store.readSession(tokenHash, selectedOrganizationId)
  );
}

/**
 * The authorization hand-off of the sign-in pages. Without a session the user sees the sign-in
 * page at the authorization URL, which reloads it once the user signed in. A first-party client is
 * approved for the session's account, with the organization it asked for (the identity store
 * checks the membership). A third-party client goes on to the consent screen (`consent`,
 * src/third-party/consent.ts, design 5.9); without one it is denied.
 *
 * RFC 8252 section 8.6: a native client cannot be identified by its redirect. Another app can
 * claim the same private-use scheme, and any local process can listen on a loopback port and start
 * an authorization request that names it. So a native first-party request, whose redirect is always
 * a loopback address or a private-use scheme, is approved only from the confirm page's same-origin
 * POST, never a plain GET: every such request shows the user a page (sign-in or confirm), and a
 * request another program started never completes without the user. The web BFF `kilo-web`
 * receives its code on its exact HTTPS callback, which no other program can claim, and redeems it
 * only with its client assertion, so its request never shows the confirm page.
 */
export function signInHandoff(deps: SignInDeps, consent: ConsentStep | null): AuthorizationHandoff {
  return async (request, pending) => {
    if (pending.client.kind === 'third_party' && consent === null) return { status: 'denied' };
    let session: BrowserSession | null;
    const selectedOrganization =
      pending.client.clientId === KILO_EXTENSION_CLIENT_ID ||
      pending.scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE) ||
      pending.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)
        ? pending.orgHint
        : null;
    try {
      session = await requestSession(request, deps, selectedOrganization ?? undefined);
    } catch (error) {
      return {
        status: 'interaction',
        response: unavailablePage(classifyFailure(error, 'authorize') === 'retryable'),
      };
    }
    const freshAfter = pending.freshAfterMs;
    if (
      session === null ||
      (freshAfter !== undefined &&
        (session.authTime.getTime() <= freshAfter ||
          session.authTime.getTime() <= Date.now() - UTS_BROWSER_REAUTH_MAX_AGE_SECONDS * 1000))
    ) {
      // A provider, SSO or email sign-in returns to this authorization request.
      const { pathname, search } = new URL(request.url);
      const requested = `${pathname}${search}`;
      const returnTo = returnPathOf(requested);
      if (returnTo !== requested) {
        return {
          status: 'interaction',
          response: messagePage(
            'Sign-in request too long',
            'Return to the app and start sign-in again.',
            400,
            null
          ),
        };
      }
      const choices = signInChoices(deps.methods, request, returnTo, pending.signInHint);
      // An employee's tile click at their identity provider: the connection WorkOS named starts its
      // SSO flow here, so their existing IdP session signs them in without a Kilo page. A connection
      // this issuer does not serve, a rate-limited start or a broken store answers the ordinary page
      // instead, exactly as a browser that named no connection: nothing about it is revealed.
      if (pending.ssoConnectionId !== undefined) {
        const sso = deps.methods.settings.sso;
        if (sso.status === 'on') {
          const started = await beginConnectionFlow(
            request,
            deps.methods,
            sso,
            pending.ssoConnectionId,
            returnTo
          );
          if (started !== null) return { status: 'interaction', response: started };
        }
      }
      return { status: 'interaction', response: signInPage(choices) };
    }
    if (pending.client.kind === 'third_party') {
      return consent === null ? { status: 'denied' } : await consent(request, pending, session);
    }
    const approval = {
      clientKind: 'first_party',
      accountId: session.accountId,
      browserSessionId: session.sessionId,
      authTime: session.authTime,
      amr: session.amr,
      orgId: pending.orgHint,
    } as const;
    // The web BFF's exact HTTPS callback identifies it; it never shows the confirm page.
    if (pending.client.kind === 'confidential_web') return { status: 'approved', approval };
    const selected =
      selectedOrganization === null
        ? undefined
        : {
            organizationId: selectedOrganization,
            binding: await authorizationFormBinding(session.sessionId, request),
          };
    if (!isSameOriginPost(request)) {
      return {
        status: 'interaction',
        response: confirmAppPage(
          pending.client.name,
          pending.redirectUri,
          pending.scopes,
          selected
        ),
      };
    }
    if (selected !== undefined) {
      const body = await readBoundedText(request.body, 128);
      const values = body === null ? [] : new URLSearchParams(body).getAll('confirmation');
      if (values.length !== 1 || values[0] !== selected.binding) return { status: 'denied' };
    }
    return { status: 'approved', approval };
  };
}
