import type { ConsentStep } from '../third-party/consent';
import type { SelectedOrganizationSession } from '../bff/issuer-session';
import {
  KILO_EXTENSION_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_SIGNIN_CHOICE_PARAM,
  UTS_SIGNIN_MODE_PARAM,
  UTS_SIGNIN_MODE_SIGNUP,
  acrOfAmr,
  acrSatisfies,
  utsProviderStartPath,
} from '@kilocode/uts-contracts';
import {
  type AuthorizationHandoff,
  type HandoffResult,
  type PendingAuthorization,
  oidcSignInMs,
} from '../oauth/authorize';
import { classifyFailure } from '../oauth/errors';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';
import { readBoundedText } from '../request-body';
import { requiresSelectedOrgProof } from '../sso-authority/prefetch';
import { isCliOrgPermissionPolicy } from '../subjects/selected-sso';
import { sha256 } from '../token/credentials';
import type { OrgAuthority } from '../sso-authority/ports';
import type { SignInDeps } from './deps';
import { CLI_ORG_SSO_CONTINUATION, cliOrgSsoContinuation } from './cli-org-continuation';
import { TURNSTILE_MOBILE_AUTHORIZE_ACTION, TURNSTILE_RESPONSE_FIELD } from './email/turnstile';
import { beginConnectionFlow, cookieHeaderBinder, returnPathOf, signInChoices } from './flows';
import { anonymousWriteRetryAfter } from './limits';
import { requestNetwork } from './network';
import {
  appSignInHref,
  cliOrgSsoPage,
  confirmAppPage,
  idpSsoPage,
  messagePage,
  signInPage,
  unavailablePage,
} from './pages';
import type { SsoConfig } from './providers/config';
import { type SsoConnectionCard, ssoConnectionCardOf } from './providers/flow-store';
import { authorizationFormBinding, idpConfirmationBinding, isSameOriginPost } from './requests';
import { sessionCookieValue } from './session';
import { bindSignupJa4Cookie } from './signup/ja4';
import { switchAccountFor } from './switch-account';
import type { BrowserSession } from './store';

export const CLI_ORG_INVALID_SSO_DESCRIPTION =
  'organization SSO is misconfigured; ask an organization admin to verify the organization has one active SSO connection and a verified domain';

/** The browser session the request's cookie names, or null. */
export async function requestSession(
  request: Request,
  deps: SignInDeps,
  selectedOrganization?: SelectedOrganizationSession
): Promise<BrowserSession | null> {
  const value = sessionCookieValue(request);
  if (value === null) return null;
  const tokenHash = await sha256(value);
  // Only a same-origin POST proves the browser's own intent on this origin: a passive page
  // view or a cross-site request that merely carries the cookie must never extend the
  // session's idle deadline.
  const renew = isSameOriginPost(request);
  return await deps.signIn(store => store.readSession(tokenHash, selectedOrganization, { renew }));
}

/**
 * RFC 9470 step-up (`PendingAuthorization.stepUp`): the session is below the requested level and
 * signed in at or before the request's stamp, so it signs in again on the sign-in page, which
 * offers a passkey. A session that signed in after the stamp goes on: `/authorize` itself answers
 * `unmet_authentication_requirements` when it still misses the level.
 */
function needsStepUp(pending: PendingAuthorization, session: BrowserSession): boolean {
  const stepUp = pending.stepUp;
  return (
    stepUp !== undefined &&
    !acrSatisfies(acrOfAmr(session.amr), stepUp.acr) &&
    session.authTime.getTime() <= stepUp.afterMs
  );
}

/** The confirmation a browser must post back for an IdP-initiated sign-in's connection. */
type IdpChoice = {
  card: SsoConnectionCard;
  authority?: OrgAuthority;
  binding: string;
  alternative: string;
};

/**
 * The connection an IdP-initiated sign-in named, with the card that offers it and the binding the
 * card's form posts back. Null when this issuer must not offer it (unknown, inactive, policy off or
 * a failed store): the caller then shows the ordinary, selector-free sign-in page.
 *
 * The hand-off charges a lookup window before this read and charges none for a browser that already
 * holds the named connection's live session, so a shared egress address never blocks a completed
 * WorkOS return.
 */
