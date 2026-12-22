import {
  UTS_END_SESSION_PATH,
  firstPartyClient,
  isPreregisteredThirdPartyClientId,
} from '@kilocode/uts-contracts';
import type { AccessTokenKeys } from '../account/bearer';
import type { UtsConfig } from '../env';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import { requestNetwork } from '../signin/network';
import { ipv6LoopbackRedirectPage, logoutConfirmPage, messagePage } from '../signin/pages';
import { isSameOriginPost } from '../signin/requests';
import { endSessionCookie, sessionCookieValue } from '../signin/session';
import type { SignInAccess } from '../signin/store';
import type { ThirdPartyClients } from '../third-party/clients';
import {
  isAllowedThirdPartyRedirect,
  matchesRegisteredThirdPartyRedirect,
} from '../third-party/metadata';
import { base64url, sha256 } from '../token/credentials';
import type { LogoutTokenSignerAccess } from '../token/mint';
import type { BackchannelLogoutTarget } from './backchannel-logout-dispatch';
import {
  type BackchannelLogoutOutboxAccess,
  sweepBackchannelLogouts,
} from './backchannel-logout-outbox';
import {
  identifyClient,
  isPreregisteredThirdPartyRedirect,
  isRegisteredRedirect,
  isRegisteredWebRedirect,
} from './clients';
import { classifyFailure } from './errors';
import { verifyIdTokenHint } from './id-token-hint';
import { type Params, paramsOf, readForm } from './params';

/**
 * GET or POST /logout, the end-session endpoint of OIDC RP-Initiated Logout 1.0. A relying party
 * sends the browser here with `id_token_hint`, `client_id`, `post_logout_redirect_uri` and
 * `state` (section 2), as query parameters or as a form post (section 3).
 *
 * The return is checked before anything else and fails closed: `post_logout_redirect_uri` needs a
 * client, named by `client_id` or by the `aud` of a verified `id_token_hint` (both must agree when
 * both are sent; a hint under a retired signer key cannot be verified and counts as absent), and
 * must be one of the `post_logout_redirect_uris` a third-party client's document names (its
 * `redirect_uris` when it names none), or of another client's redirect URIs, checked exactly as
 * the authorization endpoint checks `redirect_uri`. Any other value is refused with a page and
 * never followed, so the endpoint is no open redirector.
 *
 * A cross-site request never ends a session by itself (section 2: the OP asks the user): a GET
 * with the issuer session cookie shows a confirmation page whose same-origin form posts a binding
 * of that cookie, and only that post ends the session, so no other site can sign the user out. A
 * cross-site form post does not carry the `SameSite=Lax` cookie, so it is answered with a 303 to
 * the same request as a GET, which does. Without a session there is nothing to end: a
 * first-party or pre-registered client's return is followed at once, but a discovered (Client ID
 * Metadata Document) client's is not, since anyone can publish such a document with any HTTPS
 * redirect URI and a redirect without user interaction would make the issuer origin an open
 * redirector; the signed-out page is shown instead. The end is the issuer's own sign-out
 * (`endSession`): the browser session row is revoked, its feed entries published, and the cookie
 * cleared; the user then lands on `post_logout_redirect_uri` with `state` (after confirming on the
 * issuer's own page), or on a signed-out page.
 */

export type EndSessionDeps = {
  config: UtsConfig;
  /** The signer key set the `id_token_hint` signature is checked under. */
  keys: AccessTokenKeys;
  clients: ThirdPartyClients;
  signInStore: SignInAccess;
  publish: FeedPublish;
  /** Optional Logout Token signer + waitUntil hook for OIDC Back-Channel Logout 1.0 delivery. */
  signLogoutToken?: LogoutTokenSignerAccess;
  backchannelOutbox?: BackchannelLogoutOutboxAccess;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetchImpl?: typeof fetch;
};

/** The longest `state` UTS carries back, as at the authorization endpoint. */
const MAX_STATE_LENGTH = 1024;

const SINGLE_PARAMS = [
  'id_token_hint',
  'client_id',
  'post_logout_redirect_uri',
  'state',
  'logout_binding',
] as const;

/** A request whose return, when it names one, is registered for its client. */
type CheckedLogout = {
  clientId: string | null;
  postLogoutRedirectUri: string | null;
  state: string | null;
};

const TITLE = 'Sign out of Kilo';

/** A refused end-session request: a page, never a redirect, with the plain sign-out to retry. */
function refusal(message: string, status = 400): Response {
  return messagePage(TITLE, message, status, UTS_END_SESSION_PATH);
}

