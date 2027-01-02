import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_TOKEN_EXCHANGE_ACTOR,
  KILO_MCP_AUDIENCE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  THIRD_PARTY_CLIENTS,
  WORKLOAD_OIDC_CLIENT_ID,
  isClientIdMetadataDocumentUrl,
  isServiceAccountUserId,
  type UtsEnvironment,
  type UtsScopeEntry,
  utsGrantScopesForAudience,
  utsVerifierScopeRegistry,
} from '@kilocode/uts-contracts';
import {
  MAX_AUTHORIZATION_LENGTH,
  MAX_ENCODED_HEADER_LENGTH,
  createVerifier,
  decodeBase64UrlJsonSegment,
  failureResponse,
  inspectBearerScope,
  isUtsProtectedHeader,
  type JwksSource,
  type RevocationFeedSource,
  type UtsBootstrapSource,
  type UtsScopeRegistry,
  type Verifier,
  type WaitUntil,
} from '@kilocode/verify';
import { ORGANIZATION_ID_HEADER } from '../auth';
import { AUTH_PATHS } from '../auth/http';
import type { UtsForwardedAuth, UtsGrantProps } from '../types';
import { createKiloApiAuthorizer, delegatedApiScope, type KiloApiDelegation } from './delegation';

/** RFC 9728 metadata URL of a resource with a path (`/.well-known/...` inserted before it). */
export function resourceMetadataUrlOf(resource: string): string {
  const url = new URL(resource);
  return `${url.origin}${AUTH_PATHS.protectedResource}${url.pathname}`;
}

export type KiloMcpUtsDeployment = {
  environment: UtsEnvironment;
  issuer: string;
  resource: string;
  sources: { jwks: JwksSource; revocation: RevocationFeedSource; bootstrap?: UtsBootstrapSource };
  scopeRegistry: (scope: string) => UtsScopeEntry | null;
  delegation: KiloApiDelegation;
};

export type UtsReadDecision =
  | { kind: 'accepted'; props: UtsGrantProps }
  | { kind: 'refused'; response: Response; reason: string };

type KiloMcpUts = {
  /** Verify the MCP audience and catalog scope without exchanging the bearer. */
  read(
    token: string,
    request: Request,
    deployment: KiloMcpUtsDeployment,
    waitUntil: WaitUntil
  ): Promise<UtsReadDecision>;
  /** The handler credentials of an accepted UTS caller. */
  forwardedAuth(
    props: UtsGrantProps,
    deployment: KiloMcpUtsDeployment,
    waitUntil: WaitUntil
  ): UtsForwardedAuth;
};

const NO_STORE = { 'cache-control': 'no-store' };

const KILO_MCP_GRANT_SCOPES: ReadonlySet<string> = new Set(
  utsGrantScopesForAudience(KILO_MCP_AUDIENCE)
);

type UtsRefusal = Extract<UtsReadDecision, { kind: 'refused' }>;

function refused(
  status: number,
  error: string,
  reason: string,
  headers: Record<string, string> = {}
): UtsRefusal {
  return {
    kind: 'refused',
    reason,
    response: Response.json({ error }, { status, headers: { ...NO_STORE, ...headers } }),
  };
}

function misconfigured(reason: string): UtsRefusal {
  console.error(JSON.stringify({ event: 'kilo_mcp.uts.misconfigured', reason }));
  return refused(500, 'server_misconfigured', reason);
}

/** The 500 refusal for a UTS bearer whose deployment is not wired; never a legacy fallback. */
export function misconfiguredResponse(reason: string): Response {
  return misconfigured(reason).response;
}

function clientAllowed(entry: UtsScopeEntry, clientId: string): boolean {
  if (clientId !== THIRD_PARTY_CLIENTS && entry.allowedClients.includes(clientId)) return true;
  return (
    entry.thirdPartySafe &&
    entry.allowedClients.includes(THIRD_PARTY_CLIENTS) &&
    isClientIdMetadataDocumentUrl(clientId)
  );
}

/**
 * Reads the route scope when the Authorization header exceeds the verifier's length bound. The
 * verifier must still own that refusal, so only this boundary falls back to reading the token.
 */
function oversizedAuthorizationScope(token: string): string | null {
  if (token.length > MAX_AUTHORIZATION_LENGTH) return null;
  const segments = token.split('.');
  if (segments.length !== 3) return null;
  const headerSegment = segments[0];
  const payloadSegment = segments[1];
  if (
    headerSegment === undefined ||
    payloadSegment === undefined ||
    headerSegment.length > MAX_ENCODED_HEADER_LENGTH ||
    !isUtsProtectedHeader(decodeBase64UrlJsonSegment(headerSegment))
  ) {
    return null;
  }
  const payload = decodeBase64UrlJsonSegment(payloadSegment);
  if (typeof payload !== 'object' || payload === null || !('scope' in payload)) return null;
  return typeof payload.scope === 'string' ? payload.scope : null;
}