async function idpChoice(
  request: Request,
  deps: SignInDeps,
  connectionId: string,
  session: BrowserSession | null
): Promise<IdpChoice | null> {
  try {
    let authority: OrgAuthority | null = null;
    let card: SsoConnectionCard | undefined;
    if (deps.methods.ssoAuthorityOf) {
      // The authority lookup leaves the Worker for STS: end any held identity-store connection
      // before it instead of pinning a pooled socket across the external read.
      deps.releaseStore?.();
      authority = await deps.methods.ssoAuthorityOf(connectionId);
      if (authority !== null) card = ssoConnectionCardOf(connectionId, authority);
    }
    if (card === undefined && authority === null) {
      card = await deps.methods.ssoConnectionCard?.(connectionId);
    }
    if (card === undefined) return null;
    const url = new URL(request.url);
    const alternative = new URL(url);
    alternative.searchParams.delete('connection_id');
    // An explicit choice: the picker must show even when this browser holds an issuer session.
    alternative.searchParams.set(UTS_SIGNIN_CHOICE_PARAM, '1');
    return {
      card,
      ...(authority === null ? {} : { authority }),
      binding: await idpConfirmationBinding(
        {
          connectionId,
          sessionId: session?.sessionId ?? 'anonymous',
          organizationId: card.organizationId,
          domains: card.domains,
        },
        request
      ),
      alternative: `${alternative.pathname}${alternative.search}`,
    };
  } catch {
    return null;
  }
}

/**
 * Whether the session signed in through the connection an IdP-initiated request named, for the
 * exact WorkOS organization that connection is bound to.
 */
function sessionMatchesConnection(session: BrowserSession, card: SsoConnectionCard): boolean {
  return (
    session.amr.includes('sso') &&
    session.ssoConnectionId === card.connectionId &&
    session.ssoOrganizationId === card.organizationId
  );
}

/**
 * The answer a named connection shows before anything starts: a same-origin confirmation card on
 * a GET, and on its form's POST a re-validated start of exactly that connection's SSO flow. The
 * start re-checks the organization and verified domains the card showed: a change there re-renders
 * the card instead of starting WorkOS for authority the employee never confirmed.
 *
 * A POST whose confirmation does not bind re-renders the card for the state read now: the browser
 * signed into another issuer account, or the connection's organization or domains changed, between
 * the card and the click. Nothing starts from a stale card.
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
  session: BrowserSession | null
): Promise<Response | null> {
  const signedIn = session !== null;
  const rawUrl = new URL(request.url);
  // Keep the exact unmutated pathname + query so the POST URL matches what `idpConfirmationBinding` hashed.
  const formAction = `${rawUrl.pathname}${rawUrl.search}`;
  if (request.method === 'POST') {
    if (!isSameOriginPost(request)) return null;
    const body = await readBoundedText(request.body, 256);
    const values = body === null ? [] : new URLSearchParams(body).getAll('confirmation');
    if (values.length === 1 && values[0] === choice.binding) {
      const started = await beginConnectionFlow(
        request,
        deps.methods,
        sso,
        choice.authority === undefined
          ? choice.card
          : { ...choice.card, authority: choice.authority },
        returnTo,
        'page'
      );
      if (started.kind === 'started') return started.response;
      if (started.kind !== 'changed') return null;
      // Authority sync changed the organization or domains between the card and its POST: show
      // the card for what the connection is now, never start WorkOS for unshown authority.
      const fresh = await idpChoice(request, deps, choice.card.connectionId, session);
      if (fresh === null) return null;
      return idpSsoPage({
        domains: fresh.card.domains,
        binding: fresh.binding,
        alternative: fresh.alternative,
        signedIn,
        formAction,
      });
    }
    return idpSsoPage({
      domains: choice.card.domains,
      binding: choice.binding,
      alternative: choice.alternative,
      signedIn,
      formAction,
    });
  }
  if (request.method !== 'GET') return null;
  return idpSsoPage({
    domains: choice.card.domains,
    binding: choice.binding,
    alternative: choice.alternative,
    signedIn,
    formAction,
  });
}

/**
 * The answer to a request whose return target the issuer must not round-trip: the page never
 * echoes it, so the user returns to the app and starts again.
 */
