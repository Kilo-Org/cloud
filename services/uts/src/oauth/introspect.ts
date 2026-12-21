import { type IntrospectionResponse, UTS_INTROSPECT_PATH } from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import type { GrantsAccess } from '../grants/store';
import { jsonResponse } from '../responses';
import { anonymousWriteRetryAfter } from '../signin/limits';
import { requestNetwork } from '../signin/network';
import { grantIdOfFirstPartyRefreshToken, sha256 } from '../token/credentials';
import { requestFirstPartyClient } from './clients';
import { failureResponse, oauthError, temporarilyUnavailable } from './errors';
import { readForm } from './params';
import type { DpopNonceRead } from './dpop-nonce';
import { firstPartyProof, replayedDpopProof } from './proof';
import { publicClientAuthRefusal } from './token-endpoint';

/**
 * POST /introspect (RFC 7662): the synchronous liveness answer for first-party refresh
 * credentials (design 5.4). Per RFC 7662 section 2.1, every caller must authorize its request:
 * first-party clients prove their device key with a single-use DPoP proof for this endpoint that
 * matches the grant's bound key. Third-party public clients (`none` auth) are refused with
 * `unauthorized_client`. Every client is public and names itself by `client_id` alone: HTTP Basic,
 * a `client_secret`, a client assertion, or two methods at once answer `invalid_client`
 * (`publicClientAuthRefusal`). The DPoP proof authenticates the caller before any token is read,
 * so an unauthenticated caller never learns `{ active: false }` for any token shape. For an
 * authenticated caller, an access token, like any unknown, expired, revoked or foreign token,
 * answers `{ active: false }`: services verify access tokens locally (design 7).
 */

export type IntrospectDeps = {
  config: UtsConfig;
  grants: GrantsAccess;
  /** The request's DPoP server-nonce handling (src/oauth/dpop-nonce.ts); absent turns it off. */
  dpopNonce?: DpopNonceRead;
};

const INACTIVE: IntrospectionResponse = { active: false };

function answer(body: IntrospectionResponse): Response {
  return jsonResponse(body, 200, { Pragma: 'no-cache' });
}

export async function handleIntrospect(request: Request, deps: IntrospectDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const refused = publicClientAuthRefusal(request, form.params);
  if (refused !== null) return refused;
  const client = requestFirstPartyClient(form.params);
  if (client instanceof Response) return client;
  const token = form.params.one('token');
  if (token.status !== 'present') {
    return oauthError('invalid_request', 400, 'token is required once');
  }

  const retryAfter = anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'token_introspect');
  if (retryAfter !== null) {
    return oauthError('temporarily_unavailable', 429, undefined, {
      'Retry-After': String(retryAfter),
    });
  }

  const proof = await firstPartyProof(
    request,
    `${deps.config.endpoints.issuer}${UTS_INTROSPECT_PATH}`,
    deps.dpopNonce
  );
  if (proof instanceof Response) return proof;
  if (grantIdOfFirstPartyRefreshToken(token.value) === null) {
    return answer(INACTIVE);
  }

  try {
    const result = await deps.grants(async grants =>
      grants.introspect({ tokenHash: await sha256(token.value), clientId: client.clientId, proof })
    );
    if (result.outcome !== 'active') {
      if (result.outcome === 'temporarily_unavailable') return temporarilyUnavailable();
      return result.outcome === 'dpop_replay' ? replayedDpopProof() : answer(INACTIVE);
    }
    return answer({
      active: true,
      token_type: 'refresh_token',
      client_id: client.clientId,
      sub: result.subjectId,
      scope: result.scopes.join(' '),
      iat: Math.floor(result.issuedAt.getTime() / 1000),
      exp: Math.floor(result.expiresAt.getTime() / 1000),
      iss: deps.config.endpoints.issuer,
      sid: result.grantId,
    });
  } catch (error) {
    return failureResponse(error, 'introspect');
  }
}
