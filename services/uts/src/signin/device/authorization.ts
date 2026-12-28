import {
  type DeviceAuthorizationResponse,
  type UtsAuthorizationDetails,
  UTS_MAX_TOKENS_PER_CALL,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  isOidcScope,
  orgPendingInteractionsScopeIssue,
  parseAuthorizationDetails,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { ClientAttesters } from '../../attest/client-attestation';
import type { GrantsAccess } from '../../grants/store';
import { identifyClient } from '../../oauth/clients';
import type { DpopNonceRead } from '../../oauth/dpop-nonce';
import {
  RETRY_AFTER_SECONDS,
  failureResponse,
  oauthError,
  temporarilyUnavailable,
} from '../../oauth/errors';
import {
  clientAttestationRefusal,
  mixedClientAttestation,
  publicClientAuthRefusal,
} from '../../oauth/token-endpoint';
import {
  audiencesOfResources,
  parseScopes,
  readForm,
  resourceTargetMismatch,
  targetMismatch,
} from '../../oauth/params';
import { jsonResponse } from '../../responses';
import {
  type ScopeRegistry,
  accountOnlyRefusal,
  clientScopeRefusal,
  orgScopeRefusal,
} from '../../scopes/policy';
import {
  type ThirdPartyClients,
  publicClientRefusalDescription,
  publicUnknownClientDescription,
} from '../../third-party/clients';
import type { ThirdPartyAccess } from '../../third-party/store';
import { randomCredential, sha256 } from '../../token/credentials';
import type { SignInDeps } from '../deps';
import { anonymousWriteRefusal } from '../limits';
import { requestNetwork } from '../network';
import { formatUserCode, importUserCodeKey, newUserCode, userCodeHash } from './user-code';

/** The device grant's dependencies: the sign-in store, scope registry and the user-code secret. */
export type DeviceDeps = SignInDeps & {
  userCodeSecret: string;
  scopes: ScopeRegistry;
  thirdParty: { clients: ThirdPartyClients; store: ThirdPartyAccess };
  grants?: GrantsAccess;
  clientAttesters?: () => ClientAttesters;
  dpopNonce?: DpopNonceRead;
};

export async function resolveDeviceClient(
  clients: ThirdPartyClients,
  clientId: string,
  address: string | null
) {
  const resolved = await clients(clientId, address);
  switch (resolved.kind) {
    case 'client':
      return resolved.client.deviceGrant
        ? resolved.client
        : oauthError('unauthorized_client', 400, 'this client does not use the device grant');
    case 'unavailable':
      return temporarilyUnavailable(resolved.retryAfterSeconds);
    case 'rate_limited':
      return oauthError('temporarily_unavailable', 429, 'too many new clients from this network', {
        'Retry-After': String(resolved.retryAfterSeconds),
      });
    case 'refused':
      return oauthError('invalid_client', 400, publicClientRefusalDescription(resolved.reason));
  }
}

/** A new user code collides with a live one about once in 2^34 draws; three draws suffice. */
const USER_CODE_DRAWS = 3;

/** POST /device_authorization (RFC 8628): issue a short-lived device code to an eligible client. */
export async function handleDeviceAuthorization(
  request: Request,
  deps: DeviceDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const authRefused =
    mixedClientAttestation(request, form.params) ?? publicClientAuthRefusal(request, form.params);
  if (authRefused !== null) return authRefused;
  const clientIdParam = form.params.one('client_id');
  if (clientIdParam.status !== 'present') {
    return oauthError('invalid_request', 400, 'client_id is required once');
  }
  const identity = identifyClient(clientIdParam.value);
  if (identity.kind === 'unknown') {
    return oauthError('invalid_client', 400, publicUnknownClientDescription(clientIdParam.value));
  }
  // A first-party client may name the organization its grant acts in (`org`), matching
  // `/authorize`. A third-party client picks its organization on the approval page instead: its
  // request carries none, and one it sends is refused rather than silently ignored.
  const orgParam = form.params.one('org');
  if (orgParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'org must be one organization id');
  }
  if (identity.kind === 'third_party' && orgParam.status === 'present') {
    return oauthError(
      'invalid_request',
      400,
      'third-party clients choose their organization on the approval page'
    );
  }
  const parsedOrg = orgParam.status === 'present' ? z.uuid().safeParse(orgParam.value) : null;
  if (parsedOrg !== null && !parsedOrg.success) {
    return oauthError('invalid_request', 400, 'org must be one organization id');
  }
  const orgId = parsedOrg?.data ?? null;
  const network = requestNetwork(request);
  const client =
    identity.kind === 'first_party'
      ? identity.client
      : await resolveDeviceClient(deps.thirdParty.clients, identity.clientId, network.clientIp);
  if (client instanceof Response) return client;
  if (!client.deviceGrant) {
    return oauthError('unauthorized_client', 400, 'this client does not use the device grant');
  }
  const maxScopes =
    identity.kind === 'first_party' ? UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES : UTS_MAX_TOKENS_PER_CALL;
  const scopeParam = form.params.one('scope');
  if (scopeParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'scope must not be repeated');
  }
  const requested =
    scopeParam.status === 'present' ? parseScopes(scopeParam.value, maxScopes) : null;
  if (requested === null) {
    return oauthError(
      'invalid_scope',
      400,
      `scope must name at most ${maxScopes} UTS scopes once each`
    );
  }
  const scopes = requested.sort();
  // OIDC Core 3.1: an ID Token comes only from the authorization code flow, never a device grant.
  if (scopes.some(isOidcScope)) {
    return oauthError(
      'invalid_scope',
      400,
      'OpenID Connect scopes need the authorization code flow'
    );
  }
  if (
    clientScopeRefusal(scopes, { kind: identity.kind, clientId: client.clientId }, deps.scopes) !==
    null
  ) {
    return oauthError('invalid_scope', 400, 'a requested scope is not registered for this client');
  }
  if (
    identity.kind === 'first_party' &&
    (orgId === null
      ? orgScopeRefusal(scopes, null, null, deps.scopes) !== null
      : orgScopeRefusal(scopes, orgId, undefined, deps.scopes) !== null ||
        accountOnlyRefusal(scopes, orgId, deps.scopes) !== null)
  ) {
    return oauthError(
      'invalid_scope',
      400,
      orgId === null
        ? 'an organization scope needs an organization'
        : 'a requested scope cannot be bound to an organization'
    );
  }
  const pendingIssue = orgPendingInteractionsScopeIssue({
    scopes,
    client: { kind: identity.kind, clientId: client.clientId },
    mcpScopeSetDescription: 'request organization pending interactions separately',
  });
  if (pendingIssue !== null) return oauthError(pendingIssue.error, 400, pendingIssue.description);
  // RFC 8707: validate and canonicalize any `resource` indicators against the requested scopes.
  const resources = form.params.all('resource');
  let canonicalResources: string[] | null = null;
  if (resources.length > 0) {
    const named = audiencesOfResources(resources, deps.config.environment);
    if (
      named === null ||
      targetMismatch(scopes, named) ||
      resourceTargetMismatch(scopes, resources, deps.config.environment)
    ) {
      return oauthError(
        'invalid_target',
        400,
        'each resource must name a Kilo service that a scope belongs to'
      );
    }
    const sorted = [...new Set(resources)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (sorted.length > 16 || sorted.some(r => r.length < 1 || r.length > 255)) {
      return oauthError('invalid_target', 400, 'at most 16 valid resource indicators are allowed');
    }
    canonicalResources = sorted;
  }

  // RFC 9396 section 5: parse and validate optional `authorization_details` (third-party only).
  const detailsParam = form.params.one('authorization_details');
  let authorizationDetails: UtsAuthorizationDetails | null = null;
  if (detailsParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'authorization_details must appear once');
  }
  if (detailsParam.status === 'present') {
    if (identity.kind !== 'third_party') {
      return oauthError(
        'invalid_authorization_details',
        400,
        'authorization_details is available to third-party clients only'
      );
    }
    const parsed = parseAuthorizationDetails(detailsParam.value);
    if (parsed === null) {
      return oauthError(
        'invalid_authorization_details',
        400,
        'authorization_details must be a JSON array of supported authorization details'
      );
    }
    authorizationDetails = parsed;
  }

  const limited = anonymousWriteRefusal(network.clientIp, 'device_authorization');
  if (limited !== null) return limited;
  // Verify client attestation and consume its PoP jti only after request validation and rate
  // limiting succeed so rejected or throttled calls neither grow `dpop_proofs` nor burn a PoP jti.
  const attestationRefused = await clientAttestationRefusal(
    request,
    form.params,
    deps.config.endpoints.issuer,
    deps.clientAttesters,
    { grants: deps.grants, dpopNonce: deps.dpopNonce, endpoint: 'device_authorization' }
  );
  if (attestationRefused !== null) return attestationRefused;
  const deviceCode = randomCredential();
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
          orgId,
          ...(canonicalResources !== null ? { resources: canonicalResources } : {}),
          ...(authorizationDetails !== null ? { authorizationDetails } : {}),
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
    return oauthError('temporarily_unavailable', 503, undefined, {
      'Retry-After': String(RETRY_AFTER_SECONDS),
    });
  } catch (error) {
    return failureResponse(error, 'device_authorization');
  }
}
