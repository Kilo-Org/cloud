import { z } from 'zod';
import { UTS_ENDPOINTS, type UtsEnvironment } from './environment';
import { resourceOriginOf } from './oauth';
import { KILO_GATEWAY_AUDIENCE, UTS_SCOPE_REGISTRY } from './scopes';

/** Canonical public guide for external OAuth 2.1 clients (RFC 8414 / RFC 9728). */
export const UTS_THIRD_PARTY_OAUTH_DOCS_URL = 'https://kilo.ai/docs/gateway/oauth';

/**
 * RFC 8414 authorization-server metadata as UTS publishes it. Members are added as the endpoints
 * they name go live; the document never lists an endpoint that does not answer. A reader ignores
 * members it does not know (RFC 8414 section 3.2), so the schema keeps them.
 */
export const AuthorizationServerMetadataSchema = z.looseObject({
  issuer: z.url(),
  jwks_uri: z.url(),
  /** RFC 8414 section 3.2: a zero-element array is omitted, and this member is required. */
  response_types_supported: z.array(z.string().min(1)).min(1),
  /** Present so a reader does not assume the RFC 8414 default of `authorization_code` and `implicit`. */
  grant_types_supported: z.array(z.string().min(1)).min(1),
  /** RFC 8414, section 2: the scopes a client can ask for at the authorization endpoint. */
  scopes_supported: z.array(z.string().min(1)).min(1).optional(),
  /** RFC 8414, section 2. */
  response_modes_supported: z.array(z.string().min(1)).min(1).optional(),
  /** OIDC Discovery 1.0 section 3 (registered by RFC 8414): the `acr_values` UTS honors. */
  acr_values_supported: z.array(z.string().min(1)).min(1).optional(),
  authorization_endpoint: z.url().optional(),
  token_endpoint: z.url().optional(),
  revocation_endpoint: z.url().optional(),
  introspection_endpoint: z.url().optional(),
  code_challenge_methods_supported: z.array(z.string().min(1)).optional(),
  /** RFC 8628, section 4. */
  device_authorization_endpoint: z.url().optional(),
  /** RFC 7591, section 3: dynamic client registration endpoint. */
  registration_endpoint: z.url().optional(),
  /** RFC 9126, section 5. */
  pushed_authorization_request_endpoint: z.url().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string().min(1)).optional(),
  token_endpoint_auth_signing_alg_values_supported: z.array(z.string().min(1)).optional(),
  revocation_endpoint_auth_methods_supported: z.array(z.string().min(1)).optional(),
  revocation_endpoint_auth_signing_alg_values_supported: z.array(z.string().min(1)).optional(),
  introspection_endpoint_auth_methods_supported: z.array(z.string().min(1)).optional(),
  /** RFC 9449, section 5.1. */
  dpop_signing_alg_values_supported: z.array(z.string().min(1)).optional(),
  /** draft-ietf-oauth-attestation-based-client-auth-11, section 8. */
  challenge_endpoint: z.url().optional(),
  client_attestation_signing_alg_values_supported: z.array(z.string().min(1)).optional(),
  client_attestation_pop_signing_alg_values_supported: z.array(z.string().min(1)).optional(),
  /** RFC 9207, section 3. */
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  /** OAuth Client ID Metadata Document: a client id may be the HTTPS URL of its metadata. */
  client_id_metadata_document_supported: z.boolean().optional(),
  /** RFC 8414, section 2: human-readable developer documentation URL. */
  service_documentation: z.url().optional(),
  /** RFC 9396, section 10: the `authorization_details` types `/authorize` accepts. */
  authorization_details_types_supported: z.array(z.string().min(1)).min(1).optional(),
});
export type AuthorizationServerMetadata = z.infer<typeof AuthorizationServerMetadataSchema>;

/**
 * OIDC Discovery 1.0 section 3 OpenID Provider metadata: the RFC 8414 document plus the members
 * OIDC requires. UTS takes no request objects and no `claims` parameter, and says so.
 */