/**
 * The UTS reader of `/mcp`. Create it at module scope: it holds one verifier for the isolate's
 * deployment, built on first use, so its key set and feed copy serve every later request.
 */
export function createKiloMcpUts(): KiloMcpUts {
  const verifiers = new Map<string, Verifier<false>>();
  const authorizer = createKiloApiAuthorizer();

  function verifierFor(
    deployment: KiloMcpUtsDeployment,
    audience: string,
    resource: string
  ): Verifier<false> {
    const key = `${deployment.environment}:${audience}`;
    const cached = verifiers.get(key);
    if (cached !== undefined) return cached;
    const scopeRegistry: UtsScopeRegistry = utsVerifierScopeRegistry(deployment.scopeRegistry);
    // UTS issuer only and no PAT port: an STS token fails its issuer check and a PAT gets 401.
    // `environment` makes the library refuse a token whose `env` claim names another environment
    // (phase 2 head; the issuer differs per environment either way).
    const verifier = createVerifier({
      audience,
      environment: deployment.environment,
      resourceMetadataUrl: resourceMetadataUrlOf(resource),
      uts: {
        issuer: deployment.issuer,
        jwks: deployment.sources.jwks,
        revocation: deployment.sources.revocation,
        ...(deployment.sources.bootstrap !== undefined && {
          bootstrap: deployment.sources.bootstrap,
        }),
        scopeRegistry,
      },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  return {
    async read(token, request, deployment, waitUntil) {
      const resource = deployment.resource;
      // Every 401 and insufficient-scope 403 names the resource metadata, so an MCP client can
      // rediscover the authorization server (RFC 9728, design 7).
      const challenged = (
        status: 401 | 403,
        error: 'invalid_token' | 'insufficient_scope',
        reason: string,
        scope: string = KILO_MCP_CATALOG_READ_SCOPE
      ): UtsReadDecision =>
        refused(status, error, reason, {
          'www-authenticate': `Bearer error="${error}"${
            error === 'insufficient_scope' ? `, scope="${scope}"` : ''
          }, resource_metadata="${resourceMetadataUrlOf(resource)}"`,
        });
      const requestUrl = new URL(request.url);
      if (`${requestUrl.origin}${requestUrl.pathname}` !== resource) {
        return challenged(401, 'invalid_token', 'resource');
      }

      // The presented consent scope decides which exchange the caller may use: the read token
      // reaches only the two model reads, the invoke token the ordinary catalog. The value is
      // read without its signature only to pick the route scope; the verifier re-checks it.
      const authorization = `Bearer ${token}`;
      const overAuthorizationLimit = authorization.length > MAX_AUTHORIZATION_LENGTH;
      const inspection = overAuthorizationLimit ? null : inspectBearerScope(authorization);
      const headerEnd = token.indexOf('.');
      const presentedScope = overAuthorizationLimit
        ? oversizedAuthorizationScope(token)
        : inspection !== null &&
            inspection.header !== undefined &&
            inspection.header !== null &&
            headerEnd > 0 &&
            headerEnd <= MAX_ENCODED_HEADER_LENGTH &&
            isUtsProtectedHeader(inspection.header)
          ? inspection.scopeHint
          : null;
      const catalogScope =
        presentedScope !== null && KILO_MCP_GRANT_SCOPES.has(presentedScope)
          ? (presentedScope as UtsGrantProps['catalogScope'])
          : null;
      if (catalogScope === null) return challenged(401, 'invalid_token', 'scope_unregistered');

      // The organization header picks the context; the token's `org` claim must equal it.
      const requestOrg = request.headers.get(ORGANIZATION_ID_HEADER) ?? undefined;
      const result = await verifierFor(deployment, KILO_MCP_AUDIENCE, resource).verify(
        authorization,
        {
          issuer: 'uts',
          scope: catalogScope,
          // Consent state: the token must name its grant in `sid`, and the feed's revoked list
          // must not hold it, so a withdrawn consent or a blocked client stops the next request.
          requiresSession: true,
          ...(requestOrg !== undefined && { org: requestOrg }),
        },
        { waitUntil },
        inspection ?? undefined
      );
      if (!result.ok) {
        return { kind: 'refused', reason: result.reason, response: failureResponse(result) };
      }
      if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
        return challenged(401, 'invalid_token', 'caller_kind', catalogScope);
      }
      const caller = result.caller;
      if (caller.sessionId === null)
        return challenged(401, 'invalid_token', 'session_required', catalogScope);
      // A delegated token acts for someone else; the MCP bearer must come from the user's own
      // grant.
      if (caller.actor !== null) return refused(403, 'access_denied', 'delegation');
      // The context is the token's own organization. A request that names another one, or names
      // one for a token bound to none, is refused, never served in another context.
      if (requestOrg !== undefined && caller.org !== requestOrg) {
        return refused(403, 'org_mismatch', 'org_mismatch');
      }
      if (catalogScope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE && caller.org === null) {
        return challenged(401, 'invalid_token', 'organization_required', catalogScope);
      }

      // Registry state: the scope must still be the read-only, non-PAT scope agreed with phase 3,
      // and this client must be one it allows.
      const entry = deployment.scopeRegistry(catalogScope);
      if (entry === null || entry.audience !== KILO_MCP_AUDIENCE) {
        return challenged(403, 'insufficient_scope', 'scope_unregistered', catalogScope);
      }
      if (entry.privileged || entry.patEligible) return misconfigured('scope_contract');
      const isWorkloadServiceAccount =
        caller.clientId === WORKLOAD_OIDC_CLIENT_ID &&
        isServiceAccountUserId(caller.subject) &&
        caller.org !== null &&
        (catalogScope === KILO_MCP_CATALOG_READ_SCOPE ||
          catalogScope === KILO_MCP_CATALOG_INVOKE_SCOPE);
      if (!isWorkloadServiceAccount && !clientAllowed(entry, caller.clientId)) {
        return challenged(403, 'insufficient_scope', 'client_not_allowed', catalogScope);
      }
      if (result.claims.exp - result.claims.iat > entry.maxLifetimeSeconds) {
        return challenged(401, 'invalid_token', 'lifetime', catalogScope);
      }

      return {
        kind: 'accepted',
        props: {
          credential: 'uts',
          kiloUserId: caller.subject,
          organizationId: caller.org,
          clientId: caller.clientId,
          subjectToken: token,
          tokenId: result.claims.jti,
          expiresAt: result.claims.exp,
          sid: caller.sessionId,
          catalogScope,
        },
      };
    },

    forwardedAuth(props, deployment, waitUntil) {
      const resource = deployment.resource;
      return {
        credential: 'uts',
        utsSessionId: props.sid,
        kiloUserId: props.kiloUserId,
        clientId: props.clientId,
        catalogScope: props.catalogScope,
        ...(props.organizationId !== null && { organizationId: props.organizationId }),
        kiloApiAuthorization: target =>
          authorizer.authorization(
            props,
            async request => {
              if (
                (props.catalogScope === KILO_MCP_CATALOG_INVOKE_SCOPE) !==
                (target !== undefined)
              ) {
                return { status: 'failed' };
              }
              const dedicatedScope =
                props.catalogScope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE
                  ? KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
                  : undefined;
              const scope = delegatedApiScope(target, dedicatedScope);
              const exchanged = await deployment.delegation(
                dedicatedScope === undefined ? request : { ...request, scope: dedicatedScope }
              );
              if (exchanged.status !== 'issued') return exchanged;
              request.signal.throwIfAborted();
              const verified = await verifierFor(deployment, 'kilo-api', resource).verify(
                `Bearer ${exchanged.accessToken}`,
                { issuer: 'uts', scope, requiresSession: true },
                { waitUntil }
              );
              if (!verified.ok && verified.status === 503) {
                const retryAfter = Number(verified.headers['retry-after']);
                return {
                  status: 'unavailable',
                  retryAfterSeconds: retryAfter > 0 ? retryAfter : 5,
                };
              }
              if (
                !verified.ok ||
                verified.credential !== 'access_token' ||
                verified.caller.kind !== 'user' ||
                verified.caller.subject !== props.kiloUserId ||
                verified.caller.clientId !== props.clientId ||
                verified.caller.org !== props.organizationId ||
                verified.caller.sessionId !== props.sid ||
                verified.caller.actor?.sub !== UTS_TOKEN_EXCHANGE_ACTOR ||
                verified.caller.actor.client_id !== undefined ||
                verified.claims.req !== UTS_TOKEN_EXCHANGE_ACTOR ||
                verified.claims.target !== target ||
                verified.claims.exp > props.expiresAt ||
                verified.claims.exp - verified.claims.iat > UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS
              ) {
                return { status: 'failed' };
              }
              const remaining = verified.claims.exp - Math.ceil(Date.now() / 1000);
              return remaining > 0
                ? {
                    ...exchanged,
                    expiresInSeconds: Math.min(exchanged.expiresInSeconds, remaining),
                  }
                : { status: 'failed' };
            },
            target
          ),
      };
    },
  };
}
