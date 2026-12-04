import { requestClient } from '../../oauth/clients';
import { oauthError } from '../../oauth/errors';
import type { Params } from '../../oauth/params';
import { firstPartyProof, refuseThirdPartyProof, replayedDpopProof } from '../../oauth/proof';
import {
  type DeviceCodeGrant,
  type TokenDeps,
  completeMint,
  deviceContext,
  grantError,
  required,
  tokenEndpointUrl,
  tokenSelection,
} from '../../oauth/token-endpoint';
import type { MintClient } from '../../scopes/policy';
import type { ThirdPartyClients } from '../../third-party/clients';
import {
  firstPartyRefreshToken,
  grantIdOfCode,
  isRandomCredential,
  randomCredential,
  sha256,
} from '../../token/credentials';
import { requestNetwork } from '../network';
import type { DeviceExchangeInput, SignInAccess } from '../store';
import { resolveDeviceClient } from './authorization';

/** RFC 8628 section 3.5: the answers of a poll before the user decided. */
const PENDING_ERRORS = {
  authorization_pending: 'the user has not approved the device yet',
  slow_down: 'poll less often: the interval grew by 5 seconds',
  access_denied: 'the user denied the device',
  expired_token: 'the device code expired; start again',
} as const;

/**
 * POST /token with `urn:ietf:params:oauth:grant-type:device_code` (RFC 8628 section 3.4) for a
 * first-party client that may use the device grant. Like a first-party code exchange (design 5.4):
 * the request carries a DPoP proof, one statement consumes the approved code, records the proof's
 * `jti` under the new grant (its id comes from the device code) and creates the device session and
 * the DPoP-bound refresh grant with their audit row, and the tokens are signed in one call to the
 * grant's signer object. A retry after a failed signing gets the same grant with a new refresh
 * token while the device code's 10 minutes last.
 */
export function deviceCodeGrant(
  tokenDeps: Pick<TokenDeps, 'config' | 'sign' | 'scopes' | 'recordMintCompletion' | 'publish'>,
  signIn: SignInAccess,
  thirdPartyClients?: ThirdPartyClients
): DeviceCodeGrant {
  return async (request: Request, params: Params): Promise<Response> => {
    const identity = requestClient(params);
    if (identity instanceof Response) return identity;
    if (identity.kind === 'first_party' && !identity.client.deviceGrant) {
      return oauthError('unauthorized_client', 400, 'this client does not use the device grant');
    }
    if (identity.kind === 'third_party' && thirdPartyClients === undefined) {
      return oauthError('invalid_client', 401, 'unknown client');
    }
    const deviceCode = required(params, 'device_code');
    if (deviceCode instanceof Response) return deviceCode;
    const clientId = identity.kind === 'first_party' ? identity.client.clientId : identity.clientId;
    const mintClient: MintClient = { kind: identity.kind, clientId };
    const selection = tokenSelection(params, tokenDeps, mintClient);
    if (selection instanceof Response) return selection;
    let firstParty: DeviceExchangeInput['firstParty'];
    let refreshToken: string;
    if (identity.kind === 'first_party') {
      const device = deviceContext(request, params, identity.client);
      if (device instanceof Response) return device;
      if (!isRandomCredential(deviceCode)) return grantError('invalid_grant');
      const proof = await firstPartyProof(request, tokenEndpointUrl(tokenDeps.config));
      if (proof instanceof Response) return proof;
      const grantId = await grantIdOfCode(deviceCode);
      firstParty = { clientClass: identity.client.clientClass, device, proof, grantId };
      refreshToken = firstPartyRefreshToken(grantId, randomCredential());
    } else {
      const refused = refuseThirdPartyProof(request);
      if (refused !== null) return refused;
      if (!isRandomCredential(deviceCode)) return grantError('invalid_grant');
      const client = await resolveDeviceClient(thirdPartyClients, clientId, requestNetwork(request).clientIp);
      if (client instanceof Response) return client;
      refreshToken = randomCredential();
    }
    const result = await signIn(async store =>
      store.exchangeDeviceCode({
        environment: tokenDeps.config.environment,
        deviceCodeHash: await sha256(deviceCode),
        clientId,
        ...(firstParty !== undefined && { firstParty }),
        refreshTokenHash: await sha256(refreshToken),
        ...selection,
      })
    );
    switch (result.outcome) {
      case 'issued':
        return await completeMint(
          tokenDeps,
          mintClient,
          result.grantId,
          result,
          { token: refreshToken, expiresAt: result.refreshExpiresAt },
          'device_code'
        );
      case 'authorization_pending':
      case 'slow_down':
      case 'access_denied':
      case 'expired_token':
        return oauthError(result.outcome, 400, PENDING_ERRORS[result.outcome]);
      case 'dpop_replay':
        return replayedDpopProof();
      default:
        if (result.feedEntries !== undefined) await tokenDeps.publish(result.feedEntries);
        return grantError(result.outcome);
    }
  };
}
