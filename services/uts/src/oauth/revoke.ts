import type { UtsConfig } from '../env';
import type { GrantsAccess, RevokeResult } from '../grants/store';
import type { FeedEntry } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import { anonymousWriteRetryAfter } from '../signin/limits';
import { requestNetwork } from '../signin/network';
import { grantIdOfFirstPartyRefreshToken, isRandomCredential, sha256 } from '../token/credentials';
import { identifyClient } from './clients';
import { failureResponse, oauthError, temporarilyUnavailable } from './errors';
import { readForm } from './params';
import { publicClientAuthRefusal } from './token-endpoint';

/**
 * POST /revoke (RFC 7009). A refresh token revokes its first-party grant (and its device session)
 * or its whole third-party family, writes the feed entry and the audit row in one statement
 * (design 5.6), and answers 200. An unknown or already revoked token also answers 200 (RFC 7009
 * section 2.2). A token issued to another client answers 400 `invalid_client` and changes nothing
 * (RFC 7009 section 2.1); the statement's denied audit row records the attempt. An access token
 * answers `unsupported_token_type`: it lives 10 minutes, and its grant is revoked through the
 * refresh credential.
 *
 * After the statement commits, the feed entries it wrote go to both feed objects, and the call
 * answers 200 once one confirms. When neither does, the revocation still stands and the backfill
 * adds the entries within seconds; the call answers 503 so the client retries, and the retry finds
 * the token already revoked.
 *
 * A public client identifies by `client_id` alone: HTTP Basic, a `client_secret`, a client
 * assertion, or two methods at once answer `invalid_client` (`publicClientAuthRefusal`). No DPoP
 * proof is needed, so a device that lost its key can still sign out; whoever holds a stolen
 * first-party refresh token can therefore sign that device out, a denial of service and nothing
 * more (design 5.6).
 */

export type RevokeDeps = { config: UtsConfig; grants: GrantsAccess; publish: FeedPublish };

/** A compact JWS: three base64url parts, the header always starting `eyJ`. */
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export async function handleRevoke(request: Request, deps: RevokeDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const refused = publicClientAuthRefusal(request, form.params);
  if (refused !== null) return refused;
  const token = form.params.one('token');
  const clientId = form.params.one('client_id');
  if (token.status !== 'present' || clientId.status !== 'present') {
    return oauthError('invalid_request', 400, 'token and client_id are required once');
  }
  if (identifyClient(clientId.value).kind === 'unknown') {
    return oauthError('invalid_client', 400, 'unknown client');
  }
  if (JWT_SHAPE.test(token.value)) {
    return oauthError('unsupported_token_type', 400, 'revoke the refresh token instead');
  }
  const revoked = new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  if (grantIdOfFirstPartyRefreshToken(token.value) === null && !isRandomCredential(token.value)) {
    return revoked;
  }
  const retryAfter = anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'token_revoke');
  if (retryAfter !== null) {
    return oauthError('temporarily_unavailable', 429, undefined, {
      'Retry-After': String(retryAfter),
    });
  }
  let outcome: RevokeResult['outcome'];
  let feedEntries: FeedEntry[];
  try {
    // Revoked, already revoked and unknown answer 200; a token of another client is refused.
    ({ outcome, feedEntries } = await deps.grants(async grants =>
      grants.revoke({
        environment: deps.config.environment,
        tokenHash: await sha256(token.value),
        clientId: clientId.value,
      })
    ));
  } catch (error) {
    return failureResponse(error, 'revoke');
  }
  if (outcome === 'client_mismatch') {
    return oauthError('invalid_client', 400, 'the token was issued to another client');
  }
  if ((await deps.publish(feedEntries)) === 'unpublished') return temporarilyUnavailable();
  return revoked;
}