function retryLater(status: 503 | 429, retryAfterSeconds: number): Response {
  const message =
    status === 429
      ? 'Too many requests. Try again in a moment.'
      : 'Signing out is not available right now. Try again in a moment.';
  const response = messagePage(TITLE, message, status, null);
  response.headers.set('Retry-After', String(retryAfterSeconds));
  return response;
}

/**
 * Whether `clientId` registered `uri` as a return: the web client's per-environment list, a
 * first-party client's redirect rule, or a third-party client's Client ID Metadata Document
 * (`post_logout_redirect_uris`, else `redirect_uris`; a pre-registered id takes its loopback
 * callback only). A client that cannot be resolved now is a retryable page.
 */
async function registeredReturn(
  request: Request,
  clientId: string,
  uri: string,
  deps: EndSessionDeps
): Promise<boolean | Response> {
  const web = firstPartyClient(clientId);
  if (web?.kind === 'confidential_web') {
    return isRegisteredWebRedirect(web, deps.config.environment, uri);
  }
  const identity = identifyClient(clientId);
  if (identity.kind === 'unknown') return false;
  if (identity.kind === 'first_party') {
    return isRegisteredRedirect(identity.client, uri, deps.config);
  }
  const resolved = await deps.clients(clientId, requestNetwork(request).clientIp);
  switch (resolved.kind) {
    case 'unavailable':
      return retryLater(503, resolved.retryAfterSeconds);
    case 'rate_limited':
      return retryLater(429, resolved.retryAfterSeconds);
    case 'refused':
      return false;
    case 'client':
      if (isPreregisteredThirdPartyClientId(clientId)) {
        return isPreregisteredThirdPartyRedirect(uri);
      }
      // OIDC RP-Initiated Logout 1.0 §2: declared `post_logout_redirect_uris` require an exact
      // registered match (including port on loopback URIs). When omitted, fall back to the
      // client's `redirect_uris` matcher for backwards compatibility.
      return resolved.client.postLogoutRedirectUris !== undefined
        ? isAllowedThirdPartyRedirect(uri) && resolved.client.postLogoutRedirectUris.includes(uri)
        : matchesRegisteredThirdPartyRedirect(resolved.client.redirectUris, uri);
  }
}

/** The request's parameters checked as the module comment says, or the refusal page. */
async function checkLogout(
  request: Request,
  params: Params,
  deps: EndSessionDeps
): Promise<CheckedLogout | Response> {
  for (const name of SINGLE_PARAMS) {
    if (params.one(name).status === 'repeated') {
      return refusal(`${name} must appear at most once.`);
    }
  }
  const value = (name: (typeof SINGLE_PARAMS)[number]): string | null => {
    const param = params.one(name);
    return param.status === 'present' ? param.value : null;
  };
  const state = value('state');
  if (state !== null && state.length > MAX_STATE_LENGTH) {
    return refusal(`state must hold at most ${MAX_STATE_LENGTH} characters.`);
  }
  let clientId = value('client_id');
  const hint = value('id_token_hint');
  if (hint !== null) {
    const verified = await verifyIdTokenHint(hint, deps.config, deps.keys);
    if (verified.status === 'unavailable') return retryLater(503, 2);
    if (verified.status === 'invalid')
      return refusal('id_token_hint is not an ID Token from Kilo.');
    if (verified.status === 'valid') {
      if (clientId !== null && clientId !== verified.clientId) {
        return refusal('client_id does not match id_token_hint.');
      }
      clientId = verified.clientId;
    }
  }
  const postLogoutRedirectUri = value('post_logout_redirect_uri');
  if (postLogoutRedirectUri === null) return { clientId, postLogoutRedirectUri: null, state: null };
  if (clientId === null) {
    return refusal('post_logout_redirect_uri needs client_id or id_token_hint.');
  }
  const registered = await registeredReturn(request, clientId, postLogoutRedirectUri, deps);
  if (registered instanceof Response) return registered;
  if (!registered) return refusal('post_logout_redirect_uri is not registered for this app.');
  return { clientId, postLogoutRedirectUri, state };
}

/**
 * Where the browser goes once no session is left: the registered return with `state`, or the
 * signed-out page. A form post's answer to `http://[::1]` is a bounce page, since CSP
 * `form-action` cannot name an IPv6 literal.
 */
function finish(request: Request, checked: CheckedLogout, setCookie: string | null): Response {
  let response: Response;
  if (checked.postLogoutRedirectUri === null) {
    response = messagePage(
      'Signed out',
      'You are signed out of Kilo. You can close this page.',
      200,
      null
    );
  } else {
    const location = new URL(checked.postLogoutRedirectUri);
    if (checked.state !== null) location.searchParams.set('state', checked.state);
    response =
      request.method === 'POST' && location.protocol === 'http:' && location.hostname === '[::1]'
        ? ipv6LoopbackRedirectPage(location)
        : new Response(null, {
            status: 303,
            headers: {
              Location: location.toString(),
              'Cache-Control': 'no-store',
              'Referrer-Policy': 'no-referrer',
            },
          });
  }
  if (setCookie !== null) response.headers.append('Set-Cookie', setCookie);
  return response;
}

