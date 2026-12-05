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
import { anonymousWriteRetryAfter } from './limits';
import { requestNetwork } from './network';
import { confirmAppPage, idpSsoPage, messagePage, signInPage, unavailablePage } from './pages';
import type { SsoConfig } from './providers/config';
import type { SsoConnectionCard } from './providers/flow-store';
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

/** The confirmation a browser must post back for an IdP-initiated sign-in's connection. */
type IdpChoice = { card: SsoConnectionCard; binding: string; alternative: string };

/**
 * The connection an IdP-initiated sign-in named, with the card that offers it and the binding the
 * card's form posts back. Null when this issuer must not offer it (unknown, inactive, policy off,
 * rate-limited or a failed store): the caller then shows the ordinary sign-in page, and a live
 * issuer session is never used silently for a connection it could not validate.
 */
async function idpChoice(
  request: Request,
  deps: SignInDeps,
  connectionId: string
): Promise<IdpChoice | null> {
  if (
    anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'sso_connection_lookup') !== null
  ) {
    return null;
  }
  try {
    const card = await deps.methods.store(store => store.ssoConnectionCard(connectionId));
    if (card === undefined) return null;
    const url = new URL(request.url);
    const alternative = new URL(url);
    alternative.searchParams.delete('connection_id');
    return {
      card,
      binding: await authorizationFormBinding(connectionId, request),
      alternative: `${alternative.pathname}${alternative.search}`,
    };
  } catch {
    return null;
  }
}

/** Whether the session signed in through the connection an IdP-initiated request named. */
function sessionMatchesConnection(session: BrowserSession, card: SsoConnectionCard): boolean {
  return (
    session.amr.includes('sso') &&
    session.ssoConnectionId === card.connectionId &&
    (card.organizationId === null || session.ssoOrganizationId === card.organizationId)
  );
}

/**
 * The answer a named connection shows before anything starts: a same-origin confirmation card on
 * a GET, and on its form's POST a re-validated start of exactly that connection's SSO flow. Null
 * when the request is a POST whose confirmation does not bind (the ordinary page answers instead).
 *
 * A tile click reaches the issuer as a cross-site GET, so nothing starts without this page: a
 * third-party page cannot plant an attacker-organization session.
 */
async function idpResponse(
  request: Request,
  deps: SignInDeps,
  sso: Extract<SsoConfig, { status: 'on' }>,
  choice: IdpChoice,
  returnTo: string,
  signedIn: boolean
): Promise<Response | null> {
  if (request.method === 'POST' && isSameOriginPost(request)) {
    const body = await readBoundedText(request.body, 256);
    const values = body === null ? [] : new URLSearchParams(body).getAll('confirmation');
    if (values.length !== 1 || values[0] !== choice.binding) return null;
    return await beginConnectionFlow(
      request,
      deps.methods,
      sso,
      choice.card.connectionId,
      returnTo,
      'page'
    );
  }
  if (request.method !== 'GET') return null;
  return idpSsoPage({
    domains: choice.card.domains,
    binding: choice.binding,
    alternative: choice.alternative,
    signedIn,
  });
}

/**
 * The authorization hand-off of the sign-in pages. Without a session the user sees the sign-in
 * page at the authorization URL, which reloads it once the user signed in. A first-party client is
 * approved for the session's account, with the organization it asked for (the identity store
 * checks the membership). A third-party client goes on to the consent screen (`consent`,
 * src/third-party/consent.ts, design 5.9); without one it is denied.
 *
 * An IdP-initiated sign-in names an enterprise connection (`connection_id`, forwarded by the app's
 * sign-in endpoint). A session is reused for it only when that session signed in through the same
 * connection and WorkOS organization; every other browser sees a one-click confirmation card that
 * starts the connection's SSO flow only from its same-origin form POST. A cross-site GET never
 * starts anything.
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
    const stale =
      session === null ||
      (freshAfter !== undefined &&
        (session.authTime.getTime() <= freshAfter ||
          session.authTime.getTime() <= Date.now() - UTS_BROWSER_REAUTH_MAX_AGE_SECONDS * 1000));
    const sso = deps.methods.settings.sso;
    const choice =
      pending.ssoConnectionId !== undefined && sso.status === 'on'
        ? await idpChoice(request, deps, pending.ssoConnectionId)
        : null;
    // The named connection is authoritative: a session is reused only when it signed in through
    // that connection and organization. A connection this issuer cannot offer leaves the ordinary
    // page, never a silent code for whatever session the browser happens to hold.
    const reuse =
      pending.ssoConnectionId === undefined
        ? true
        : choice !== null && session !== null && sessionMatchesConnection(session, choice.card);
    if (stale || !reuse) {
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
      if (sso.status === 'on' && choice !== null) {
        const response = await idpResponse(
          request,
          deps,
          sso,
          choice,
          returnTo,
          session !== null
        );
        if (response !== null) return { status: 'interaction', response };
      }
      const choices = signInChoices(deps.methods, request, returnTo, pending.signInHint);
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