export const OpenIdProviderMetadataSchema = AuthorizationServerMetadataSchema.extend({
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  userinfo_endpoint: z.url(),
  subject_types_supported: z.array(z.string().min(1)).min(1),
  id_token_signing_alg_values_supported: z.array(z.string().min(1)).min(1),
  claims_supported: z.array(z.string().min(1)).min(1),
  request_parameter_supported: z.literal(false),
  request_uri_parameter_supported: z.literal(false),
  claims_parameter_supported: z.literal(false),
  /**
   * Initiating User Registration via OpenID Connect 1.0 section 4.2: every `prompt` value the
   * provider supports; `create` among them says it supports that specification.
   */
  prompt_values_supported: z.array(z.string().min(1)).min(1).optional(),
  /** OIDC RP-Initiated Logout 1.0 section 2.1. Optional so a reader accepts an older document. */
  end_session_endpoint: z.url().optional(),
  /** OIDC Back-Channel Logout 1.0 section 2.1. */
  backchannel_logout_supported: z.boolean().optional(),
  /** OIDC Back-Channel Logout 1.0 section 2.1: Logout Tokens carry `sid`. */
  backchannel_logout_session_supported: z.boolean().optional(),
});
export type OpenIdProviderMetadata = z.infer<typeof OpenIdProviderMetadataSchema>;

/** RFC 9728 protected-resource metadata, the members a Kilo resource publishes. */
export const ProtectedResourceMetadataSchema = z.looseObject({
  /** RFC 9728 section 2: the only required member, an absolute URI without a fragment. */
  resource: z.url(),
  /** RFC 9728 section 2: authorization server issuer identifiers. */
  authorization_servers: z.array(z.url()).min(1).optional(),
  /** RFC 9728 section 2: scopes the resource understands. */
  scopes_supported: z.array(z.string().min(1)).optional(),
  /** RFC 9728 section 2: how a client presents its bearer token. */
  bearer_methods_supported: z.array(z.literal('header')).optional(),
  /** RFC 9728 section 2: human-readable resource name. */
  resource_name: z.string().min(1).optional(),
  /** RFC 9728, section 2: human-readable developer documentation URL. */
  resource_documentation: z.url().optional(),
});
export type ProtectedResourceMetadata = z.infer<typeof ProtectedResourceMetadataSchema>;

/**
 * The RFC 9728 metadata of `audience` in `environment`, served at the matching RFC 9728 well-known
 * URI (`/.well-known/oauth-protected-resource` for an origin, or
 * `/.well-known/oauth-protected-resource<path>` for a path-specific resource). The resource is the
 * matching entry of `UTS_RESOURCE_ORIGINS`—not always an origin: the table also holds path-specific
 * resources such as the Kilo MCP `/mcp` endpoint. `authorization_servers` names the environment's
 * UTS issuer. `scopes_supported` contains only the `UTS_SCOPE_REGISTRY` scopes of that audience
 * with issuance `grant`; scopes that only broker exchange can mint, or that otherwise cannot be
 * requested at `/authorize`, are omitted. This entry is one accepted resource indicator for the
 * audience alongside `urn:kilo:service:<audience>`; path-specific AI gateway endpoint resources
 * are also accepted. Null when the table names no resource for the audience in the environment.
 */
export function protectedResourceMetadataFor(
  environment: UtsEnvironment,
  audience: string,
  resourceName: string
): ProtectedResourceMetadata | null {
  const resource = resourceOriginOf(environment, audience);
  if (resource === null) return null;
  return {
    resource,
    authorization_servers: [UTS_ENDPOINTS[environment].issuer],
    // A scope that only the broker exchange mints cannot be asked for at `/authorize`.
    scopes_supported: Object.entries(UTS_SCOPE_REGISTRY)
      .filter(([, entry]) => entry.audience === audience && entry.issuance === 'grant')
      .map(([scope]) => scope),
    bearer_methods_supported: ['header'],
    resource_name: resourceName,
    ...(audience === KILO_GATEWAY_AUDIENCE
      ? { resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL }
      : {}),
  };
}
