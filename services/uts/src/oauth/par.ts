import { UTS_PAR_EXPIRES_IN_SECONDS, firstPartyClient } from '@kilocode/uts-contracts';
import { authenticateWebClient } from '../bff/client-auth';
import { webClientUnavailable } from '../bff/responses';
import { jsonResponse } from '../responses';
import { type AuthorizeDeps, validatePushedAuthorization } from './authorize';
import { failureResponse, oauthError } from './errors';
import { readForm } from './params';
import { MAX_PUSHED_PARAMS_LENGTH, sealPushedRequest } from './pushed-request';
import { multipleClientAuthentication, publicClientAuthRefusal } from './token-endpoint';

/**
 * POST /par: the pushed authorization request endpoint (RFC 9126). The client sends the
 * parameters of an authorization request in a form body and authenticates as it would at the token
 * endpoint: `kilo-web` by its `private_key_jwt` assertion, every public client by `client_id`
 * alone. The request passes every check `/authorize` makes before its hand-off, and the answer is
 * a `request_uri` that `/authorize` accepts once, beside the same `client_id`, for
 * `UTS_PAR_EXPIRES_IN_SECONDS` (src/oauth/pushed-request.ts).
 */

/** The client authentication parameters, which are not part of the pushed request. */
const CLIENT_AUTH_PARAMS = ['client_assertion', 'client_assertion_type'] as const;

const clientAuthFailed = () => oauthError('invalid_client', 400, 'client authentication failed');

export async function handlePushedAuthorization(
  request: Request,
  deps: AuthorizeDeps,
  sealKey: Uint8Array
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  if (new URL(request.url).search !== '') {
    return oauthError('invalid_request', 400, 'send the parameters in the form body');
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const { params } = form;

  // RFC 9126 section 2: the client authenticates as at the token endpoint.
  try {
    const auth = await authenticateWebClient(
      params,
      await deps.web.keys(),
      deps.config.endpoints.issuer,
      Math.floor(Date.now() / 1000)
    );
    if (auth.status === 'absent') {
      const refusal = publicClientAuthRefusal(request, params);
      if (refusal !== null) return refusal;
      const clientId = params.one('client_id');
      if (
        clientId.status === 'present' &&
        firstPartyClient(clientId.value)?.kind === 'confidential_web'
      ) {
        return clientAuthFailed();
      }
    } else {
      // The assertion is the one client authentication method (RFC 7521 section 4.2.1).
      const authorization = request.headers.get('Authorization');
      if (authorization !== null || params.all('client_secret').length > 0) {
        return multipleClientAuthentication(authorization);
      }
      if (auth.status === 'unavailable') return webClientUnavailable();
      if (auth.status === 'refused') return clientAuthFailed();
      const assertion = auth.assertion;
      if (!(await deps.grants(grants => grants.consumeJti(assertion)))) return clientAuthFailed();
    }
  } catch (error) {
    return failureResponse(error, 'par');
  }

  // RFC 9126 section 2.1: a pushed request never refers to another one.
  if (params.all('request_uri').length > 0) {
    return oauthError('invalid_request', 400, 'request_uri is not allowed in a pushed request');
  }
  const pushed = new URLSearchParams(form.searchParams);
  for (const name of CLIENT_AUTH_PARAMS) pushed.delete(name);
  if (pushed.toString().length > MAX_PUSHED_PARAMS_LENGTH) {
    return oauthError('invalid_request', 400, 'the pushed request is too large');
  }
  return await validatePushedAuthorization(request, pushed, deps, async clientId =>
    jsonResponse(
      {
        request_uri: await sealPushedRequest(sealKey, clientId, pushed, Date.now()),
        expires_in: UTS_PAR_EXPIRES_IN_SECONDS,
      },
      201
    )
  );
}
