import {
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_DPOP_ALGORITHMS,
  UTS_TOKEN_PATH,
  WORKLOAD_OIDC_CLIENT_ID,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import type { IdentityStore } from '../db/client';
import { verifyDpopProof } from '../oauth/dpop';
import { type DpopNonceState, issueDpopNonce } from '../oauth/dpop-nonce';
import {
  RETRY_AFTER_SECONDS,
  invalidDpopProof,
  oauthError,
  temporarilyUnavailable,
} from '../oauth/errors';
import type { Params } from '../oauth/params';
import type { OAuthDeps } from '../oauth/routes';
import { jsonResponse } from '../responses';
import { orgMembershipOf } from '../sso-authority/ports';
import {
  type IsServiceAccountActive,
  type SignWorkloadInferenceToken,
  WORKLOAD_OIDC_AUDIENCE,
  type WorkloadOidcMintError,
  type WorkloadOidcMintResult,
  defaultWorkloadScopeForResources,
  exchangeWorkloadOidcToken,
  namesWorkloadInferenceTarget,
} from './endpoint';
import { exchangeClientCredentialsAssertion } from './client-credentials';
import { exchangeIdJagAssertion } from './id-jag';

export type WorkloadOidcStoreAccess = <Result>(
  work: (store: IdentityStore) => Promise<Result>
) => Promise<Result>;

export async function handleWorkloadOidcGrant(
  _request: Request,
  params: Params,
  deps: OAuthDeps,
  withStore: WorkloadOidcStoreAccess
): Promise<Response> {
  const subjectToken = params.one('subject_token');
  const subjectTokenType = params.one('subject_token_type');
  const serviceAccountId = params.one('service_account_id');
  const scope = params.one('scope');
  const expiresInRaw = params.one('expires_in');
  const requestedTokenType = params.one('requested_token_type');
  const audienceParam = params.one('audience');
  const resources = params.all('resource');

  // RFC 8693, section 2.1: this grant mints no delegation, so an actor token is refused.
  if (
    params.one('actor_token').status !== 'absent' ||
    params.one('actor_token_type').status !== 'absent'
  ) {
    return oauthError('invalid_request', 400, 'actor_token is not supported');
  }
  if (subjectToken.status !== 'present' || !subjectToken.value.trim()) {
    return oauthError('invalid_request', 400, 'subject_token is required');
  }
  if (subjectTokenType.status !== 'present') {
    return oauthError('invalid_request', 400, 'subject_token_type is required');
  }
  if (serviceAccountId.status !== 'present') {
    return oauthError('invalid_request', 400, 'service_account_id is required');
  }
  if (scope.status === 'repeated') {
    return oauthError('invalid_request', 400, 'scope must not be repeated');
  }
  if (expiresInRaw.status === 'repeated') {
    return oauthError('invalid_request', 400, 'expires_in must not be repeated');
  }
  if (
    requestedTokenType.status === 'repeated' ||
    (requestedTokenType.status === 'present' &&
      requestedTokenType.value !== UTS_ACCESS_TOKEN_TYPE_URN)
  ) {
    return oauthError('invalid_request', 400, 'requested_token_type must be an access token');
  }
  if (audienceParam.status === 'repeated') {
    return oauthError('invalid_target', 400, 'audience must not be repeated');
  }
  const gatewayOrigin = resourceOriginOf(deps.config.environment, WORKLOAD_OIDC_AUDIENCE);
  if (
    audienceParam.status === 'present' &&
    audienceParam.value !== WORKLOAD_OIDC_AUDIENCE &&
    audienceParam.value !== gatewayOrigin
  ) {
    return oauthError('invalid_target', 400, 'audience must name the AI gateway');
  }
  if (resources.length > 0 && !namesWorkloadInferenceTarget(resources, deps.config.environment)) {
    return oauthError('invalid_target', 400, 'resource must name the AI gateway inference target');
  }

  let expiresIn: number | undefined;
  if (expiresInRaw.status === 'present' && expiresInRaw.value.trim() !== '') {
    const parsed = Number(expiresInRaw.value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return oauthError('invalid_request', 400, 'expires_in must be a positive integer');
    }
    expiresIn = parsed;
  }

  const result = await withStore(store =>
    exchangeWorkloadOidcToken({
      store,
      utsIssuer: deps.config.endpoints.issuer,
      request: {
        subjectToken: subjectToken.value,
        subjectTokenType: subjectTokenType.value,
        serviceAccountId: serviceAccountId.value,
        scope: scope.status === 'present' ? scope.value : undefined,
        expiresIn,
      },
      isServiceAccountActive: serviceAccountStatus(deps),
      signInferenceToken: inferenceTokenSigner(deps),
    })
  );
  return mintResponse(result, { issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN });
}

/**
 * The RFC 7523 JWT bearer grant with an Identity Assertion JWT Authorization Grant (ID-JAG) as its
 * `assertion` (src/oidc-exchange/id-jag.ts). The client names itself with `client_id`, which the
 * ID-JAG's `client_id` claim must equal, and proves the ID-JAG's `cnf.jkt` key with a DPoP proof
 * for `POST` at the token endpoint. The answer is a plain access token response: no refresh token
 * and no `issued_token_type`.
 */
export async function handleIdJagGrant(
  request: Request,
  params: Params,
  deps: OAuthDeps,
  withStore: WorkloadOidcStoreAccess
): Promise<Response> {
  const assertion = params.one('assertion');
  const clientId = params.one('client_id');
  const scope = params.one('scope');
  const resources = params.all('resource');
  if (assertion.status !== 'present' || !assertion.value.trim()) {
    return oauthError('invalid_request', 400, 'assertion is required once');
  }
  if (clientId.status !== 'present' || !clientId.value) {
    return oauthError('invalid_request', 400, 'client_id is required once');
  }
  if (scope.status === 'repeated') {
    return oauthError('invalid_request', 400, 'scope must not be repeated');
  }
  if (
    resources.length > 0 &&
    defaultWorkloadScopeForResources(resources, deps.config.environment) === null
  ) {
    return oauthError(
      'invalid_target',
      400,
      'resource must name an allowed AI gateway or MCP target'
    );
  }
  const nonce: DpopNonceState =
    deps.dpopNonce === undefined ? { status: 'off' } : await deps.dpopNonce();
  if (nonce.status === 'unavailable') return temporarilyUnavailable();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const dpop = await verifyDpopProof(
    request,
    'POST',
    `${deps.config.endpoints.issuer}${UTS_TOKEN_PATH}`,
    nowSeconds,
    nonce.status === 'on' ? nonce : undefined
  );
  if (dpop.status === 'use_dpop_nonce') {
    const headers: Record<string, string> =
      nonce.status === 'on' ? { 'DPoP-Nonce': await issueDpopNonce(nonce, nowSeconds) } : {};
    return oauthError(
      'use_dpop_nonce',
      400,
      'the authorization server requires a DPoP nonce',
      headers
    );
  }

  const result = await withStore(store =>
    exchangeIdJagAssertion({
      store,
      utsIssuer: deps.config.endpoints.issuer,
      environment: deps.config.environment,
      request: {
        assertion: assertion.value,
        clientId: clientId.value,
        scope: scope.status === 'present' ? scope.value : undefined,
        resources,
        dpop,
      },
      isServiceAccountActive: serviceAccountStatus(deps),
      signInferenceToken: inferenceTokenSigner(deps),
    })
  );
  return mintResponse(result, {}, idJagChallenge());
}

/**
 * OAuth 2.0 Client Credentials grant (`grant_type=client_credentials`) authenticated with a
 * `private_key_jwt` assertion (RFC 7523, RFC 10070, MCP `oauth-client-credentials` / SEP-1046).
 * Shared secrets (`client_secret` / `Authorization: Basic`) are refused.
 */
export async function handleClientCredentialsGrant(
  request: Request,
  params: Params,
  deps: OAuthDeps,
  withStore: WorkloadOidcStoreAccess
): Promise<Response> {
  const authorizationHeader = request.headers.get('Authorization');
  if (authorizationHeader !== null || params.all('client_secret').length > 0) {
    const challenge = {
      'WWW-Authenticate': authorizationHeader?.trim().toLowerCase().startsWith('basic ')
        ? 'Basic realm="uts"'
        : 'Bearer realm="uts"',
    };
    return oauthError(
      'invalid_client',
      401,
      'client_credentials requires private_key_jwt assertion; shared secrets are not supported',
      challenge
    );
  }
  const clientAssertionType = params.one('client_assertion_type');
  const clientAssertion = params.one('client_assertion');
  const clientId = params.one('client_id');
  const scope = params.one('scope');
  const resources = params.all('resource');
  if (clientAssertionType.status !== 'present' || !clientAssertionType.value.trim()) {
    return oauthError('invalid_request', 400, 'client_assertion_type is required once');
  }
  if (clientAssertion.status !== 'present' || !clientAssertion.value.trim()) {
    return oauthError('invalid_request', 400, 'client_assertion is required once');
  }
  if (clientId.status === 'repeated') {
    return oauthError('invalid_request', 400, 'client_id must not be repeated');
  }
  if (scope.status === 'repeated') {
    return oauthError('invalid_request', 400, 'scope must not be repeated');
  }
  if (
    resources.length > 0 &&
    defaultWorkloadScopeForResources(resources, deps.config.environment) === null
  ) {
    return oauthError(
      'invalid_target',
      400,
      'resource must name an allowed AI gateway or MCP target'
    );
  }

  const result = await withStore(store =>
    exchangeClientCredentialsAssertion({
      store,
      utsIssuer: deps.config.endpoints.issuer,
      environment: deps.config.environment,
      request: {
        clientId: clientId.status === 'present' ? clientId.value : undefined,
        clientAssertionType: clientAssertionType.value,
        clientAssertion: clientAssertion.value,
        scope: scope.status === 'present' ? scope.value : undefined,
        resources,
      },
      isServiceAccountActive: serviceAccountStatus(deps),
      signInferenceToken: inferenceTokenSigner(deps),
    })
  );
  return mintResponse(result, {});
}

export function serviceAccountStatus(deps: OAuthDeps): IsServiceAccountActive {
  return async (orgId, botUserId) => {
    const membership = await orgMembershipOf(deps.ports.orgs, botUserId, orgId);
    if (membership.kind === 'unavailable') return { status: 'unavailable' };
    return {
      status: membership.kind === 'ok' ? 'active' : 'inactive',
      ...(membership.authorityVersion === undefined
        ? {}
        : { authorityVersion: membership.authorityVersion }),
    };
  };
}

/** The managed service account's inference token, which the gateway admits as `workload-oidc`. */
function inferenceTokenSigner(deps: OAuthDeps): SignWorkloadInferenceToken {
  return async claims => {
    const now = Math.floor(Date.now() / 1000);
    const grantId = crypto.randomUUID();
    const signed = await deps.sign(grantId, [
      {
        iss: deps.config.endpoints.issuer,
        env: deps.config.environment,
        sub: claims.sub,
        aud: claims.aud,
        org: claims.org,
        scope: claims.scope,
        iat: now,
        exp: now + claims.expiresInSeconds,
        jti: crypto.randomUUID(),
        client_id: WORKLOAD_OIDC_CLIENT_ID,
        ...(claims.sid !== undefined ? { sid: claims.sid } : {}),
        amr: ['oidc'],
      },
    ]);
    if (signed.status !== 'signed' || !signed.tokens[0]) {
      throw new Error('Failed to sign workload OIDC inference token');
    }
    return signed.tokens[0];
  };
}

function idJagChallenge(): string {
  return `DPoP realm="uts", error="invalid_client", algs="${UTS_DPOP_ALGORITHMS.join(' ')}"`;
}

function mintResponse(
  result: WorkloadOidcMintResult | WorkloadOidcMintError,
  extra: { issued_token_type?: string },
  challenge = 'Bearer realm="uts"'
): Response {
  if (!result.ok && result.error === 'invalid_dpop_proof') {
    return invalidDpopProof(result.description);
  }
  if (!result.ok) {
    const headers: Record<string, string> =
      result.status === 503
        ? { 'Retry-After': String(RETRY_AFTER_SECONDS) }
        : result.status === 401
          ? { 'WWW-Authenticate': challenge }
          : {};
    return oauthError(result.error, result.status, result.description, headers);
  }
  return jsonResponse(
    {
      access_token: result.accessToken,
      ...extra,
      token_type: 'Bearer',
      expires_in: result.expiresIn,
      scope: result.scope,
    },
    200,
    { Pragma: 'no-cache' }
  );
}
