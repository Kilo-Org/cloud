/**
 * Failure results and their HTTP shape (design 7, error responses). Bodies and headers name the
 * error class only; `reason` is for the caller's logs and tests and is never sent. Nothing here
 * carries a token value.
 */

import {
  DPOP_ALGORITHMS,
  NO_STORE_HEADERS,
  bearerChallengeHeader,
  type BearerChallengeOptions,
  type FailureError,
} from '@kilocode/sts-contracts/service-names';

export { NO_STORE_HEADERS, bearerChallengeHeader };
export type { BearerChallengeOptions, FailureError };

/** Which rule refused the request. */
export type FailureReason =
  | 'missing_credential'
  | 'malformed_token'
  | 'credential_too_long'
  | 'header_extension'
  | 'algorithm'
  | 'kid_missing'
  | 'type'
  | 'issuer'
  | 'environment'
  | 'issuer_per_route'
  | 'not_token_key'
  | 'unknown_kid'
  | 'signature'
  | 'claims'
  | 'identity'
  | 'time'
  | 'expired'
  | 'not_yet_valid'
  | 'issued_in_future'
  | 'audience'
  | 'scope_unknown'
  | 'scope_mismatch'
  | 'pat_not_eligible'
  | 'org_mismatch'
  | 'session_required'
  | 'revoked_subject'
  | 'revoked_session'
  | 'revoked_kid'
  | 'blocked_account'
  | 'pat_not_accepted'
  | 'pat_malformed'
  | 'pat_not_found'
  | 'pat_revoked'
  | 'pat_expired'
  | 'pat_rate_limited'
  | 'pat_client_address_missing'
  | 'bot_key_not_accepted'
  | 'bot_key_malformed'
  | 'bot_key_not_found'
  | 'bot_key_revoked'
  | 'bot_key_expired'
  | 'bot_key_not_eligible'
  | 'bot_key_lookup_unavailable'
  | 'bot_key_client_address_missing'
  | 'bot_key_rate_limited'
  | 'dpop_required'
  | 'dpop_unbound_token'
  | 'dpop_missing'
  | 'dpop_invalid'
  | 'dpop_jkt_mismatch'
  | 'dpop_ath_mismatch'
  | 'dpop_htm_mismatch'
  | 'dpop_htu_mismatch'
  | 'dpop_iat'
  | 'dpop_replayed'
  | 'dpop_replay_capacity'
  | 'jwks_unavailable'
  | 'bootstrap_unavailable'
  | 'feed_unavailable'
  | 'pat_lookup_unavailable';

export type FailureBody = { error: FailureError; scope?: string };

export type VerifyFailure = {
  ok: false;
  status: 400 | 401 | 403 | 429 | 503;
  /** null only for a request with no credential, which gets the bare RFC 9728 challenge. */
  error: FailureError | null;
  reason: FailureReason;
  headers: Record<string, string>;
  body: FailureBody | null;
};

/** Builds failures that share one `resource_metadata` URL, or name none when the service serves no document. */
export type Failures = {
  missingCredential(): VerifyFailure;
  invalidToken(reason: FailureReason): VerifyFailure;
  /** RFC 9449 §7.1 DPoP authentication challenge (`WWW-Authenticate: DPoP ...`). */
  invalidDpopToken(reason: FailureReason): VerifyFailure;
  insufficientScope(reason: FailureReason, requiredScope: string): VerifyFailure;
  orgMismatch(): VerifyFailure;
  unavailable(reason: FailureReason, retryAfterSeconds: number): VerifyFailure;
  rateLimited(retryAfterSeconds: number, reason?: FailureReason): VerifyFailure;
  /** The request lacks what the check needs from the caller, such as a client address for a PAT. */
  invalidRequest(reason: FailureReason): VerifyFailure;
};

export function createFailures(resourceMetadataUrl?: string): Failures {
  const metadata =
    resourceMetadataUrl === undefined ? '' : `, resource_metadata="${resourceMetadataUrl}"`;
  return {
    missingCredential: () => ({
      ok: false,
      status: 401,
      error: null,
      reason: 'missing_credential',
      headers: {
        ...NO_STORE_HEADERS,
        'www-authenticate': bearerChallengeHeader({ resourceMetadataUrl }),
      },
      body: null,
    }),
    invalidToken: reason => ({
      ok: false,
      status: 401,
      error: 'invalid_token',
      reason,
      headers: {
        ...NO_STORE_HEADERS,
        'www-authenticate': bearerChallengeHeader({ error: 'invalid_token', resourceMetadataUrl }),
      },
      body: { error: 'invalid_token' },
    }),
    invalidDpopToken: reason => ({
      ok: false,
      status: 401,
      error: 'invalid_token',
      reason,
      headers: {
        ...NO_STORE_HEADERS,
        'www-authenticate': `DPoP error="invalid_token", algs="${DPOP_ALGORITHMS.join(' ')}"${metadata}`,
      },
      body: { error: 'invalid_token' },
    }),
    insufficientScope: (reason, requiredScope) => ({
      ok: false,
      status: 403,
      error: 'insufficient_scope',
      reason,
      headers: {
        ...NO_STORE_HEADERS,
        'www-authenticate': bearerChallengeHeader({
          error: 'insufficient_scope',
          scope: requiredScope,
          resourceMetadataUrl,
        }),
      },
      body: { error: 'insufficient_scope', scope: requiredScope },
    }),
    orgMismatch: () => ({
      ok: false,
      status: 403,
      error: 'org_mismatch',
      reason: 'org_mismatch',
      headers: { ...NO_STORE_HEADERS },
      body: { error: 'org_mismatch' },
    }),
    unavailable: (reason, retryAfterSeconds) => ({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason,
      headers: { ...NO_STORE_HEADERS, 'retry-after': String(retryAfterSeconds) },
      body: { error: 'temporarily_unavailable' },
    }),
    rateLimited: (retryAfterSeconds, reason = 'pat_rate_limited') => ({
      ok: false,
      status: 429,
      error: 'too_many_requests',
      reason,
      headers: { ...NO_STORE_HEADERS, 'retry-after': String(retryAfterSeconds) },
      body: { error: 'too_many_requests' },
    }),
    invalidRequest: reason => ({
      ok: false,
      status: 400,
      error: 'invalid_request',
      reason,
      headers: {
        ...NO_STORE_HEADERS,
        'www-authenticate': bearerChallengeHeader({
          error: 'invalid_request',
          resourceMetadataUrl,
        }),
      },
      body: { error: 'invalid_request' },
    }),
  };
}

/** The HTTP response for a failure: JSON body when there is one, the failure's headers always. */
export function failureResponse(failure: VerifyFailure): Response {
  if (failure.body === null) {
    return new Response(null, { status: failure.status, headers: failure.headers });
  }
  return Response.json(failure.body, { status: failure.status, headers: failure.headers });
}
