import {
  type DeviceAuthorizationResponse,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
} from '@kilocode/uts-contracts';
import { requestFirstPartyClient } from '../../oauth/clients';
import { failureResponse, oauthError } from '../../oauth/errors';
import { parseScopes, readForm } from '../../oauth/params';
import { jsonResponse } from '../../responses';
import { type ScopeRegistry, clientScopeRefusal, orgScopeRefusal } from '../../scopes/policy';
import { randomCredential, sha256 } from '../../token/credentials';
import type { SignInDeps } from '../deps';
import { anonymousWriteRefusal } from '../limits';
import { requestNetwork } from '../network';
import { formatUserCode, importUserCodeKey, newUserCode, userCodeHash } from './user-code';

/** The device grant's dependencies: the sign-in store, scope registry and the user-code secret. */
export type DeviceDeps = SignInDeps & { userCodeSecret: string; scopes: ScopeRegistry };

/** A new user code collides with a live one about once in 2^34 draws; three draws suffice. */
const USER_CODE_DRAWS = 3;

/**
 * POST /device_authorization (RFC 8628 section 3.1) for a first-party client that may use the
 * device grant (the CLI's fallback, design 5.5). It stores a 10-minute device code, of which the
 * identity store keeps only hashes, and answers the codes and the verification page.
 */
export async function handleDeviceAuthorization(
  request: Request,
  deps: DeviceDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const client = requestFirstPartyClient(form.params);
  if (client instanceof Response) return client;
  if (!client.deviceGrant) {
    return oauthError('unauthorized_client', 400, 'this client does not use the device grant');
  }
  const scopeParam = form.params.one('scope');
  const requested =
    scopeParam.status === 'present'
      ? parseScopes(scopeParam.value, UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES)
      : null;
  if (requested === null) {
    return oauthError(
      'invalid_scope',
      400,
      `scope must name at most ${UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES} UTS scopes once each`
    );
  }
  const scopes = requested.sort();
  if (
    clientScopeRefusal(scopes, { kind: 'first_party', clientId: client.clientId }, deps.scopes) !==
    null
  ) {
    return oauthError('invalid_scope', 400, 'a requested scope is not registered for this client');
  }
  if (orgScopeRefusal(scopes, null, null, deps.scopes) !== null) {
    return oauthError('invalid_scope', 400, 'an organization scope requires browser authorization');
  }

  const deviceCode = randomCredential();
  const network = requestNetwork(request);
  const limited = anonymousWriteRefusal(network.clientIp, 'device_authorization');
  if (limited !== null) return limited;
  try {
    const key = await importUserCodeKey(deps.userCodeSecret);
    const deviceCodeHash = await sha256(deviceCode);
    for (let draw = 0; draw < USER_CODE_DRAWS; draw++) {
      const userCode = newUserCode();
      const created = await deps.signIn(async store =>
        store.createDeviceCode({
          deviceCodeHash,
          userCodeHash: await userCodeHash(key, userCode),
          clientId: client.clientId,
          scopes,
          network,
        })
      );
      if (created.outcome === 'user_code_taken') continue;
      if (created.outcome === 'too_many_pending') {
        console.log(
          JSON.stringify({
            event: 'auth_action',
            action: 'device_authorization',
            outcome: 'too_many_pending',
            stored: false,
          })
        );
        return oauthError('slow_down', 429, 'too many pending device codes from this address', {
          'Retry-After': '60',
        });
      }
      const verification = `${deps.config.endpoints.issuer}${UTS_DEVICE_VERIFICATION_PATH}`;
      const body: DeviceAuthorizationResponse = {
        device_code: deviceCode,
        user_code: formatUserCode(userCode),
        verification_uri: verification,
        // The fragment never leaves the browser (src/signin/device/continuation.ts).
        verification_uri_complete: `${verification}#user_code=${formatUserCode(userCode)}`,
        expires_in: Math.max(1, Math.floor((created.expiresAt.getTime() - Date.now()) / 1000)),
        interval: created.interval,
      };
      return jsonResponse(body, 200, { Pragma: 'no-cache' });
    }
    return oauthError('temporarily_unavailable', 503, undefined, { 'Retry-After': '2' });
  } catch (error) {
    return failureResponse(error, 'device_authorization');
  }
}
