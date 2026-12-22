import { WebAssertionAlgorithmSchema } from '@kilocode/sts-contracts/assertion-keys';
import {
  type AuthorizationServerMetadata,
  OIDC_PROMPT_VALUES,
  OIDC_WIRE_SCOPES,
  type OpenIdProviderMetadata,
  UTS_ACR_VALUES,
  UTS_ATTEST_JWT_CLIENT_AUTH,
  UTS_AUTHORIZATION_DETAILS_TYPES,
  UTS_AUTHORIZE_PATH,
  UTS_CHALLENGE_PATH,
  UTS_DEVICE_AUTHORIZATION_PATH,
  UTS_END_SESSION_PATH,
  UTS_GRANT_TYPES,
  UTS_PAR_PATH,
  UTS_REGISTRATION_PATH,
  UTS_REVOKE_PATH,
  UTS_SCOPE_REGISTRY,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  UTS_TOKEN_PATH,
  UTS_USERINFO_PATH,
  isOidcScope,
  oidcClaimsOf,
} from '@kilocode/uts-contracts';
import { CLIENT_ATTESTATION_ALGORITHMS } from '../attest/client-attestation';
import type { UtsConfig } from '../env';
import { SignableIdTokenClaimsSchema } from '../keys/claims';
import { UTS_CLIENT_ID_TOKEN_ALGS } from '../keys/ed25519';
import { SUPPORTED_ALGS } from '../oidc-exchange/verify-jwt';
import type { OAuthService } from '../oauth/routes';

/** Which conditionally served members the metadata lists. */
export type ServedEndpoints = {
  /** `kilo-web`'s key set is valid, so `private_key_jwt` authenticates it. */
  webClientReady: boolean;
  /** The device grant's user-code secret is read and valid. */
  deviceServed: boolean;
  /** Pushed authorization requests (`POST /par`) are served (src/oauth/par.ts). */
  parServed: boolean;
  /** The direct HMAC key that signs stateless client-attestation challenges is read. */
  challengeServed?: boolean;
};

/**
 * RFC 8414 metadata for the issuer. It lists only what answers: the issuer and the key set on the
 * feed Worker; the authorization, token and revocation endpoints; the device grant (RFC 8628
 * section 4) once its user-code secret is read and valid (`deviceServed`); the pushed
 * authorization request endpoint (RFC 9126 section 5) while served (`parServed`);
 * `private_key_jwt` (EdDSA or ES384) once `kilo-web`'s key set is valid (`webClientReady`);
 * `attest_jwt_client_auth` once `UTS_CLIENT_ATTESTERS` is valid; the RFC 8693 token exchange,
 * which the always-served home-widget grant offers even where the broker exchange is unwired
 * (development without its STS key set); and the RFC 7523 JWT bearer grant of an ID-JAG
 * (src/oidc-exchange/id-jag.ts) wherever the trust-policy store is wired. Without
 * `grant_types_supported`, a reader would assume `authorization_code` and `implicit`. The
 * document exists only while the identity store is bound: without it no flow answers, and RFC
 * 8414 section 2 requires a non-empty `response_types_supported`, so the route answers 503
 * instead (src/http.ts). The OIDC scopes appear as their wire words; `openIdProviderMetadata`
 * adds the OpenID Provider members. `acr_values_supported` lists the levels `/authorize` honors
 * in `acr_values` (RFC 9470).
 */
