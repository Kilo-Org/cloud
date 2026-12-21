import {
  STS_SESSION_INGEST_ACTIVE_SESSIONS_READ,
  STS_SESSION_INGEST_SESSION_RENAME_NOTIFY,
  STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY,
} from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { createMiddleware } from 'hono/factory';
import type { Env } from './env';
import { requestContext } from './request-context';
import {
  isActiveSessionsRead,
  observeActiveSessionsAuthRefusal,
} from './active-sessions-auth-observation';
import {
  SESSION_INGEST_LEGACY_HEADER,
  SESSION_INGEST_LOCAL_ORIGIN,
  SESSION_INGEST_RECEIVER,
  SESSION_INGEST_RESOURCE_ORIGINS,
} from './internal-service-config';

const routes = {
  active: {
    label: 'active_sessions',
    scope: STS_SESSION_INGEST_ACTIVE_SESSIONS_READ.scope,
    workloads: ['web'],
    legacyHeader: SESSION_INGEST_LEGACY_HEADER,
  },
  rename: {
    label: 'rename_notify',
    scope: STS_SESSION_INGEST_SESSION_RENAME_NOTIFY.scope,
    workloads: ['web'],
    legacyHeader: SESSION_INGEST_LEGACY_HEADER,
  },
  workspaceUpdates: {
    label: 'workspace_updates_notify',
    scope: STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY.scope,
    workloads: ['web'],
    legacyHeader: SESSION_INGEST_LEGACY_HEADER,
  },
} satisfies Record<string, InternalRouteContract>;

const serviceReceiver = createInternalServiceReceiver({
  receiver: SESSION_INGEST_RECEIVER,
  audience: STS_SESSION_INGEST_ACTIVE_SESSIONS_READ.audience,
  routes: Object.values(routes),
  authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  resourcePath: '/api',
  resourceOrigins: SESSION_INGEST_RESOURCE_ORIGINS,
  localOrigin: SESSION_INGEST_LOCAL_ORIGIN,
});

function requiresSts(env: Env): boolean {
  return env.WORKER_ENV === 'production' || env.STS_ENVIRONMENT === 'production';
}

function hasLocalIssuer(env: Env): boolean {
  return env.STS_ENVIRONMENT === 'development' && !!env.STS_ISSUER;
}

export const webRouteCredentialMetadataPath = serviceReceiver.metadataPath;

export function webRouteCredentialMetadata(env: Env): Response | null {
  return requiresSts(env) || hasLocalIssuer(env)
    ? serviceReceiver.stsProtectedResourceMetadata(env)
    : null;
}

function unsupportedServiceBearer(): Response {
  return Response.json(
    { success: false, error: 'Unauthorized' },
    { status: 401, headers: { 'cache-control': 'no-store' } }
  );
}

export function requireWebRouteCredential(route: keyof typeof routes, method: 'GET' | 'POST') {
  return createMiddleware<{ Bindings: Env; Variables: { utsRoute?: string } }>(async (c, next) => {
    // A selected UTS user arm still needs the route's workload proof, and only the
    // STS proof: a legacy shared secret never stands in for it on that arm.
    const utsSelected = c.get('utsRoute') !== undefined;
    const hasServiceBearer = c.req.raw.headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
    // Hono also dispatches HEAD to GET. The service scope is for the explicit method only.
    if (hasServiceBearer && c.req.raw.method !== method) return unsupportedServiceBearer();
    const ctx = requestContext(c);
    const onRefusal = isActiveSessionsRead(c.req.method, c.req.path)
      ? observeActiveSessionsAuthRefusal
      : undefined;
    if (requiresSts(c.env) || (hasServiceBearer && hasLocalIssuer(c.env))) {
      const refusal = await serviceReceiver.admitSts(c.req.raw, c.env, routes[route], {
        waitUntil: promise => ctx?.waitUntil(promise),
        onRefusal,
      });
      return refusal ?? (await next());
    }
    if (utsSelected || hasServiceBearer) {
      const response = unsupportedServiceBearer();
      return onRefusal?.(response, 'service_credential_not_supported') ?? response;
    }
    return next();
  });
}