function tooLongSignInRequest(nextHref: string): {
  status: 'interaction';
  response: Response;
} {
  return {
    status: 'interaction',
    response: messagePage(
      'Sign-in request too long',
      'Return to the app and start sign-in again.',
      400,
      nextHref
    ),
  };
}

async function cliOrgHandoff(
  request: Request,
  pending: PendingAuthorization,
  deps: SignInDeps,
  orgId: string
): Promise<HandoffResult> {
  // Read the confirmation body before opening the reuse scope: a stalled upload must not hold
  // a pooled identity-store connection across the request-body read.
  let body: string | null;
  try {
    body = isSameOriginPost(request) ? await readBoundedText(request.body, 256) : null;
  } catch (error) {
    return {
      status: 'refused',
      error:
        classifyFailure(error, 'authorize') === 'retryable'
          ? 'temporarily_unavailable'
          : 'server_error',
    };
  }
  const work = () => cliOrgHandoffWork(request, pending, deps, orgId, body);
  return deps.withStoreScope === undefined ? work() : deps.withStoreScope(work);
}

async function cliOrgHandoffWork(
  request: Request,
  pending: PendingAuthorization,
  deps: SignInDeps,
  orgId: string,
  body: string | null
): Promise<HandoffResult> {
  const url = new URL(request.url);
  const sessionToken = sessionCookieValue(request);
  const resumed = url.searchParams.has(CLI_ORG_SSO_CONTINUATION);
  const refused = { status: 'refused', error: 'access_denied' } as const;
  if (resumed) {
    const continuation = sessionToken === null ? null : cliOrgSsoContinuation(url, sessionToken);
    if (continuation === null || continuation === 'refused') return refused;
    if (continuation === 'denied') return { status: 'denied' };
    if (continuation === 'unavailable')
      return { status: 'refused', error: 'temporarily_unavailable' };
  }
  try {
    const preflight =
      sessionToken === null
        ? ({ kind: 'anonymous' } as const)
        : await deps.signIn(async store =>
            store.cliOrgPreflight(await sha256(sessionToken), orgId, {
              renew: isSameOriginPost(request),
            })
          );
    if (preflight.kind === 'not_member') return refused;
    if (preflight.kind === 'invalid_sso')
      return {
        status: 'refused',
        error: 'server_error',
        description: CLI_ORG_INVALID_SSO_DESCRIPTION,
      };
    if (resumed && (preflight.kind !== 'eligible' || !preflight.hasSelectedProof)) return refused;
    const requested = `${url.pathname}${url.search}`;
    if (preflight.kind === 'anonymous' || needsStepUp(pending, preflight.session)) {
      if (pending.oidc?.promptNone === true) return { status: 'refused', error: 'login_required' };
      // A resumed SSO continuation is bound to the session token it was minted for, which the new
      // sign-in replaces, so the page returns to the request without it and the request starts the
      // organization's check again under the new session.
      const target = new URL(url);
      target.searchParams.delete(CLI_ORG_SSO_CONTINUATION);
      const signInRequested = `${target.pathname}${target.search}`;
      const returnTo = returnPathOf(signInRequested);
      if (returnTo !== signInRequested)
        return tooLongSignInRequest(appSignInHref(deps.config.environment));
      return {
        status: 'interaction',
        response: signInPage(
          signInChoices(
            deps.methods,
            request,
            returnTo,
            pending.loginHint === undefined ? {} : { loginHint: pending.loginHint }
          )
        ),
      };
    }
    const { session } = preflight;
    const stage = preflight.kind === 'needs_sso' ? `sso:${preflight.activation}` : 'consent';
    const binding = await authorizationFormBinding(`${stage}:${session.sessionId}`, request);
    const switchAccount = await switchAccountFor(request);
    const review = (): HandoffResult => ({
      status: 'interaction',
      response:
        preflight.kind === 'needs_sso'
          ? cliOrgSsoPage(
              orgId,
              binding,
              pending.redirectUri,
              preflight.organizationName,
              requested
            )
          : confirmAppPage({
              appName: pending.client.name,
              redirectUri: pending.redirectUri,
              scopes: pending.scopes,
              selected: { organizationId: orgId, binding },
              signedInAs: session.primaryEmail ?? null,
              ...(switchAccount === undefined ? {} : { switchAccount }),
              organizationName: preflight.organizationName,
              allowDenial: true,
              formAction: requested,
            }),
    });
    if (!isSameOriginPost(request)) {
      return pending.oidc?.promptNone === true
        ? { status: 'refused', error: 'interaction_required' }
        : review();
    }
    const form = new URLSearchParams(body ?? '');
    const confirmations = form.getAll('confirmation');
    const decisions = form.getAll('decision');
    if (confirmations.length !== 1) return refused;
    if (confirmations[0] !== binding) {
      // A form rendered before this deploy hashed the mirror activation into its token; this
      // worker hashes the marker it derives itself, so the token no longer matches. Show the
      // current form again instead of ending the sign-in: nothing is approved until the fresh
      // form is submitted, and a stale deny still needs its own explicit confirmation.
      return preflight.kind === 'needs_sso' ? review() : refused;
    }
    if (decisions.length === 1 && decisions[0] === 'deny') return { status: 'denied' };
    if (decisions.length !== 0) return refused;
    if (preflight.kind === 'needs_sso') {
      const sso = deps.methods.settings.sso;
      if (sso.status !== 'on') {
        return {
          status: 'refused',
          error: sso.status === 'unavailable' ? 'temporarily_unavailable' : 'server_error',
        };
      }
      const returnTo = returnPathOf(requested);
      if (returnTo !== requested)
        return tooLongSignInRequest(appSignInHref(deps.config.environment));
      const start = await beginConnectionFlow(
        request,
        deps.methods,
        sso,
        {
          orgId,
          sessionId: session.sessionId,
          activation: preflight.activation,
          ...(preflight.authority === undefined ? {} : { authority: preflight.authority }),
        },
        returnTo,
        'page'
      );
      if (start.kind === 'started') return { status: 'interaction', response: start.response };
      return start.kind === 'changed'
        ? refused
        : { status: 'refused', error: 'temporarily_unavailable' };
    }
    return {
      status: 'approved',
      approval: {
        clientKind: 'first_party',
        accountId: session.accountId,
        browserSessionId: session.sessionId,
        authTime: session.authTime,
        provenAuthTime: session.provenAuthTime,
        amr: session.amr,
        orgId,
      },
    };
  } catch (error) {
    return {
      status: 'refused',
      error:
        classifyFailure(error, 'authorize') === 'retryable'
          ? 'temporarily_unavailable'
          : 'server_error',
    };
  }
}