/** The checked request as a same-origin GET of the end-session endpoint. */
function asGet(request: Request, checked: CheckedLogout): Response {
  const location = new URL(UTS_END_SESSION_PATH, request.url);
  for (const [name, value] of [
    ['client_id', checked.clientId],
    ['post_logout_redirect_uri', checked.postLogoutRedirectUri],
    ['state', checked.state],
  ] as const) {
    if (value !== null) location.searchParams.set(name, value);
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: location.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleEndSession(request: Request, deps: EndSessionDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') {
    const response = refusal('This page takes GET or POST.', 405);
    response.headers.set('Allow', 'GET, HEAD, POST');
    return response;
  }
  let params: Params;
  if (request.method === 'POST') {
    const form = await readForm(request);
    if (form.status === 'invalid') return refusal('The sign-out request could not be read.');
    params = form.params;
  } else {
    params = paramsOf(new URL(request.url).searchParams);
  }
  const checked = await checkLogout(request, params, deps);
  if (checked instanceof Response) return checked;
  const cookie = sessionCookieValue(request);
  const confirmation = (binding: string, retry: boolean) =>
    logoutConfirmPage({ action: UTS_END_SESSION_PATH, binding, ...checked, retry });

  if (request.method === 'POST' && !isSameOriginPost(request)) return asGet(request, checked);
  if (cookie === null) {
    const discovered =
      checked.clientId !== null &&
      identifyClient(checked.clientId).kind === 'third_party' &&
      !isPreregisteredThirdPartyClientId(checked.clientId);
    return finish(
      request,
      discovered ? { ...checked, postLogoutRedirectUri: null } : checked,
      null
    );
  }
  // The proof a confirmation page was rendered for this browser session, without the cookie or
  // its store hash leaving the server.
  const binding = base64url(await sha256(`uts-logout:${cookie}`));
  if (request.method !== 'POST') return confirmation(binding, false);
  // A same-origin post ends the session only with the binding of the cookie it carries now: a
  // page rendered for another session (a sign-in in another tab since) asks again.
  const posted = params.one('logout_binding');
  if (posted.status !== 'present' || posted.value !== binding) {
    return confirmation(binding, false);
  }
  let entries: FeedEntry[] = [];
  let logoutTargets: BackchannelLogoutTarget[] = [];
  try {
    const hash = await sha256(cookie);
    const ended = await deps.signInStore(async store =>
      deps.signLogoutToken !== undefined && store.endSessionWithBackchannelLogouts !== undefined
        ? await store.endSessionWithBackchannelLogouts(deps.config.environment, hash)
        : {
            feedEntries: await store.endSession(deps.config.environment, hash),
            targets: [] as BackchannelLogoutTarget[],
          }
    );
    entries = ended.feedEntries;
    logoutTargets = ended.targets;
  } catch (error) {
    if (classifyFailure(error, 'end_session') === 'retryable') return confirmation(binding, true);
    return refusal('Signing out could not complete because of a server error.', 500);
  }
  // Trigger an immediate best-effort sweep scoped to the sessions just revoked in this transaction
  // so reachable RPs receive Logout Tokens right away (marking outbox rows `sent` to avoid
  // duplicate cron sends), while transient failures or Worker eviction are retried by the cron.
  if (
    deps.signLogoutToken !== undefined &&
    deps.backchannelOutbox !== undefined &&
    logoutTargets.length > 0
  ) {
    const sids = [...new Set(logoutTargets.map(target => target.sid))];
    const work = sweepBackchannelLogouts({
      outbox: deps.backchannelOutbox,
      config: deps.config,
      signLogoutToken: deps.signLogoutToken,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      sids,
      batchSize: sids.length,
      maxRounds: 1,
      prune: false,
    }).catch(error => {
      console.error(
        JSON.stringify({
          event: 'uts.op_backchannel_logout.kick_failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
    });
    if (deps.waitUntil !== undefined) deps.waitUntil(work);
    else await work;
  }
  try {
    if ((await deps.publish(entries)) === 'unpublished') return confirmation(binding, true);
  } catch (error) {
    if (classifyFailure(error, 'end_session') === 'retryable') return confirmation(binding, true);
    return refusal('Signing out could not complete because of a server error.', 500);
  }
  return finish(request, checked, endSessionCookie());
}
