import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import type { ClientAttesters } from '../attest/client-attestation';
import { type JtiUse, type WebClientKeys, authenticateWebClient } from '../bff/client-auth';
import type { WebClientDeps } from '../bff/deps';
import type { UtsConfig } from '../env';
import type { GrantsAccess } from '../grants/store';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import {
  type RefusalReservation,
  anonymousWriteRetryAfter,
  releaseRefusal,
  reserveRefusal,
} from '../signin/limits';
import { requestNetwork } from '../signin/network';
import { grantIdOfFirstPartyRefreshToken, isRandomCredential, sha256 } from '../token/credentials';
import { identifyClient } from './clients';
import type { DpopNonceRead } from './dpop-nonce';
import { failureResponse, oauthError, temporarilyUnavailable } from './errors';
import { type Params, readForm } from './params';
import {
  carriesClientAttestation,
  clientAttestationRefusal,
  mixedClientAttestation,
  multipleClientAuthentication,
  publicClientAuthRefusal,
} from './token-endpoint';

/**
 * POST /revoke (RFC 7009). A refresh token revokes its first-party grant (and its device session)
 * or its whole third-party family, writes the feed entry and the audit row in one statement
 * (design 5.6), and answers 200. An unknown, already revoked, or another-client token also answers
 * 200 without revoking it (RFC 7009 section 2.2), avoiding a token-existence / client-ownership
 * oracle while still writing the statement's denied audit row. An access token answers
 * `unsupported_token_type`: it lives 10 minutes, and its grant is revoked through the refresh
 * credential.
 *
 * After the statement commits, the feed entries it wrote go to both feed objects, and the call
 * answers 200 once one confirms. When neither does, the revocation still stands and the backfill
 * adds the entries within seconds; the call answers 503 so the client retries, and the retry finds
 * the token already revoked.
 *
 * Client authentication supports:
 * - `none`: public clients identifying by `client_id` alone (no DPoP proof needed so a device that
 *   lost its key can still sign out).
 * - `attest_jwt_client_auth`: public clients sending `OAuth-Client-Attestation` + PoP headers.
 * - `private_key_jwt`: `kilo-web` sending a single-use `client-authentication+jwt` assertion. One
 *   network address gets a bounded number of refused or replayed assertions a minute, reserved
 *   before the signature check and held until the assertion proves fresh, so forged and replayed
 *   ones cannot buy unlimited verification or replay writes, concurrent requests included.
 */

export type RevokeDeps = {
  config: UtsConfig;
  grants: GrantsAccess;
  publish: FeedPublish;
  web?: Pick<WebClientDeps, 'keys'>;
  clientAttesters?: () => ClientAttesters;
  dpopNonce?: DpopNonceRead;
};

function tooManyRequests(retryAfterSeconds: number): Response {
  return oauthError('temporarily_unavailable', 429, undefined, {
    'Retry-After': String(retryAfterSeconds),
  });
}

/** A compact JWS: three base64url parts, the header always starting `eyJ`. */
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The one refresh credential the request names, or the refusal of a missing or access token. */
function refreshCredentialOf(params: Params): string | Response {
  const token = params.one('token');
  if (token.status !== 'present') {
    return oauthError('invalid_request', 400, 'token is required once');
  }
  if (JWT_SHAPE.test(token.value)) {
    return oauthError('unsupported_token_type', 400, 'revoke the refresh token instead');
  }
  return token.value;
}