async function signInInteraction(
  request: Request,
  pending: PendingAuthorization,
  deps: SignInDeps,
  returnTo: string,
  response: Response
): Promise<HandoffResult> {
  const store = deps.methods.signupJa4;
  if (
    request.method === 'GET' &&
    pending.client.kind === 'confidential_web' &&
    store !== undefined &&
    anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'signup_ja4_bind') === null
  ) {
    const cookies = request.headers.get('Cookie');
    const cookie = await bindSignupJa4Cookie(
      store,
      deps.config,
      returnTo,
      cookies === null ? undefined : name => cookieHeaderBinder(cookies, name)
    );
    if (cookie !== undefined) response.headers.append('Set-Cookie', cookie);
  }
  return { status: 'interaction', response };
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
 * connection and an exact, known WorkOS organization; every other browser sees a one-click
 * confirmation card that starts the connection's SSO flow only from its same-origin form POST. A
 * cross-site GET never starts anything. The card's alternative link names
 * `UTS_SIGNIN_CHOICE_PARAM` on the selector-free request, and that request always shows the method
 * picker because the employee is switching away from the session the browser holds. A connection
 * this issuer cannot offer (unknown, inactive, policy off or a rate-limited lookup) also leaves the
 * ordinary, selector-free page, so neither the page nor its return targets keep the hint.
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
  const handoff = async (
    request: Request,
    pending: PendingAuthorization
  ): Promise<HandoffResult> => {
    if (
      pending.orgHint !== null &&
      isCliOrgPermissionPolicy(pending.client.clientId, pending.orgHint, pending.scopes)
    ) {
      return cliOrgHandoff(request, pending, deps, pending.orgHint);
    }
    if (pending.client.kind === 'third_party' && consent === null) return { status: 'denied' };
    let session: BrowserSession | null;
    // Only the extension and the mobile/MCP pending-interaction scopes name an organization here.
    // The extension accepts a non-SSO organization's membership; the others always prove SSO.
    const requiresOrgProof = requiresSelectedOrgProof(pending.scopes);
    const isExtension = pending.client.clientId === KILO_EXTENSION_CLIENT_ID;
    const selectedOrganization: SelectedOrganizationSession | undefined =
      pending.orgHint !== null && (isExtension || requiresOrgProof)
        ? {
            organizationId: pending.orgHint,
            requireSso: !isExtension || requiresOrgProof,
          }
        : undefined;
    const promptNone = pending.oidc?.promptNone === true;
    const url = new URL(request.url);
    // The card's "Use another sign-in method" link names this signal. Its request always shows
    // the method picker because the employee is switching away from the session the browser holds.
    const explicitChoice = url.searchParams.has(UTS_SIGNIN_CHOICE_PARAM);
    // Explicit-choice GETs and first-party SSO-hint GETs without a named connection always render
    // the sign-in page: any session the browser holds is not reused there, so skip loading it.
    const skipSessionRead =
      request.method === 'GET' &&
      (explicitChoice ||
        (pending.ssoConnectionId === undefined &&
          pending.signInHint?.kind === 'sso' &&
          pending.client.kind === 'first_party'));
    try {
      session = skipSessionRead ? null : await requestSession(request, deps, selectedOrganization);
    } catch (error) {
      const retryable = classifyFailure(error, 'authorize') === 'retryable';
      // OIDC Core 3.1.2.6: a `prompt=none` request never shows a page, a retry page included.
      if (promptNone) {
        return { status: 'refused', error: retryable ? 'temporarily_unavailable' : 'server_error' };
      }
      const u = new URL(request.url);
      // A POST retry must review again (`prompt=consent`), never replay as a bare GET that could
      // auto-approve an existing consent; a GET retries its own URL exactly.
      if (retryable && request.method === 'POST') u.searchParams.set('prompt', 'consent');
      const retryPath =
        retryable && request.method === 'POST'
          ? `${UTS_AUTHORIZE_PATH}${u.search}`
          : `${u.pathname}${u.search}`;
      return {
        status: 'interaction',
        response: unavailablePage(
          retryable,
          retryPath,
          null,
          appSignInHref(deps.config.environment)
        ),
      };
    }
    const freshAfter = pending.freshAfterMs;
    // Only a proven authentication counts: a silent provider sign-in opens a new session too.
    const provenMs = session?.provenAuthTime?.getTime() ?? -Infinity;
    const sessionIsFresh =
      session !== null &&
      (freshAfter === undefined ||
        (provenMs > freshAfter &&
          provenMs > Date.now() - UTS_BROWSER_REAUTH_MAX_AGE_SECONDS * 1000));
    // OIDC `prompt=login` and `max_age` (OIDC Core 3.1.2.1): a session that authenticated at or
    // before `freshAfterMs` signs in again; `prompt=none` answers `login_required` instead.
    const oidc = pending.oidc;
    const oidcFresh =
      session !== null &&
      (oidc?.freshAfterMs === undefined || oidcSignInMs(oidc, session) > oidc.freshAfterMs);
    const stepUpDue = session !== null && needsStepUp(pending, session);
    // OIDC Core 3.1.2.2: another account's session never answers for the user an `id_token_hint`
    // names. It signs in again once; a sign-in that ends in yet another account ends the request.
    const hintedUser = pending.oidc?.hintedUser;
    const otherUser =
      session !== null && hintedUser !== undefined && session.accountId !== hintedUser.subject
        ? { signedInForRequest: session.authTime.getTime() > hintedUser.receivedAtMs }
        : null;
    if (promptNone && (!sessionIsFresh || !oidcFresh || stepUpDue || otherUser !== null)) {
      return { status: 'refused', error: 'login_required' };
    }
    if (otherUser?.signedInForRequest) return { status: 'refused', error: 'access_denied' };
    const sso = deps.methods.settings.sso;
    const ssoOn = sso.status === 'on' ? sso : null;
    // The card's "Use another sign-in method" link names this signal. Its request is the named
    // connection's own authorization URL without the hint, and the picker must show even for a
    // browser that holds a live issuer session: the employee is switching away from that account.
    const forceConfirm = url.searchParams.get('prompt')?.split(' ').includes('consent') ?? false;
    const namedConnection = explicitChoice ? undefined : pending.ssoConnectionId;
    // A browser that already holds the named connection's live SSO session verifies its GET return
    // without an anonymous lookup window, so a shared egress address never blocks a completed
    // WorkOS return. Only that GET is exempt: every request that could read the card is charged.
    const matchingSession =
      session !== null &&
      namedConnection !== undefined &&
      session.amr.includes('sso') &&
      session.ssoConnectionId === namedConnection;
    // A card's same-origin POST is its confirmation. A named connection's POST from another site
    // is never one: it falls back to the ordinary selector-free page before any card read, and its
    // session never approves the request.
    const cardPost = isSameOriginPost(request);
    const namedPostRejected =
      namedConnection !== undefined && request.method === 'POST' && !cardPost;
    // Only a named connection this issuer serves reads its card, and only that read spends a
    // window: an ordinary request never uses up the IdP lookup or confirmation budget. A matching
    // session exempts only its own GET return; every POST pays the confirmation window.
    const cardLookupCharged = () => {
      const address = requestNetwork(request).clientIp;
      if (cardPost) return anonymousWriteRetryAfter(address, 'sso_connection_confirm') === null;
      return (
        (request.method === 'GET' && matchingSession && !forceConfirm) ||
        anonymousWriteRetryAfter(address, 'sso_connection_lookup') === null
      );
    };
    const choice =
      namedConnection !== undefined && ssoOn !== null && !namedPostRejected && cardLookupCharged()
        ? await idpChoice(request, deps, namedConnection, session)
        : null;
    // The named connection is authoritative: a session is reused only when it signed in through
    // that exact connection and WorkOS organization. A card's POST is never approved by that
    // automatic reuse: its confirmation is verified against the state read now, so a card opened
    // before another tab signed into the same connection can never approve that newer session.
    // A connection this issuer cannot offer, an explicit choice, and a cross-site named POST leave
    // the ordinary selector-free page, never a silent code for whatever session the browser holds.
    const ordinaryOnly =
      explicitChoice ||
      namedPostRejected ||
      (pending.ssoConnectionId !== undefined && choice === null);
    // Exactly one `mode=signup` asks for the create wording; anything else is dropped, before any
    // return path is built, so an invalid or repeated value never reaches it. An OIDC
    // `prompt=create` asks for the same page and keeps asking from its own return path.
    const modes = url.searchParams.getAll(UTS_SIGNIN_MODE_PARAM);
    const requestedSignUp = modes.length === 1 && modes[0] === UTS_SIGNIN_MODE_SIGNUP;
    if (!requestedSignUp) url.searchParams.delete(UTS_SIGNIN_MODE_PARAM);
    const signUpMode = requestedSignUp || pending.oidc?.promptCreate === true;
    const reuse =
      ordinaryOnly || ((cardPost || forceConfirm) && choice !== null)
        ? false
        : namedConnection === undefined
          ? true
          : session !== null && choice !== null && sessionMatchesConnection(session, choice.card);
    // A mobile app that named a provider starts it at once, skipping the chooser: the app's own
    // sheet already says which provider the person tapped. The provider's start page returns to
    // this authorization request with the hint dropped, so a completed or cancelled sign-in lands
    // on an approvable request instead of starting the provider again. A browser that already
    // holds a session, a provider this issuer does not serve now, and an explicit choice all keep
    // the ordinary page.
    const hint = pending.signInHint;
    if (
      session === null &&
      request.method === 'GET' &&
      !explicitChoice &&
      pending.client.kind === 'first_party' &&
      hint?.kind === 'provider' &&
      deps.methods.settings.providers[hint.provider].status === 'on'
    ) {
      const target = new URL(request.url);
      target.searchParams.delete('provider');
      const requested = `${target.pathname}${target.search}`;
      const returnTo = returnPathOf(requested);
      if (returnTo !== requested)
        return tooLongSignInRequest(appSignInHref(deps.config.environment));
      const start = `${utsProviderStartPath(hint.provider)}?return_to=${encodeURIComponent(returnTo)}`;
      return {
        status: 'interaction',
        response: new Response(null, {
          status: 302,
          headers: { Location: start, 'Cache-Control': 'no-store' },
        }),
      };
    }
    // A mobile app that named the company SSO form shows it first, even over a live session: the
    // app's own sheet asked for that identity, so reusing the session would sign in another. The
    // form returns to the hinted request, so a failed or cancelled start shows this form again
    // rather than the old session's confirmation; only a completed sign-in drops the hint
    // (`completedReturnPath`).
    const ssoFormHint =
      request.method === 'GET' && !explicitChoice && hint?.kind === 'sso' ? hint : null;
    const hintedRequested = ssoFormHint === null ? null : `${url.pathname}${url.search}`;
    if (
      session === null ||
      !sessionIsFresh ||
      !oidcFresh ||
      stepUpDue ||
      otherUser !== null ||
      !reuse ||
      (ssoFormHint !== null && pending.client.kind === 'first_party')
    ) {
      if (promptNone) return { status: 'refused', error: 'login_required' };
      if (!ordinaryOnly && choice !== null && ssoOn !== null) {
        // Keep `prompt=consent` in the stored flow so a cancelled or failed WorkOS attempt still
        // re-opens the confirmation card; `completedReturnPath` drops it only once sign-in succeeds.
        const requested = `${url.pathname}${url.search}`;
        const returnTo = returnPathOf(requested);
        if (returnTo !== requested)
          return tooLongSignInRequest(appSignInHref(deps.config.environment));
        const response = await idpResponse(request, deps, ssoOn, choice, returnTo, session);
        if (response !== null) return signInInteraction(request, pending, deps, returnTo, response);
      }
      // The ordinary page's own return target is this request without the connection hint, the
      // explicit choice or the consumed sign-in hint, so completing a sign-in lands on a request
      // that can be approved.
      url.searchParams.delete('connection_id');
      if (pending.ssoConnectionId !== undefined) {
        // Only `consent` was for the connection's card. `login` still needs a new authentication,
        // which the sign-in page reads from its return path.
        const prompt = url.searchParams
          .getAll('prompt')
          .flatMap(value => value.split(' '))
          .filter(word => word !== '' && word !== 'consent')
          .join(' ');
        if (prompt === '') url.searchParams.delete('prompt');
        else url.searchParams.set('prompt', prompt);
      }
      url.searchParams.delete(UTS_SIGNIN_CHOICE_PARAM);
      url.searchParams.delete('sso');
      url.searchParams.delete('domain');
      const requested = `${url.pathname}${url.search}`;
      const returnTo = returnPathOf(requested);
      if (returnTo !== requested)
        return tooLongSignInRequest(appSignInHref(deps.config.environment));
      const hintedReturnTo = hintedRequested === null ? undefined : returnPathOf(hintedRequested);
      if (hintedRequested !== null && hintedReturnTo !== hintedRequested) {
        return tooLongSignInRequest(appSignInHref(deps.config.environment));
      }
      const choices = signInChoices(deps.methods, request, returnTo, {
        ...(pending.signInHint?.kind === 'sso' ? { hint: pending.signInHint } : {}),
        ...(signUpMode ? { mode: 'signup' as const } : {}),
        ...(hintedReturnTo === undefined ? {} : { ssoHintReturnTo: hintedReturnTo }),
        ...(pending.loginHint === undefined ? {} : { loginHint: pending.loginHint }),
      });
      return signInInteraction(request, pending, deps, returnTo, signInPage(choices));
    }
    if (pending.client.kind === 'third_party') {
      return consent === null ? { status: 'denied' } : await consent(request, pending, session);
    }
    const approval = {
      clientKind: 'first_party',
      accountId: session.accountId,
      browserSessionId: session.sessionId,
      authTime: session.authTime,
      provenAuthTime: session.provenAuthTime,
      amr: session.amr,
      orgId: pending.orgHint,
    } as const;
    // The web BFF's exact HTTPS callback identifies it; it never shows the confirm page.
    if (pending.client.kind === 'confidential_web') return { status: 'approved', approval };
    const selectedOrganizationId = selectedOrganization?.organizationId;
    const confirmation = await authorizationFormBinding(session.sessionId, request);
    const selected =
      selectedOrganizationId === undefined
        ? undefined
        : { organizationId: selectedOrganizationId, binding: confirmation };
    // Build `formAction` from the unmutated `request.url` so percent-encoding stays identical to
    // what `authorizationFormBinding(session.sessionId, request)` hashed.
    const rawConfirmUrl = new URL(request.url);
    const formAction = `${rawConfirmUrl.pathname}${rawConfirmUrl.search}`;
    const switchAccount = await switchAccountFor(request);
    const mobileBrowserAdmission = pending.mobileBrowserAdmission === true;
    const mail = deps.methods.settings.mail;
    const turnstileSiteKey = mail.status === 'on' ? mail.turnstile.siteKey : null;
    const turnstileCheck = deps.methods.turnstile ?? null;
    const turnstile =
      mobileBrowserAdmission && turnstileSiteKey !== null
        ? { siteKey: turnstileSiteKey, action: TURNSTILE_MOBILE_AUTHORIZE_ACTION }
        : undefined;
    const review = (options?: { notice?: string; status?: number }): HandoffResult => {
      if (promptNone) {
        // RFC 8252 section 8.6: a native redirect completes only from the confirm page's POST.
        return { status: 'refused', error: 'interaction_required' };
      }
      if (mobileBrowserAdmission && (turnstile === undefined || turnstileCheck === null)) {
        return {
          status: 'interaction',
          response: unavailablePage(true, formAction),
        };
      }
      return {
        status: 'interaction',
        response: confirmAppPage({
          appName: pending.client.name,
          redirectUri: pending.redirectUri,
          scopes: pending.scopes,
          selected,
          confirmation,
          organizationId: approval.orgId ?? undefined,
          signedInAs: session.primaryEmail ?? null,
          ...(switchAccount === undefined ? {} : { switchAccount }),
          allowDenial: true,
          formAction,
          ...(turnstile === undefined ? {} : { turnstile }),
          ...(options?.notice === undefined ? {} : { notice: options.notice }),
          ...(options?.status === undefined ? {} : { status: options.status }),
        }),
      };
    };
    if (!isSameOriginPost(request)) return review();
    const body = await readBoundedText(request.body, mobileBrowserAdmission ? 4096 : 256);
    const form = body === null ? new URLSearchParams() : new URLSearchParams(body);
    const values = form.getAll('confirmation');
    if (values.length !== 1 || values[0] !== confirmation) {
      if (selected !== undefined) return { status: 'denied' };
      // The form came from another tab that has since signed into a different account, so it
      // approves nothing here: the account signed in now reviews the request under its own
      // session, and nothing is issued for it until its own confirm page is submitted.
      return review();
    }
    const decisions = form.getAll('decision');
    if (decisions.length === 1 && decisions[0] === 'deny') return { status: 'denied' };
    if (decisions.length !== 0) return { status: 'denied' };
    if (!mobileBrowserAdmission) return { status: 'approved', approval };
    if (turnstile === undefined || turnstileCheck === null) {
      return { status: 'interaction', response: unavailablePage(true, formAction) };
    }
    const network = requestNetwork(request);
    const retryAfter = anonymousWriteRetryAfter(network.clientIp, 'mobile_browser_confirm');
    if (retryAfter !== null) {
      const response = messagePage(
        'Continue to the app',
        'Too many attempts. Try again in a moment.',
        429,
        formAction
      );
      response.headers.set('Retry-After', String(retryAfter));
      return { status: 'interaction', response };
    }
    deps.releaseStore?.();
    const checked = await turnstileCheck(
      form.get(TURNSTILE_RESPONSE_FIELD),
      network.clientIp,
      TURNSTILE_MOBILE_AUTHORIZE_ACTION,
      await clientGeoContext(request, { hashKey: deps.methods.clientGeoHashKey })
    );
    if (checked === 'refused') {
      return review({
        notice: 'The check that you are a person did not pass. Try again.',
        status: 400,
      });
    }
    if (checked === 'retryable') {
      return { status: 'interaction', response: unavailablePage(true, formAction) };
    }
    if (checked === 'misconfigured') {
      return {
        status: 'refused',
        error: 'server_error',
        description: 'the authorization could not be completed',
      };
    }
    return { status: 'approved', approval: { ...approval, mobileBrowserVerified: true } };
  };
  // Only a GET may reuse the request's connection across the session read and the optional
  // JA4 cookie bind; a POST reads its body and keeps dedicated connections.
  return (request, pending) =>
    request.method === 'GET' && deps.withStoreScope !== undefined
      ? deps.withStoreScope(() => handoff(request, pending))
      : handoff(request, pending);
}
