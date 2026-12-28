import { type DpopProof, verifyDpopProof } from './dpop';
import { type DpopNonceRead, type DpopNonceState, issueDpopNonce } from './dpop-nonce';
import { invalidDpopProof, oauthError, temporarilyUnavailable } from './errors';

/**
 * The DPoP step of a first-party request: verify the proof for `POST` at `url`. A refused proof
 * ends the request before any identity-store statement runs; the grant statement records the
 * proof's `jti`, so a replayed proof fails there (`replayedDpopProof`). A proof whose nonce is
 * missing (strict mode) or stale answers `use_dpop_nonce` with a fresh `DPoP-Nonce`
 * (RFC 9449, section 8), which the client puts in its retried proof. Strict mode without a
 * readable nonce key answers a retryable 503 rather than skip the nonce check.
 */
export async function firstPartyProof(
  request: Request,
  url: string,
  readNonce: DpopNonceRead | undefined
): Promise<DpopProof | Response> {
  const nonce: DpopNonceState = readNonce === undefined ? { status: 'off' } : await readNonce();
  if (nonce.status === 'unavailable') return temporarilyUnavailable();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const check = await verifyDpopProof(
    request,
    'POST',
    url,
    nowSeconds,
    nonce.status === 'on' ? nonce : undefined
  );
  if (check.status === 'missing') {
    console.warn(
      JSON.stringify({
        event: 'uts.dpop.refused',
        reason: 'missing',
        path: new URL(url).pathname,
      })
    );
    return invalidDpopProof('a DPoP proof is required');
  }
  if (check.status === 'invalid') {
    console.warn(
      JSON.stringify({
        event: 'uts.dpop.refused',
        reason: check.reason,
        path: new URL(url).pathname,
      })
    );
    return invalidDpopProof(`the DPoP proof is invalid: ${check.reason}`);
  }
  if (check.status === 'use_dpop_nonce') {
    console.info(
      JSON.stringify({
        event: 'uts.dpop.nonce_challenge',
        reason: check.reason,
        path: new URL(url).pathname,
      })
    );
    // verifyDpopProof answers `use_dpop_nonce` only with a nonce config.
    const headers: Record<string, string> =
      nonce.status === 'on' ? { 'DPoP-Nonce': await issueDpopNonce(nonce, nowSeconds) } : {};
    return oauthError(
      'use_dpop_nonce',
      400,
      'the authorization server requires a DPoP nonce',
      headers
    );
  }
  return check.proof;
}

/** The answer when the grant statement found the proof's `jti` recorded already. */
export function replayedDpopProof(): Response {
  return invalidDpopProof('the DPoP proof was used before');
}

/** A third-party client sends no DPoP proof: its refresh tokens rotate instead (design 5.4). */
export function refuseThirdPartyProof(request: Request): Response | null {
  return request.headers.has('DPoP')
    ? oauthError('invalid_request', 400, 'DPoP binding is available to first-party clients only')
    : null;
}
