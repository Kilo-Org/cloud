import {
  brokerProofFromEnv,
  ServiceTokenError,
  workerServiceTokensFor,
  type MintBinding,
} from '@kilocode/service-token-client';
import {
  KILO_MCP_AUDIENCE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_ENDPOINTS,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UtsEnvironmentSchema,
  feedReaderSources,
  resourceOriginOf,
  utsScopeEntry,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import {
  runWithFeedAuthWaitUntil,
  stsFeedAuthFromEnv,
  type FeedAuth,
} from '@kilocode/worker-uts-auth';
import { AUTH_PATHS } from '../auth/http';
import { isUtsBearer } from './bearer';
import {
  createKiloMcpUts,
  misconfiguredResponse,
  resourceMetadataUrlOf,
  type KiloMcpUtsDeployment,
} from './reader';
import { createUtsTokenExchange } from './exchange';
import type { UtsForwardedAuth } from '../types';
import type { DelegationRefusal } from './delegation';

export type McpUtsEnv = {
  WEB_BASE_URL: string;
  KILO_MCP_ORG_PENDING_INTERACTIONS?: string;
  WORKER_ENV?: string;
  UTS_FEED?: FeedReaderBinding;
  STS_BROKER_CALLER_HMAC_KEY?: string;
  STS?: MintBinding;
};

export function usesOrgPendingInteractions(
  env: Pick<McpUtsEnv, 'KILO_MCP_ORG_PENDING_INTERACTIONS' | 'WEB_BASE_URL'>
): boolean {
  return env.KILO_MCP_ORG_PENDING_INTERACTIONS === 'on';
}

/** Whether this deployment can verify a UTS credential: environment, feed and STS are bound. */
export function utsConfigured(env: McpUtsEnv): boolean {
  return configuration(env) !== null;
}

function configuration(env: McpUtsEnv) {
  const parsed = UtsEnvironmentSchema.safeParse(env.WORKER_ENV);
  if (!parsed.success || !env.UTS_FEED || !env.STS) return null;
  const environment = parsed.data;
  const resource = resourceOriginOf(environment, KILO_MCP_AUDIENCE);
  if (resource === null || env.WEB_BASE_URL !== resourceOriginOf(environment, 'kilo-api')) {
    return null;
  }
  return {
    environment,
    resource,
    issuer: UTS_ENDPOINTS[environment].issuer,
    feed: env.UTS_FEED,
    sts: env.STS,
  };
}

type UtsConfiguration = NonNullable<ReturnType<typeof configuration>>;

function deploymentFor(
  config: UtsConfiguration,
  env: McpUtsEnv,
  feedAuth: FeedAuth | undefined,
  waitUntil: (promise: Promise<unknown>) => void
): KiloMcpUtsDeployment {
  const sources = feedReaderSources(config.feed, feedAuth);
  return {
    environment: config.environment,
    issuer: config.issuer,
    resource: config.resource,
    scopeRegistry: utsScopeEntry,
    orgPendingInteractionsEnabled: usesOrgPendingInteractions(env),
    sources: { jwks: sources.jwks, revocation: sources.feed, bootstrap: sources.bootstrap },
    delegation: createUtsTokenExchange({
      environment: config.environment,
      async callerToken(signal) {
        try {
          const token = await workerServiceTokensFor(config.sts, {
            brokerProof: brokerProofFromEnv(env, 'kilo-mcp', config.environment),
          }).get(
            { audience: 'uts', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
            { waitUntil },
            { signal }
          );
          signal.throwIfAborted();
          return { status: 'ok', token };
        } catch (error) {
          if (error instanceof ServiceTokenError && error.reason === 'denied') {
            return { status: 'denied' };
          }
          return {
            status: 'unavailable',
            retryAfterSeconds:
              error instanceof ServiceTokenError ? (error.retryAfterSeconds ?? 5) : 5,
          };
        }
      },
    }),
  };
}

const reader = createKiloMcpUts();

const PRM_CORS_HEADERS: Readonly<Record<string, string>> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'Content-Type, Accept',
};

export function utsMetadata(request: Request, env: McpUtsEnv): Response {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: PRM_CORS_HEADERS });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { ...PRM_CORS_HEADERS, allow: 'GET, HEAD, OPTIONS' },
    });
  }
  const config = configuration(env);
  if (config === null) {
    return Response.json({ error: 'server_error' }, { status: 503, headers: PRM_CORS_HEADERS });
  }
  if (request.url !== resourceMetadataUrlOf(config.resource)) {
    return new Response(null, { status: 404, headers: PRM_CORS_HEADERS });
  }
  const body = JSON.stringify({
    resource: config.resource,
    resource_name: 'Kilo MCP',
    resource_documentation: 'https://kilo.ai/docs/gateway/oauth',
    authorization_servers: [config.issuer],
    scopes_supported: [
      KILO_MCP_CATALOG_READ_SCOPE,
      KILO_MCP_CATALOG_INVOKE_SCOPE,
      ...(usesOrgPendingInteractions(env) ? [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE] : []),
    ],
    bearer_methods_supported: ['header'],
  });
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      ...PRM_CORS_HEADERS,
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

