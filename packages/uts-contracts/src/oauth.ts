import {
  CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN,
  DPOP_ALGORITHMS,
  EVENT_SERVICE_PRODUCTION_ORIGIN,
  GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  LOCAL_STS_ISSUER,
  localServiceOrigin,
  PAGES_DEPLOYMENTS,
  SESSION_SYNC_PRODUCTION_ORIGIN,
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { UTS_ENDPOINTS, type UtsEnvironment } from './environment';
import { KILO_MCP_PUBLIC_ORIGIN } from './mcp-discovery';
import {
  LATENCY_INGEST_AUDIENCE,
  LATENCY_INGEST_DEVELOPMENT_ORIGIN,
  LATENCY_INGEST_PRODUCTION_ORIGIN,
} from './latency-ingest';
import {
  AI_ATTRIBUTION_AUDIENCE,
  AUTO_ROUTING_UTS_AUDIENCE,
  KILO_API_AUDIENCE,
  INTERNAL_READ_PROXY_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  KILO_MCP_AUDIENCE,
  UTS_ACCOUNT_AUDIENCE,
} from './scopes';
import { UtsAuthorizationDetailsSchema } from './authorization-details';
import { UTS_MAX_TOKENS_PER_CALL, UtsAudienceSchema, UtsScopeSchema } from './token';

/** Paths of the mint Worker's OAuth endpoints on the issuer origin (design 5.4). */
export const UTS_AUTHORIZE_PATH = '/authorize';
export const UTS_TOKEN_PATH = '/token';
export const UTS_REVOKE_PATH = '/revoke';
export const UTS_INTROSPECT_PATH = '/introspect';
/** RFC 7591: loopback-only dynamic client registration endpoint, on the issuer origin. */
export const UTS_REGISTRATION_PATH = '/register';
/** RFC 9126: the pushed authorization request endpoint, on the issuer origin. */
export const UTS_PAR_PATH = '/par';
/** RFC 9126 section 2.2: the URN prefix of every `request_uri` the PAR endpoint issues. */
export const UTS_PAR_REQUEST_URI_PREFIX = 'urn:ietf:params:oauth:request_uri:';
/** RFC 9126 section 2.2: seconds a pushed `request_uri` stays usable (`expires_in`). */
export const UTS_PAR_EXPIRES_IN_SECONDS = 90;
/** OIDC Core 1.0 section 5.3: the UserInfo endpoint, on the issuer origin. */
export const UTS_USERINFO_PATH = '/userinfo';
/** OIDC RP-Initiated Logout 1.0 section 2: the end-session endpoint, on the issuer origin. */
export const UTS_END_SESSION_PATH = '/logout';
/** OIDC Back-Channel Logout 1.0 section 2.4: the `typ` header of a Logout Token. */
export const UTS_LOGOUT_TOKEN_JWT_TYPE = 'logout+jwt';
/** OIDC Back-Channel Logout 1.0 section 2.4: the one member of a Logout Token's `events`. */
export const OIDC_BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
/**
 * The OIDC `prompt` values `/authorize` honors (OIDC Core 1.0 section 3.1.2.1; `create` from
 * Initiating User Registration via OpenID Connect 1.0); `select_account` is not offered.
 */
export const OIDC_PROMPT_VALUES = ['none', 'login', 'consent', 'create'] as const;
/** The `typ` header of an `id_token` (OIDC Core 1.0 section 2, RFC 7519 section 5.1). */
export const UTS_ID_TOKEN_JWT_TYPE = 'JWT';

/**
 * Maximum scopes a registered public first-party client can authorize in one grant.
 * Matches the `uts.scope_set` PostgreSQL domain upper bound (64, checked by `uts.is_scope_set`).
 */
export const UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES = 64;

export const UTS_GRANT_TYPES = {
  authorizationCode: 'authorization_code',
  refreshToken: 'refresh_token',
  deviceCode: 'urn:ietf:params:oauth:grant-type:device_code',
  /** RFC 8693: the broker exchange of design 5.9 (`src/exchange/` in `services/uts`). */
  tokenExchange: 'urn:ietf:params:oauth:grant-type:token-exchange',
  /**
   * RFC 7523 JWT bearer grant, served for Identity Assertion JWT Authorization Grants (ID-JAG,
   * draft-ietf-oauth-identity-assertion-authz-grant) in `src/oidc-exchange/` of `services/uts`.
   */
  jwtBearer: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
  /**
   * RFC 6749 §4.4: machine-to-machine grant authenticated via RFC 7523 `private_key_jwt` assertions
   * the OIDC issuer of an active trust policy signed (never a self-issued assertion or a shared
   * client secret). Discovery does not list it.
   */
  clientCredentials: 'client_credentials',
} as const;

/** RFC 7523 client assertion type for `private_key_jwt` authentication. */
export const UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER =
  'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/** Canonical `client_id` claim on tokens minted from workload OIDC / ID-JAG / client credentials. */
export const WORKLOAD_OIDC_CLIENT_ID = 'workload-oidc';

/** The `typ` header of an Identity Assertion JWT Authorization Grant (ID-JAG). */
export const UTS_ID_JAG_JWT_TYPE = 'oauth-id-jag+jwt';

/** RFC 10070 `typ` header required for `private_key_jwt` client authentication assertions. */
export const UTS_CLIENT_AUTHENTICATION_JWT_TYPE = 'client-authentication+jwt';

/** The DPoP proof algorithms UTS accepts (RFC 9449), aliased to the canonical STS contract. */
export const UTS_DPOP_ALGORITHMS = DPOP_ALGORITHMS;

/**
 * RFC 8707 resource indicator of a Kilo service: `urn:kilo:service:<audience>`. A client names
 * the services it needs at the authorization endpoint; each becomes one token audience.
 */
export const UTS_RESOURCE_PREFIX = 'urn:kilo:service:';

export function resourceOfAudience(audience: string): string {
  return `${UTS_RESOURCE_PREFIX}${UtsAudienceSchema.parse(audience)}`;
}

/** Local AI Attribution Worker dev origin, shifted with the local stack's port offset. */
const AI_ATTRIBUTION_DEVELOPMENT_ORIGIN = localServiceOrigin(8787);
/** Local git-token-service dev origin, shifted with the local stack's port offset. */
const GIT_TOKEN_SERVICE_DEVELOPMENT_ORIGIN = localServiceOrigin(8802);

/**
 * The HTTPS resource origins each environment accepts as RFC 8707 resource indicators, and the
 * audience each names; RFC 9728 metadata names the same origin (`protectedResourceMetadataFor`).
 * A table per environment, so an origin of another environment names nothing.
 *
 * - Production: the web app (`kilo-api`; the origin `resolveAppUrl` in
 *   `packages/web-shared/src/lib/constants.ts` uses), the UTS issuer (`uts`, the account API), and
 *   the Workers that accept UTS tokens on their own origins, from their route configs. An entry
 *   here does not activate a service: the service proves its caller before it accepts the tokens.
 *   Kilo MCP is the one path-bearing entry: its resource is the exact URL
 *   `https://mcp.kiloapps.io/mcp` (RFC 9728 resource of the MCP endpoint), matched exactly like
 *   every other entry, so no other path, prefix or trailing slash of that origin names it.
 *   `pages` and `pages-dev` are the Pages deployments that authenticate against the production web app.
 * - Development: loopback only: the local web app on its default port (`PORT` unset), the local
 *   AI gateway on its `dev:start` port (`KILO_PORT_OFFSET` unset), the local issuer, each Worker on
 *   its local development port (Session Ingest uses 8821),
 *   and the local Kilo MCP endpoint `http://localhost:8815/mcp`.
 *
 * The AI gateway (`kilo-gateway`) has one canonical origin per deployed environment, the one its
 * deploy targets and `apps/web/ai-gateway-rewrites.mjs` name: `https://ai-gateway.kilo.ai`. A
 * request that reaches the gateway through a web app
 * rewrite (`/api/gateway`, `/api/openrouter`) or under another host still names this origin: the
 * table is fixed here and never read from a request's `Host`. Its public inference endpoints are
 * resources of their own on that origin, at the fixed paths in `KILO_GATEWAY_ENDPOINT_PATHS`; they
 * are not listed here, and `audienceOfResource` accepts only their exact URLs.
 */
export const UTS_RESOURCE_ORIGINS: Readonly<
  Record<UtsEnvironment, Readonly<Record<string, string>>>
> = {
  production: {
    'https://app.kilo.ai': KILO_API_AUDIENCE,
    [UTS_ENDPOINTS.production.issuer]: UTS_ACCOUNT_AUDIENCE,
    'https://auto-routing.kiloapps.io': AUTO_ROUTING_UTS_AUDIENCE,
    'https://ai-attribution.kiloapps.io': AI_ATTRIBUTION_AUDIENCE,
    [SESSION_SYNC_PRODUCTION_ORIGIN]: 'session-sync',
    'https://notifications.kiloapps.io': 'notifications',
    [EVENT_SERVICE_PRODUCTION_ORIGIN]: 'event-service',
    [LATENCY_INGEST_PRODUCTION_ORIGIN]: LATENCY_INGEST_AUDIENCE,
    'https://chat.kiloapps.io': 'kilo-chat',
    'https://ingest.kilosessions.ai': 'session-ingest',
    'https://user-data-export.kilosessions.ai': 'user-data-export',
    [GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN]: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    [CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN]: 'cloud-agent-next',
    [`${KILO_MCP_PUBLIC_ORIGIN}/mcp`]: KILO_MCP_AUDIENCE,
    ...Object.fromEntries(
      Object.values(PAGES_DEPLOYMENTS).map(deployment => [deployment.origin, deployment.audience])
    ),
    'https://ai-gateway.kilo.ai': KILO_GATEWAY_AUDIENCE,
    'https://sts.kilo-sts.dev': 'sts',
    'https://internal-read-proxy.kiloapps.io': INTERNAL_READ_PROXY_AUDIENCE,
  },
  development: {
    [localServiceOrigin(3000)]: KILO_API_AUDIENCE,
    [localServiceOrigin(3010)]: KILO_GATEWAY_AUDIENCE,
    [UTS_ENDPOINTS.development.issuer]: UTS_ACCOUNT_AUDIENCE,
    [localServiceOrigin(8810)]: AUTO_ROUTING_UTS_AUDIENCE,
    [AI_ATTRIBUTION_DEVELOPMENT_ORIGIN]: AI_ATTRIBUTION_AUDIENCE,
    [localServiceOrigin(8817)]: 'session-sync',
    [localServiceOrigin(8804)]: 'notifications',
    [localServiceOrigin(8809)]: 'event-service',
    [LATENCY_INGEST_DEVELOPMENT_ORIGIN]: LATENCY_INGEST_AUDIENCE,
    [localServiceOrigin(8808)]: 'kilo-chat',
    [localServiceOrigin(8821)]: 'session-ingest',
    [localServiceOrigin(8818)]: 'user-data-export',
    [GIT_TOKEN_SERVICE_DEVELOPMENT_ORIGIN]: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    [localServiceOrigin(8794)]: 'cloud-agent-next',
    [`${localServiceOrigin(8815)}/mcp`]: KILO_MCP_AUDIENCE,
    [LOCAL_STS_ISSUER]: 'sts',
    [localServiceOrigin(8828)]: INTERNAL_READ_PROXY_AUDIENCE,
  },
};

/**
 * The AI gateway's public inference endpoints. Each one is an RFC 9728 protected resource of its
 * own: the gateway serves the endpoint's metadata at
 * `/.well-known/oauth-protected-resource<path>`, names that exact endpoint URL there, and a client
 * sends it back as its RFC 8707 resource indicator. The list is canonical, so the gateway never
 * derives a resource path from a request; an endpoint that is not listed has no metadata.
 */
export const KILO_GATEWAY_ENDPOINT_PATHS = [
  '/api/v1/chat/completions',
  '/api/v1/responses',
  '/api/v1/messages',
  '/api/v1/embeddings',
  '/api/v1/audio/transcriptions',
  '/api/v1/systemone',
] as const;

/** The AI gateway's read-only profile and balance endpoint for consented callers. */
export const KILO_GATEWAY_PROFILE_PATH = '/api/v1/profile';

/**
 * The scopes advertised for an AI gateway protected-resource path, or null when the path is not a
 * registered gateway protected resource.
 */
export function gatewayProtectedResourceScopes(path: string): readonly string[] | null {
  if ((KILO_GATEWAY_ENDPOINT_PATHS as readonly string[]).includes(path)) {
    return [KILO_GATEWAY_INFERENCE_SCOPE];
  }
  if (path === KILO_GATEWAY_PROFILE_PATH) {
    return [KILO_GATEWAY_PROFILE_READ_SCOPE];
  }
  return null;
}

/**
 * The exact scopes permitted by a registered gateway endpoint resource URL in `environment`, or
 * null when `resource` is not a path-specific gateway endpoint resource.
 */
export function endpointScopesOfResource(
  resource: string,
  environment: UtsEnvironment
): readonly string[] | null {
  const gatewayOrigin = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (gatewayOrigin === null || !resource.startsWith(gatewayOrigin)) return null;
  const path = resource.slice(gatewayOrigin.length);
  return gatewayProtectedResourceScopes(path);
}

/** The resource origin of `audience` in `environment`, or null when the table names none. */
export function resourceOriginOf(environment: UtsEnvironment, audience: string): string | null {
  const found = Object.entries(UTS_RESOURCE_ORIGINS[environment]).find(
    ([, named]) => named === audience
  );
  return found === undefined ? null : found[0];
}

/**
 * The exact resource identifier an AI gateway endpoint path names in `environment`, or null when
 * the path is not a registered gateway protected resource.
 */
export function gatewayEndpointResource(environment: UtsEnvironment, path: string): string | null {
  if (gatewayProtectedResourceScopes(path) === null) return null;
  const origin = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  return origin === null ? null : `${origin}${path}`;
}

/**
 * The audience a resource indicator names in `environment`, or null when it names no Kilo service
 * there. Three forms, each an exact string: `urn:kilo:service:<audience>`, an origin of the
 * environment's `UTS_RESOURCE_ORIGINS` table, and an AI gateway endpoint URL
 * (`gatewayEndpointResource`). Another environment's origin, an unlisted path, a trailing slash or
 * a query names nothing.
 */
export function audienceOfResource(resource: string, environment: UtsEnvironment): string | null {
  const origins = UTS_RESOURCE_ORIGINS[environment];
  if (Object.hasOwn(origins, resource)) return origins[resource] ?? null;
  const gatewayOrigin = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (
    gatewayOrigin !== null &&
    gatewayEndpointResource(environment, resource.slice(gatewayOrigin.length)) === resource
  ) {
    return KILO_GATEWAY_AUDIENCE;
  }
  if (!resource.startsWith(UTS_RESOURCE_PREFIX)) return null;
  const audience = UtsAudienceSchema.safeParse(resource.slice(UTS_RESOURCE_PREFIX.length));
  return audience.success ? audience.data : null;
}

/**
 * Error codes of RFC 6749 sections 4.1.2.1 and 5.2, RFC 7009, RFC 8628 section 3.5, RFC 8707,
 * RFC 9449 and OIDC Core 1.0 section 3.1.2.6.
 */
export const OAUTH_ERROR_CODES = [
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'unsupported_response_type',
  'unsupported_token_type',
  'invalid_scope',
  'invalid_target',
  'invalid_dpop_proof',
  /** RFC 9449 section 8: send the proof again with the `DPoP-Nonce` the answer carries. */
  'use_dpop_nonce',
  'access_denied',
  'server_error',
  'temporarily_unavailable',
  'authorization_pending',
  'slow_down',
  'expired_token',
  /** The browser-session API (`browser-sessions.ts`): the handle names no live session. */
  'invalid_session',
  /** RFC 9470: the scope needs a fresher sign-in; `WWW-Authenticate` carries `max_age`. */
  'insufficient_user_authentication',
  /**
   * The `kilo-mobile` code exchange (`attestation.ts`) carried no device attestation, or an App
   * Attest assertion whose key UTS does not hold: attest a new key and send the exchange again
   * while the code lasts.
   */
  'attestation_required',
  /**
   * Silent organization token minting (`POST /token` with `org`) requires interactive SSO for the
   * selected organization because the organization enforces enterprise SSO.
   */
  'interaction_required',
  /** OIDC Core 1.0 section 3.1.2.6: `prompt=none` and no signed-in session. */
  'login_required',
  /** OIDC Core 1.0 section 3.1.2.6: `prompt=none` and the client holds no consent for the scope. */
  'consent_required',
  /** OIDC Core 1.0 section 6.1: the client sent a `request` object parameter. */
  'request_not_supported',
  /** OIDC Core 1.0 section 6.2: the client sent a `request_uri` parameter. */
  'request_uri_not_supported',
  /**
   * RFC 9470 section 4 (OpenID Connect Unmet Authentication Requirements 1.0): no requested
   * `acr_values` is one UTS offers, or the sign-in did not reach the requested level.
   */
  'unmet_authentication_requirements',
  /** RFC 9396 section 5: `authorization_details` is malformed or names an unsupported type. */
  'invalid_authorization_details',
  /** RFC 7591 section 3.2.2: dynamic client registration rejected a redirect URI. */
  'invalid_redirect_uri',
  /** RFC 7591 section 3.2.2: dynamic client registration rejected client metadata. */
  'invalid_client_metadata',
] as const;
export type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

export const OAuthErrorSchema = z.strictObject({
  error: z.enum(OAUTH_ERROR_CODES),
  error_description: z.string().optional(),
});

/** RFC 6749 / RFC 9449 token type returned for issued access tokens. */
export const TokenTypeSchema = z.enum(['Bearer', 'DPoP']);

/** The scope of an issued token on the wire: a UTS scope, or the OIDC words of an OIDC scope. */
export const TokenResponseScopeSchema = z.union([
  UtsScopeSchema,
  z.enum(['openid', 'openid email']),
]);

/** One access token of a token response: one audience and one scope. */
export const IssuedTokenSchema = z.strictObject({
  access_token: z.string().min(1),
  token_type: TokenTypeSchema,
  expires_in: z.number().int().positive(),
  audience: UtsAudienceSchema,
  scope: TokenResponseScopeSchema,
});
export type IssuedToken = z.infer<typeof IssuedTokenSchema>;

/**
 * A token response (RFC 6749, section 5.1). One call mints one token per scope, up to 8:
 * `issued_tokens` lists every token, and the RFC 6749 members describe the first one, so a client
 * that asked for one scope reads the standard members only. Access tokens are issued with
 * `token_type` `Bearer` by default, or with `token_type` `DPoP` and a `cnf.jkt` confirmation
 * (RFC 9449 section 6.1) when sender-constrained access-token binding is enabled and the mint is
 * backed by a verified DPoP proof; the first-party refresh grant is DPoP-bound. `refresh_token` is
 * present when the call created a grant or rotated a third-party token; a first-party refresh keeps
 * its grant.
 */
export const TokenResponseSchema = z
  .strictObject({
    access_token: z.string().min(1),
    token_type: TokenTypeSchema,
    expires_in: z.number().int().positive(),
    scope: TokenResponseScopeSchema,
    issued_tokens: z.array(IssuedTokenSchema).min(1).max(UTS_MAX_TOKENS_PER_CALL),
    refresh_token: z.string().min(1).optional(),
    refresh_token_expires_in: z.number().int().positive().optional(),
    /** OIDC Core 1.0 section 3.1.3.3: present when the grant holds an OIDC scope. */
    id_token: z.string().min(1).optional(),
    /** RFC 9396 section 7: present when the grant was authorized with `authorization_details`. */
    authorization_details: UtsAuthorizationDetailsSchema.optional(),
  })
  .refine(
    response =>
      response.issued_tokens[0]?.access_token === response.access_token &&
      response.issued_tokens[0].token_type === response.token_type &&
      response.issued_tokens[0].scope === response.scope,
    'the standard members describe the first issued token'
  )
  .refine(
    response =>
      (response.refresh_token === undefined) === (response.refresh_token_expires_in === undefined),
    'refresh_token and refresh_token_expires_in come together'
  );
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

/**
 * An introspection response (RFC 7662, section 2.2). UTS introspects the refresh credentials it
 * issues; an access token is a JWT that every service verifies locally (design 5.4), so it, like
 * any unknown, expired, revoked or foreign token, answers `{ active: false }`. RFC 7662 section 2.2
 * makes `token_type` optional; UTS keeps emitting `'refresh_token'` so existing CLI binaries that
 * still require it keep parsing the response.
 */
export const IntrospectionResponseSchema = z.discriminatedUnion('active', [
  z.strictObject({ active: z.literal(false) }),
  z.strictObject({
    active: z.literal(true),
    token_type: z.literal('refresh_token').optional(),
    client_id: z.string().min(1),
    sub: z.string().min(1),
    scope: z.string().min(1),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
    iss: z.url(),
    sid: z.uuid(),
  }),
]);
export type IntrospectionResponse = z.infer<typeof IntrospectionResponseSchema>;
