import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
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

const routes = {
  active: {
    label: 'active_sessions',
    scope: STS_SESSION_INGEST_ACTIVE_SESSIONS_READ.scope,
    workloads: ['web'],
    legacyHeader: 'X-Internal-Secret',
  },
  rename: {
    label: 'rename_notify',
    scope: STS_SESSION_INGEST_SESSION_RENAME_NOTIFY.scope,
    workloads: ['web'],
    legacyHeader: 'X-Internal-Secret',
  },
  workspaceUpdates: {
    label: 'workspace_updates_notify',
    scope: STS_SESSION_INGEST_WORKSPACE_UPDATES_NOTIFY.scope,
    workloads: ['web'],
    legacyHeader: 'X-Internal-Secret',
  },
} satisfies Record<string, InternalRouteContract>;

const serviceReceiver = createInternalServiceReceiver({
  receiver: 'session-ingest',
  audience: STS_SESSION_INGEST_ACTIVE_SESSIONS_READ.audience,
  routes: Object.values(routes),
  authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  resourcePath: '/api',
  resourceOrigins: { production: SESSION_INGEST_PRODUCTION_ORIGIN },
  localOrigin: 'http://localhost:8821',
  // A deployed production Worker requires STS without a selector: a missing or stale mode can
  // never fall open to the user bearer alone.
  production: env => env.STS_ENVIRONMENT === 'production',
});

/** The accept selector lives under this Worker's own name; the receiver reads the shared one. */
function receiverEnv(env: Env) {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: env.SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT,
    STS_ENVIRONMENT: env.STS_ENVIRONMENT,
    STS_ISSUER: env.STS_ISSUER,
    STS_ISSUER_SECONDARY: env.STS_ISSUER_SECONDARY,
  };
}

export const webRouteCredentialMetadataPath = serviceReceiver.metadataPath;

export function webRouteCredentialMetadata(env: Env): Response | null {
  return serviceReceiver.protectedResourceMetadata(receiverEnv(env));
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
    const refusal = await serviceReceiver.admit(
      c.req.raw,
      // The configured admission policy stays in force: `disabled`, an invalid value and a
      // legacy-only receiver all decide here, and the scoped arm never substitutes a mode.
      receiverEnv(c.env),
      routes[route],
      // Always keep the downstream user check. A switched sender must not silently succeed
      // with just its user assertion if the service receiver has not been switched yet. On the
      // selected scoped arm the legacy credential and its fallthrough are refused outright, so
      // a legacy-only receiver fails closed instead of admitting a UTS-only request.
      async () => {
        if (utsSelected) return unsupportedServiceBearer();
        if (!hasServiceBearer) return null;
        const response = unsupportedServiceBearer();
        return onRefusal?.(response, 'service_credential_not_supported') ?? response;
      },
      { waitUntil: promise => ctx?.waitUntil(promise), onRefusal }
    );
    return refusal ?? (await next());
  });
}