export function authorizationServerMetadata(
  config: UtsConfig,
  oauth: Extract<OAuthService, { kind: 'ready' }>,
  { webClientReady, deviceServed, parServed, challengeServed = false }: ServedEndpoints
): AuthorizationServerMetadata & {
  authorization_endpoint: string;
  token_endpoint: string;
} {
  const { issuer, jwksUri } = config.endpoints;
  // The scopes `/authorize` and the device grant can issue under the rollout gates the endpoints
  // enforce; a scope only the broker exchange, a bot or a runtime lease mints is left out. An OIDC
  // scope is listed as the wire words a client asks for (`openid`, `email`), never as the internal
  // `uts:openid*` scope they map to.
  const scopes = [
    ...new Set(
      Object.keys(UTS_SCOPE_REGISTRY)
        .filter(scope => oauth.deps.scopes(scope)?.issuance === 'grant')
        .flatMap((scope): readonly string[] => {
          if (!isOidcScope(scope)) return [scope];
          return oidcClaimsOf(scope).email ? OIDC_WIRE_SCOPES : ['openid'];
        })
    ),
  ];
  const attestReady = oauth.deps.clientAttesters?.().status === 'ready';
  return {
    issuer,
    jwks_uri: jwksUri,
    authorization_endpoint: `${issuer}${UTS_AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${UTS_TOKEN_PATH}`,
    revocation_endpoint: `${issuer}${UTS_REVOKE_PATH}`,
    registration_endpoint: `${issuer}${UTS_REGISTRATION_PATH}`,
    ...(deviceServed
      ? { device_authorization_endpoint: `${issuer}${UTS_DEVICE_AUTHORIZATION_PATH}` }
      : {}),
    ...(parServed ? { pushed_authorization_request_endpoint: `${issuer}${UTS_PAR_PATH}` } : {}),
    // RFC 8414 section 3.2: a zero-element array is omitted.
    ...(scopes.length > 0 ? { scopes_supported: scopes } : {}),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    acr_values_supported: [...UTS_ACR_VALUES],
    grant_types_supported: [
      UTS_GRANT_TYPES.authorizationCode,
      UTS_GRANT_TYPES.refreshToken,
      ...(deviceServed ? [UTS_GRANT_TYPES.deviceCode] : []),
      UTS_GRANT_TYPES.tokenExchange,
      ...(oauth.deps.workloadOidc
        ? [UTS_GRANT_TYPES.jwtBearer, UTS_GRANT_TYPES.clientCredentials]
        : []),
    ],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: [
      'none',
      ...(webClientReady || oauth.deps.workloadOidc ? ['private_key_jwt'] : []),
      ...(attestReady ? [UTS_ATTEST_JWT_CLIENT_AUTH] : []),
    ],
    ...(oauth.deps.workloadOidc
      ? { token_endpoint_auth_signing_alg_values_supported: [...SUPPORTED_ALGS] }
      : webClientReady
        ? { token_endpoint_auth_signing_alg_values_supported: WebAssertionAlgorithmSchema.options }
        : {}),
    // draft-ietf-oauth-attestation-based-client-auth-11 section 8.
    ...(attestReady
      ? {
          ...(challengeServed ? { challenge_endpoint: `${issuer}${UTS_CHALLENGE_PATH}` } : {}),
          client_attestation_signing_alg_values_supported: CLIENT_ATTESTATION_ALGORITHMS,
          client_attestation_pop_signing_alg_values_supported: CLIENT_ATTESTATION_ALGORITHMS,
        }
      : {}),
    revocation_endpoint_auth_methods_supported: [
      'none',
      ...(webClientReady ? ['private_key_jwt'] : []),
      ...(attestReady ? [UTS_ATTEST_JWT_CLIENT_AUTH] : []),
    ],
    ...(webClientReady
      ? {
          revocation_endpoint_auth_signing_alg_values_supported:
            WebAssertionAlgorithmSchema.options,
        }
      : {}),
    // First-party clients enforce DPoP out-of-band (including on `/introspect`, which serves
    // first-party DPoP clients only per RFC 7662 section 2.1), while third-party clients are
    // refused when they send DPoP or call `/introspect`. Leaving `dpop_signing_alg_values_supported`
    // and `introspection_endpoint` out keeps generic OAuth 2.1 SDKs from auto-enabling DPoP or
    // calling a first-party-only introspection endpoint from public discovery metadata.
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    service_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
    // RFC 9396 section 10: third-party clients may send `authorization_details` of these types.
    authorization_details_types_supported: [...UTS_AUTHORIZATION_DETAILS_TYPES],
  };
}

/**
 * OIDC Discovery 1.0 metadata at `/.well-known/openid-configuration`: the RFC 8414 document plus
 * the OpenID Provider members. ID tokens are signed with the same signer keys as access tokens
 * (`ML-DSA-87`), or with a separate `ES384` key for a client whose metadata document names
 * `id_token_signed_response_alg: ES384`. The document lists what a client can ask for, so not the
 * `EdDSA` of the last keys that drain. Subjects are the public account id, and the claims are those
 * of the strict ID-token claim schema. UTS takes no request objects and no `claims` parameter;
 * `request_uri_parameter_supported` defaults to true when
 * omitted, so all three are published as false. A `request_uri` from the pushed authorization
 * request endpoint is accepted regardless (RFC 9126 section 4). `prompt_values_supported` lists every `prompt` value `/authorize` honors,
 * `create` included (Initiating User Registration via OpenID Connect 1.0 section 4.2).
 * `end_session_endpoint` is RP-Initiated Logout 1.0 (src/oauth/end-session.ts). Back-Channel
 * Logout 1.0 (`backchannel_logout_supported` / `backchannel_logout_session_supported`) is served:
 * ID Tokens carry `sid`, CIMD documents may declare `backchannel_logout_uri`, and session end
 * dispatches signed `logout+jwt` notifications (src/oauth/backchannel-logout-dispatch.ts).
 */
export function openIdProviderMetadata(
  config: UtsConfig,
  oauth: Extract<OAuthService, { kind: 'ready' }>,
  served: ServedEndpoints
): OpenIdProviderMetadata {
  return {
    ...authorizationServerMetadata(config, oauth, served),
    userinfo_endpoint: `${config.endpoints.issuer}${UTS_USERINFO_PATH}`,
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: [...UTS_CLIENT_ID_TOKEN_ALGS],
    claims_supported: Object.keys(SignableIdTokenClaimsSchema.shape),
    request_parameter_supported: false,
    request_uri_parameter_supported: false,
    claims_parameter_supported: false,
    prompt_values_supported: [...OIDC_PROMPT_VALUES],
    end_session_endpoint: `${config.endpoints.issuer}${UTS_END_SESSION_PATH}`,
    backchannel_logout_supported: true,
    backchannel_logout_session_supported: true,
  };
}
