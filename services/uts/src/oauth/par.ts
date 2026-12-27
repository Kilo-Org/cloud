import {
  UTS_PAR_EXPIRES_IN_SECONDS,
  UTS_PAR_PATH,
  firstPartyClient,
} from '@kilocode/uts-contracts';
import { DPOP_REPLAY_LIFETIME_SECONDS } from '@kilocode/verify';
import { authenticateWebClient } from '../bff/client-auth';
import { webClientUnavailable } from '../bff/responses';
import { jsonResponse } from '../responses';
import { requestNetwork } from '../signin/network';
import { base64url } from '../token/credentials';
import { type AuthorizeDeps, validatePushedAuthorization } from './authorize';
import { verifyDpopProof } from './dpop';
import { issueDpopNonce } from './dpop-nonce';
import { failureResponse, invalidDpopProof, oauthError, temporarilyUnavailable } from './errors';
import { readForm } from './params';
import {
  MAX_PUSHED_PARAMS_LENGTH,
  pushedRequestWriteRetryAfter,
  storePushedRequestUri,
} from './pushed-request';
import {
  clientAttestationRefusal,
  mixedClientAttestation,
  multipleClientAuthentication,
  publicClientAuthRefusal,
} from './token-endpoint';

/**
 * POST /par: the pushed authorization request endpoint (RFC 9126). The client sends the
 * parameters of an authorization request in a form body and authenticates as it would at the token
 * endpoint: `kilo-web` by `private_key_jwt`, public clients by `client_id` or
 * `attest_jwt_client_auth`. First-party clients may also bind a DPoP key via the HTTP `DPoP`
 * header (RFC 9449 section 10.1) in place of or alongside `dpop_jkt`. The validated request is
 * stored server-side and answered with a short opaque one-time `request_uri` valid for
 * `UTS_PAR_EXPIRES_IN_SECONDS` (src/oauth/pushed-request.ts).
 */

/** The client authentication parameters, which are not part of the pushed request. */
const CLIENT_AUTH_PARAMS = ['client_assertion', 'client_assertion_type'] as const;

const clientAuthFailed = () => oauthError('invalid_client', 400, 'client authentication failed');

export async function handlePushedAuthorization(
  request: Request,
  deps: AuthorizeDeps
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

  const mixed = mixedClientAttestation(request, params);
  if (mixed !== null) return mixed;

  let authenticatedWeb = false;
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
      authenticatedWeb = true;
    }
  } catch (error) {
    return failureResponse(error, 'par');
  }

  // Charge the per-network push budget before unauthenticated DPoP JWK verification, client
  // attestation verification, or authorization-parameter validation.
  if (!authenticatedWeb) {
    const retryAfter = pushedRequestWriteRetryAfter(requestNetwork(request).clientIp, Date.now());
    if (retryAfter !== null) {
      return oauthError(
        'temporarily_unavailable',
        429,
        'too many pushed requests from this network',
        {
          'Retry-After': String(retryAfter),
        }
      );
    }
  }

  // RFC 9126 section 2.1: a pushed request never refers to another one.
  if (params.all('request_uri').length > 0) {
    return oauthError('invalid_request', 400, 'request_uri is not allowed in a pushed request');
  }
  const pushed = new URLSearchParams(form.searchParams);
  for (const name of CLIENT_AUTH_PARAMS) pushed.delete(name);

  // RFC 9449 section 10.1: optional `DPoP` header binds `dpop_jkt` for first-party public clients.
  let dpopProofToConsume: { jkt: Uint8Array; jti: string; expiresAt: Date } | null = null;
  if (request.headers.get('DPoP') !== null) {
    const rawClientId = params.one('client_id');
    const firstParty =
      rawClientId.status === 'present' ? firstPartyClient(rawClientId.value) : null;
    if (authenticatedWeb || firstParty === null || firstParty.kind === 'confidential_web') {
      return invalidDpopProof(
        'DPoP header on /par is only supported for first-party public clients'
      );
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const nonceState =
      deps.dpopNonce === undefined ? { status: 'off' as const } : await deps.dpopNonce();
    if (nonceState.status === 'unavailable') return temporarilyUnavailable();
    const checked = await verifyDpopProof(
      request,
      'POST',
      `${deps.config.endpoints.issuer}${UTS_PAR_PATH}`,
      nowSeconds,
      nonceState.status === 'on' ? nonceState : undefined
    );
    if (checked.status === 'use_dpop_nonce' && nonceState.status === 'on') {
      return oauthError('use_dpop_nonce', 400, 'DPoP proof requires a fresh server nonce', {
        'DPoP-Nonce': await issueDpopNonce(nonceState, nowSeconds),
      });
    }
    if (checked.status !== 'valid') {
      return invalidDpopProof(checked.status === 'invalid' ? checked.reason : 'DPoP proof invalid');
    }
    const headerJkt = base64url(checked.proof.jkt);
    const bodyJkt = params.one('dpop_jkt');
    if (bodyJkt.status === 'repeated') {
      return oauthError('invalid_request', 400, 'dpop_jkt must not repeat');
    }
    if (bodyJkt.status === 'present' && bodyJkt.value !== headerJkt) {
      return invalidDpopProof('DPoP proof key does not match dpop_jkt');
    }
    if (bodyJkt.status === 'absent') {
      pushed.set('dpop_jkt', headerJkt);
    }
    dpopProofToConsume = {
      jkt: checked.proof.jkt,
      jti: checked.proof.jti,
      expiresAt: new Date(
        (Math.max(checked.proof.iat, nowSeconds) + DPOP_REPLAY_LIFETIME_SECONDS) * 1000
      ),
    };
  }

  const tooLarge = () => oauthError('invalid_request', 400, 'the pushed request is too large');
  // An ID Token is longer than the stored request may be; its short sealed form is counted below.
  const counted = new URLSearchParams(pushed);
  counted.delete('id_token_hint');
  if (counted.toString().length > MAX_PUSHED_PARAMS_LENGTH) return tooLarge();

  return await validatePushedAuthorization(request, pushed, deps, async (clientId, sealedHint) => {
    if (sealedHint === null) pushed.delete('id_token_hint');
    else pushed.set('id_token_hint', sealedHint);
    if (pushed.toString().length > MAX_PUSHED_PARAMS_LENGTH) return tooLarge();
    const nowMs = Date.now();
    if (!authenticatedWeb) {
      const attestationRefused = await clientAttestationRefusal(
        request,
        params,
        deps.config.endpoints.issuer,
        deps.clientAttesters,
        {
          grants: deps.grants,
          ...(deps.dpopNonce !== undefined ? { dpopNonce: deps.dpopNonce } : {}),
          endpoint: 'par',
        }
      );
      if (attestationRefused !== null) return attestationRefused;
    }
    try {
      const stored = await storePushedRequestUri(
        deps.grants,
        clientId,
        pushed,
        nowMs,
        dpopProofToConsume ?? undefined
      );
      if (stored.status === 'dpop_replayed') {
        return invalidDpopProof('DPoP proof was already used');
      }
      return jsonResponse(
        {
          request_uri: stored.requestUri,
          expires_in: UTS_PAR_EXPIRES_IN_SECONDS,
        },
        201
      );
    } catch (error) {
      return failureResponse(error, 'par');
    }
  });
}