export async function handleRevoke(request: Request, deps: RevokeDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);

  const mixedAttestation = mixedClientAttestation(request, form.params);
  if (mixedAttestation !== null) return mixedAttestation;

  const hasAssertion =
    form.params.all('client_assertion').length > 0 ||
    form.params.all('client_assertion_type').length > 0;

  const token = refreshCredentialOf(form.params);
  let resolvedClientId: string;
  let webAssertion: JtiUse | null = null;
  let assertionSlot: RefusalReservation | null = null;
  if (hasAssertion && deps.web !== undefined) {
    const authorization = request.headers.get('Authorization');
    if (authorization !== null || form.params.all('client_secret').length > 0) {
      return multipleClientAuthentication(authorization);
    }
    // A malformed request answers before the slot: past it, only an outage may release the slot
    // before the replay check, or a replayed assertion would get free signature checks.
    if (token instanceof Response) return token;
    const slot = reserveRefusal(requestNetwork(request).clientIp, 'client_assertion');
    if (!slot.allowed) return tooManyRequests(slot.retryAfterSeconds);
    // Behind the slot, because every request parses the keys itself until the isolate caches them.
    let keys: WebClientKeys;
    try {
      keys = await deps.web.keys();
    } catch (error) {
      releaseRefusal(slot.reservation);
      return failureResponse(error, 'revoke');
    }
    const auth = await authenticateWebClient(
      form.params,
      keys,
      deps.config.endpoints.issuer,
      Math.floor(Date.now() / 1000)
    );
    if (auth.status === 'unavailable') {
      releaseRefusal(slot.reservation);
      return temporarilyUnavailable();
    }
    if (auth.status !== 'authenticated') {
      return oauthError('invalid_client', 400, 'client authentication failed');
    }
    resolvedClientId = KILO_WEB_CLIENT_ID;
    webAssertion = auth.assertion;
    assertionSlot = slot.reservation;
  } else {
    const refused = publicClientAuthRefusal(request, form.params);
    if (refused !== null) return refused;
    const clientId = form.params.one('client_id');
    if (clientId.status !== 'present') {
      return oauthError('invalid_request', 400, 'token and client_id are required once');
    }
    if (identifyClient(clientId.value).kind === 'unknown') {
      return oauthError('invalid_client', 400, 'unknown client');
    }
    resolvedClientId = clientId.value;
  }

  if (token instanceof Response) return token;
  const revoked = new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  const revocableShape =
    grantIdOfFirstPartyRefreshToken(token) !== null || isRandomCredential(token);
  if (webAssertion === null) {
    const hasAttestation = carriesClientAttestation(request);
    if (!revocableShape && !hasAttestation) return revoked;
    // Enforce the anonymous write rate limit BEFORE client attestation so throttled or invalid
    // callers cannot grow `uts.dpop_proofs` or burn PoP jtis against the identity store.
    const retryAfter = anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'token_revoke');
    if (retryAfter !== null) return tooManyRequests(retryAfter);
    if (hasAttestation) {
      const attestationFailed = await clientAttestationRefusal(
        request,
        form.params,
        deps.config.endpoints.issuer,
        deps.clientAttesters,
        {
          grants: deps.grants,
          ...(deps.dpopNonce !== undefined ? { dpopNonce: deps.dpopNonce } : {}),
          endpoint: 'revoke',
        }
      );
      if (attestationFailed !== null) return attestationFailed;
      if (!revocableShape) return revoked;
    }
  }
  let assertionReplayed = false;
  let feedEntries: FeedEntry[] = [];
  try {
    const result = await deps.grants(async grants => {
      if (webAssertion !== null) {
        const fresh = await grants.consumeJti(webAssertion);
        if (!fresh) return { replayed: true as const, feedEntries: [] as FeedEntry[] };
      }
      if (!revocableShape) return { replayed: false as const, feedEntries: [] as FeedEntry[] };
      // Revoked, already revoked, unknown, and another-client tokens all answer 200 (RFC 7009
      // section 2.2) so `/revoke` exposes no cross-client token existence oracle; a cross-client
      // attempt still leaves the token intact and records a denied audit row.
      const res = await grants.revoke({
        environment: deps.config.environment,
        tokenHash: await sha256(token),
        clientId: resolvedClientId,
      });
      return { replayed: false as const, feedEntries: res.feedEntries };
    });
    assertionReplayed = result.replayed;
    feedEntries = result.feedEntries;
  } catch (error) {
    // An outage is not a refusal: the caller's retry must not find its window spent.
    if (assertionSlot !== null) releaseRefusal(assertionSlot);
    return failureResponse(error, 'revoke');
  }
  // A replayed assertion verifies but does not authenticate, so it keeps its slot.
  if (assertionReplayed) {
    return oauthError('invalid_client', 400, 'client authentication failed');
  }
  if (assertionSlot !== null) releaseRefusal(assertionSlot);
  if (feedEntries.length > 0 && (await deps.publish(feedEntries)) === 'unpublished') {
    return temporarilyUnavailable();
  }
  return revoked;
}
