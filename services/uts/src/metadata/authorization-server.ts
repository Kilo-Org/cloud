import {
  type AuthorizationServerMetadata,
  UTS_AUTHORIZE_PATH,
  UTS_DEVICE_AUTHORIZATION_PATH,
  UTS_GRANT_TYPES,
  UTS_REVOKE_PATH,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  UTS_TOKEN_PATH,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import type { OAuthService } from '../oauth/routes';

/**
 * RFC 8414 metadata for the issuer. It lists only what answers: the issuer and the key set on the
 * feed Worker always; the authorization, token, revocation and introspection endpoints once the
 * identity store is bound; the device grant (RFC 8628 section 4) once its user-code secret is read
 * and valid (`deviceServed`); `private_key_jwt` (EdDSA) once `kilo-web`'s key set is valid
 * (`webClientReady`); and the RFC 8693 token exchange, which the always-served home-widget grant
 * offers even where the broker exchange is unwired (development without its STS key set).
 * Without `grant_types_supported`, a reader would assume `authorization_code` and `implicit`.
 */
export function authorizationServerMetadata(
  config: UtsConfig,
  oauth: OAuthService,
  webClientReady: boolean,
  deviceServed: boolean
): AuthorizationServerMetadata {
  const base = {
    issuer: config.endpoints.issuer,
    jwks_uri: config.endpoints.jwksUri,
  };
  if (oauth.kind === 'unprovisioned') {
    return { ...base, response_types_supported: [], grant_types_supported: [] };
  }
  const { issuer } = config.endpoints;
  return {
    ...base,
    authorization_endpoint: `${issuer}${UTS_AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${UTS_TOKEN_PATH}`,
    revocation_endpoint: `${issuer}${UTS_REVOKE_PATH}`,
    ...(deviceServed
      ? { device_authorization_endpoint: `${issuer}${UTS_DEVICE_AUTHORIZATION_PATH}` }
      : {}),
    response_types_supported: ['code'],
    grant_types_supported: [
      UTS_GRANT_TYPES.authorizationCode,
      UTS_GRANT_TYPES.refreshToken,
      ...(deviceServed ? [UTS_GRANT_TYPES.deviceCode] : []),
      UTS_GRANT_TYPES.tokenExchange,
    ],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: webClientReady ? ['none', 'private_key_jwt'] : ['none'],
    ...(webClientReady ? { token_endpoint_auth_signing_alg_values_supported: ['EdDSA'] } : {}),
    revocation_endpoint_auth_methods_supported: ['none'],
    // First-party clients enforce DPoP out-of-band (including on `/introspect`, which serves
    // first-party DPoP clients only per RFC 7662 section 2.1), while third-party clients are
    // refused when they send DPoP or call `/introspect`. Leaving `dpop_signing_alg_values_supported`
    // and `introspection_endpoint` out keeps generic OAuth 2.1 SDKs from auto-enabling DPoP or
    // calling a first-party-only introspection endpoint from public discovery metadata.
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    service_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  };
}
