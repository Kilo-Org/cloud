import {
  UTS_LINK_HANDOFF_PARAM,
  UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH,
  UTS_OPENAI_WEB_CONNECT_CALLBACK_PARAMS,
  UtsOAuthProviderSchema,
  isUtsOpenAiWebConnectState,
  utsAppReturnPath,
  utsProviderCallbackPath,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { jsonResponse } from '../../responses';
import {
  type SignInMethods,
  beginFlow,
  finishFlow,
  readForm,
  refusalPage,
  returnPathOf,
} from '../flows';
import { appOriginOf, appSignInHref, messagePage, unavailablePage } from '../pages';
import { readMailboxProof } from '../email/recovery';
import { requiresReauthentication } from '../reauthentication';
import { logMisconfigured } from './config';
import { authorizationUrl, providerIdentity } from './exchange';
import { provesReauthentication, specWithEndpoints } from './specs';

/**
 * `GET /signin/oauth/<provider>/start` and the provider's callback (design 5.1). A provider that is
 * not configured is not served (404); a misconfigured one answers 500; one whose secret STS cannot
 * deliver now answers 503 with `Retry-After`.
 *
 * The callback is a GET with `code` and `state`, except for Apple, whose `form_post` callback is a
 * cross-site POST; the state and the binder protect it, so it needs no `Origin` check.
 */
const PROVIDER_PATH = /^\/signin\/oauth\/([a-z]+)\/(start|callback)$/;

export async function handleProviderRequest(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  const match = PROVIDER_PATH.exec(pathname);
  if (match === null) return null;
  const provider = UtsOAuthProviderSchema.safeParse(match[1]);
  if (!provider.success) return null;
  if (provider.data === 'openai' && match[2] === 'callback') {
    const relayed = relayOpenAiWebConnectCallback(request, methods.config.environment);
    if (relayed !== null) return relayed;
  }
  const settings = methods.settings.providers[provider.data];
  if (settings.status === 'off') return null;
  if (settings.status === 'unavailable') {
    const providerSpec = specWithEndpoints(provider.data, null);
    const formPostCallback =
      match[2] === 'callback' &&
      providerSpec.protocol === 'oidc' &&
      providerSpec.responseMode === 'form_post';
    if (request.method === 'GET' && !formPostCallback) {
      const url = new URL(request.url);
      return unavailablePage(
        true,
        `${url.pathname}${url.search}`,
        null,
        appSignInHref(methods.config.environment)
      );
    }
    return unavailablePage(true, null, null, appSignInHref(methods.config.environment));
  }
  if (settings.status === 'misconfigured') {
    logMisconfigured(provider.data, settings.missing);
    return messagePage(
      'Sign in to Kilo',
      'This sign-in method is not available.',
      500,
      appSignInHref(methods.config.environment)
    );
  }
  const { spec, credentials } = settings;
  const redirectUri = `${methods.config.endpoints.issuer}${utsProviderCallbackPath(provider.data)}`;

  if (match[2] === 'start') {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    }
    // A start stores a flow and spends the network's start window, so only a top-level navigation
    // may run one: an image, script or frame load and a prefetch never start a sign-in.
    // Cross-site navigations stay allowed (an `/authorize` hint redirect, an app link).
    if (!isDocumentNavigation(request)) return jsonResponse({ error: 'forbidden' }, 403);
    const params = new URL(request.url).searchParams;
    const returnTo = returnPathOf(params.get('return_to'));
    // An email address proved for this request is the new authentication: the provider then only
    // names the account.
    const reauthenticate =
      params.get('intent') !== 'link' &&
      requiresReauthentication(returnTo) &&
      (methods.email.status !== 'on' ||
        (await readMailboxProof(request, methods.email.hashKey, returnTo)) === null);
    // The sign-in page does not offer such a provider here; a direct start gets the way back to it.
    if (reauthenticate && !provesReauthentication(spec))
      return refusalPage('reauthentication_required', returnTo);
    return await beginFlow(
      request,
      methods,
      provider.data,
      {
        returnTo,
        webReturnPath:
          params.get('return_to') === null ? null : utsAppReturnPath(params.get('return_to') ?? ''),
        intent: params.get('intent'),
        gatePass: params.get('gate_pass'),
        handoff: params.get(UTS_LINK_HANDOFF_PARAM),
        ssoDomain: null,
        answer: 'redirect',
      },
      values => authorizationUrl(spec, credentials.clientId, redirectUri, values, reauthenticate)
    );
  }

  const formPost = spec.protocol === 'oidc' && spec.responseMode === 'form_post';
  const expected = formPost ? 'POST' : 'GET';
  if (request.method !== expected) {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: expected });
  }
  const params = formPost ? await readForm(request) : new URL(request.url).searchParams;
  if (params === null)
    return refusalPage('invalid_state', null, null, appSignInHref(methods.config.environment));
  const code = params.get('code');
  if (params.get('error') !== null || code === null) {
    // The user cancelled at the provider, or the provider refused. Routing through finishFlow
    // verifies the state and binder, clears the binder cookie, and answers a Back link to the
    // flow's stored return path (or a fresh sign-in), like the SSO callback.
    return await finishFlow(request, methods, provider.data, params.get('state'), null);
  }
  return await finishFlow(request, methods, provider.data, params.get('state'), secrets =>
    providerIdentity(spec, credentials, { code, redirectUri, ...secrets })
  );
}

/**
 * Forwards OpenAI's callback for Web's standalone ChatGPT BYOK connect flow (`state` tagged with
 * `UTS_OPENAI_WEB_CONNECT_STATE_PREFIX`) from UTS's registered callback URL to Web's hardcoded
 * `/auth/openai/callback` on the environment's Web origin. Web still enforces its `__Host-` binder
 * cookie, linking session, live browser session, PKCE verifier, and OIDC nonce before exchanging
 * the code.
 */
function relayOpenAiWebConnectCallback(
  request: Request,
  environment: UtsEnvironment
): Response | null {
  if (request.method !== 'GET') return null;
  const incoming = new URL(request.url).searchParams;
  const state = incoming.get('state');
  if (!isUtsOpenAiWebConnectState(state)) return null;
  for (const name of UTS_OPENAI_WEB_CONNECT_CALLBACK_PARAMS) {
    if (incoming.getAll(name).length > 1) return null;
  }
  if (incoming.get('code') === null && incoming.get('error') === null) return null;
  const appOrigin = appOriginOf(environment);
  if (appOrigin === null) return null;
  const target = new URL(UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH, appOrigin);
  for (const name of UTS_OPENAI_WEB_CONNECT_CALLBACK_PARAMS) {
    const value = incoming.get(name);
    if (value !== null) target.searchParams.set(name, value);
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

/** True unless the browser marked the request as a subresource load or a prefetch. */
function isDocumentNavigation(request: Request): boolean {
  const headers = request.headers;
  const mode = headers.get('Sec-Fetch-Mode');
  const dest = headers.get('Sec-Fetch-Dest');
  if (mode !== null && mode !== 'navigate') return false;
  if (dest !== null && dest !== 'document') return false;
  const purpose = headers.get('Sec-Purpose') ?? headers.get('Purpose');
  return purpose === null || !purpose.toLowerCase().includes('prefetch');
}
