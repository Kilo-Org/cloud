import { UTS_SSO_CALLBACK_PATH, UTS_SSO_START_PATH } from '@kilocode/uts-contracts';
import { jsonResponse } from '../../responses';
import {
  type SignInMethods,
  beginFlow,
  cancelledFlowPage,
  finishFlow,
  readForm,
  returnPathOf,
} from '../flows';
import { isSameOriginPost } from '../requests';
import { messagePage, unavailablePage } from '../pages';
import { type SsoConfig, logMisconfigured } from '../providers/config';
import { normalizeEmail, workosAuthorizationUrl, workosIdentity } from '../providers/exchange';

/**
 * The SSO start of `email`, from `POST /signin/sso/start` or from the sign-in page's one address
 * field (`POST /signin/email/start`): the flow records the org's one active connection, and the
 * answer is a page that navigates to WorkOS. The start counts its own anonymous write; the email
 * start's domain lookup counts in its own window, so one flow is one lookup and one start.
 */
export async function startSso(
  request: Request,
  methods: SignInMethods,
  sso: Extract<SsoConfig, { status: 'on' }>,
  form: URLSearchParams,
  email: string,
  returnTo: string
): Promise<Response> {
  const redirectUri = `${methods.config.endpoints.issuer}${UTS_SSO_CALLBACK_PATH}`;
  return await beginFlow(
    request,
    methods,
    'workos',
    {
      returnTo,
      intent: form.get('intent'),
      gatePass: form.get('gate_pass'),
      ssoDomain: email.split('@')[1],
      answer: 'page',
    },
    ({ state }, connection) =>
      connection === null ? null : workosAuthorizationUrl(sso, redirectUri, state, connection)
  );
}

/**
 * WorkOS SSO (design 5.1, 5.2, 5.8).
 *
 * * `POST /signin/sso/start` takes the user's address from the sign-in page's SSO form (the page
 *   without the email sign-in; with it, the email start dispatches here, src/signin/email/routes.ts).
 *   Its domain must be a verified domain of an org with exactly one active connection; the flow
 *   records that connection, and the user goes to WorkOS with `connection` set, so WorkOS signs in
 *   through the org's identity provider only.
 * * `GET /signin/sso/callback` buys the profile with the code and the API key; the identity store
 *   accepts it only when the profile names the flow's connection and its address lies in a domain
 *   that connection's org verified. SSO never links to an existing account by email.
 *
 * With the WorkOS client id set and no usable STS bundle, both routes answer 503 with `Retry-After`.
 */
export async function handleSsoRequest(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  if (pathname !== UTS_SSO_START_PATH && pathname !== UTS_SSO_CALLBACK_PATH) return null;
  const sso = methods.settings.sso;
  if (sso.status === 'off') return null;
  if (sso.status === 'unavailable') return unavailablePage(true);
  if (sso.status === 'misconfigured') {
    logMisconfigured('workos', sso.missing);
    return messagePage('Sign in to Kilo', 'Single sign-on is not available.', 500, null);
  }

  if (pathname === UTS_SSO_START_PATH) {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    }
    if (!isSameOriginPost(request)) return jsonResponse({ error: 'forbidden_origin' }, 403);
    const form = await readForm(request);
    const returnTo = returnPathOf(form?.get('return_to') ?? null);
    const email = normalizeEmail(form?.get('email'));
    if (form === null || email === null) {
      return messagePage('Sign in to Kilo', 'Enter your work email address.', 400, returnTo);
    }
    return await startSso(request, methods, sso, form, email, returnTo);
  }

  if (request.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  }
  const params = new URL(request.url).searchParams;
  const code = params.get('code');
  if (params.get('error') === 'access_denied') {
    return finishFlow(request, methods, 'workos', params.get('state'), null);
  }
  if (params.get('error') !== null || code === null) {
    return await cancelledFlowPage(params.get('state'), 'The single sign-on was not completed.');
  }
  return await finishFlow(request, methods, 'workos', params.get('state'), () =>
    workosIdentity(sso.endpoints.token, sso.clientId, sso.apiKey, code)
  );
}
