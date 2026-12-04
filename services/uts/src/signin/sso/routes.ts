import { UTS_SSO_CALLBACK_PATH, UTS_SSO_START_PATH } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { jsonResponse } from '../../responses';
import {
  type SignInMethods,
  beginFlow,
  cancelledFlowPage,
  finishFlow,
  readForm,
  returnPathOf,
} from '../flows';
import { handleGuidedCallback } from '../guided-routes';
import { isSameOriginPost } from '../requests';
import { messagePage, unavailablePage } from '../pages';
import { logMisconfigured } from '../providers/config';
import { normalizeEmail, workosAuthorizationUrl, workosIdentity } from '../providers/exchange';

const IdpConnectionId = z.string().trim().min(1).max(255);

/**
 * WorkOS SSO (design 5.1, 5.2, 5.8).
 *
 * * `POST /signin/sso/start` takes the user's address from the sign-in page. Its domain must be a
 *   verified domain of an org with exactly one active connection; the flow records that
 *   connection, and the user goes to WorkOS with `connection` set, so WorkOS signs in through the
 *   org's identity provider only.
 * * `GET /signin/sso/start` starts a fresh flow from an IdP tile. WorkOS appends `connection_id`;
 *   it selects an active connection of an org with a verified domain, never an assertion.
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
  const redirectUri = `${methods.config.endpoints.issuer}${UTS_SSO_CALLBACK_PATH}`;

  if (pathname === UTS_SSO_START_PATH) {
    const authorizationUrl = ({ state }: { state: string }, connection: string | null) =>
      connection === null ? null : workosAuthorizationUrl(sso, redirectUri, state, connection);

    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      const connection = IdpConnectionId.safeParse(params.get('connection_id'));
      if (!connection.success) {
        return messagePage(
          'Sign in to Kilo',
          'Start sign-in from your application or the company sign-in page.',
          400,
          null
        );
      }
      return await beginFlow(
        request,
        methods,
        'workos',
        {
          returnTo: returnPathOf(params.get('return_to')),
          intent: null,
          gatePass: null,
          ssoDomain: null,
          ssoConnectionId: connection.data,
          answer: 'redirect',
        },
        authorizationUrl
      );
    }
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' });
    }
    if (!isSameOriginPost(request)) return jsonResponse({ error: 'forbidden_origin' }, 403);
    const form = await readForm(request);
    const returnTo = returnPathOf(form?.get('return_to') ?? null);
    const email = normalizeEmail(form?.get('email'));
    if (form === null || email === null) {
      return messagePage('Sign in to Kilo', 'Enter your work email address.', 400, returnTo);
    }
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
      authorizationUrl
    );
  }

  if (request.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  }
  const params = new URL(request.url).searchParams;
  if (methods.guided !== undefined) {
    const guided = await handleGuidedCallback(
      request,
      methods,
      'workos',
      sso.clientId,
      params,
      code => workosIdentity(sso.endpoints.token, sso.clientId, sso.apiKey, code),
      new URL(sso.endpoints.token).origin
    );
    if (guided !== null) return guided;
  }
  const code = params.get('code');
  if (params.get('error') !== null || code === null) {
    return await cancelledFlowPage(params.get('state'), 'The single sign-on was not completed.');
  }
  return await finishFlow(request, methods, 'workos', params.get('state'), () =>
    workosIdentity(sso.endpoints.token, sso.clientId, sso.apiKey, code)
  );
}