export async function readUtsRequest(
  request: Request,
  env: McpUtsEnv,
  ctx: ExecutionContext
): Promise<UtsForwardedAuth | Response | null> {
  const bearer = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!bearer || !isUtsBearer(bearer)) return null;
  const config = configuration(env);
  if (config === null) return misconfiguredResponse('uts_not_wired');
  const feedAuth = stsFeedAuthFromEnv(env, config.environment, 'kilo-mcp');
  const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
  const deployment = deploymentFor(config, env, feedAuth, waitUntil);
  return await runWithFeedAuthWaitUntil(feedAuth, waitUntil, async () => {
    const result = await reader.read(bearer, request, deployment, waitUntil);
    if (result.kind === 'refused') return result.response;
    const forwarded = reader.forwardedAuth(result.props, deployment, waitUntil);
    return {
      ...forwarded,
      kiloApiAuthorization: target =>
        runWithFeedAuthWaitUntil(feedAuth, waitUntil, () => forwarded.kiloApiAuthorization(target)),
    };
  });
}

export function utsChallenge(request: Request, env: McpUtsEnv, response: Response): Response {
  const config = configuration(env);
  if (config === null) return Response.json({ error: 'server_error' }, { status: 503 });
  const url = new URL(request.url);
  if (`${url.origin}${url.pathname}` !== config.resource) {
    return new Response(null, { status: 404 });
  }
  const headers = new Headers(response.headers);
  const providerChallenge = headers.get('www-authenticate') ?? '';
  const error = /(?:^Bearer\s+|,\s*)error="invalid_token"(?:\s*,|$)/i.test(providerChallenge)
    ? 'error="invalid_token", '
    : '';
  headers.set(
    'www-authenticate',
    `Bearer ${error}resource_metadata="${resourceMetadataUrlOf(config.resource)}", scope="${KILO_MCP_CATALOG_READ_SCOPE}"`
  );
  headers.set('cache-control', 'no-store');
  return new Response(response.body, { status: response.status, headers });
}

export function delegationRefusalResponse(
  request: Request,
  refusal: DelegationRefusal,
  presentedScope: string = KILO_MCP_CATALOG_READ_SCOPE
): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (refusal.reason === 'unavailable') {
    headers.set('retry-after', String(refusal.retryAfterSeconds));
    return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers });
  }
  const refresh = refusal.reason === 'invalid_grant';
  const error = refresh ? 'invalid_token' : 'insufficient_scope';
  const scope = refresh ? '' : `, scope="${presentedScope}"`;
  headers.set(
    'www-authenticate',
    `Bearer error="${error}"${scope}, resource_metadata="${resourceMetadataUrlOf(request.url)}"`
  );
  return Response.json({ error }, { status: refresh ? 401 : 403, headers });
}

export function mcpAuthorizationRoute(request: Request, env: McpUtsEnv): Response | null {
  const { pathname } = new URL(request.url);
  // Keep the literal pathname on the GET guard so `apps/web`'s
  // `trpc-parity-manifest.test.ts` static route scanner registers
  // `GET /.well-known/oauth-protected-resource/mcp`.
  if (pathname === '/.well-known/oauth-protected-resource/mcp' && request.method === 'GET') {
    return utsMetadata(request, env);
  }
  if (pathname === `${AUTH_PATHS.protectedResource}/mcp`) {
    return utsMetadata(request, env);
  }
  // UTS owns authorization: every legacy consent UI route, including the
  // pairing status poll and the org picker that would otherwise reach apps/web
  // device pairing, answers 404 rather than falling through to the legacy
  // consent handler. `/token` stays with the provider.
  if (
    pathname === AUTH_PATHS.authorize ||
    pathname === AUTH_PATHS.pairingStatus ||
    pathname === AUTH_PATHS.orgPicker ||
    pathname === AUTH_PATHS.register ||
    pathname === AUTH_PATHS.protectedResource
  ) {
    return new Response(null, { status: 404 });
  }
  return null;
}
