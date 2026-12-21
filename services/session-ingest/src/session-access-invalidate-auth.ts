import { STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE } from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import type { MiddlewareHandler } from 'hono';
import {
  SESSION_INGEST_LEGACY_HEADER,
  SESSION_INGEST_LOCAL_ORIGIN,
  SESSION_INGEST_RECEIVER,
  SESSION_INGEST_RESOURCE_ORIGINS,
} from './internal-service-config';

/**
 * The credential of `POST /internal/session-access/invalidate` (design 6.5, D59): web's
 * `INTERNAL_API_SECRET` in `X-Internal-Secret` moved to an STS service token in
 * `Authorization: Bearer`, which is now this route's only credential. The other internal routes
 * stay on the shared secret and never read it.
 */

/**
 * The STS audience and scope of this route, granted to `web` only. The UTS user scopes under the
 * same audience (`session-ingest:sessions.*`) are a separate registry and never verify here.
 */
export const SESSION_INGEST_STS_AUDIENCE = STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE.audience;
export const SESSION_ACCESS_INVALIDATE_SCOPE = STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE.scope;

/** The one workload that sends to this route; STS grants its scope to it alone. */
export const INVALIDATE_SENDER = 'web';

/**
 * The contract of this route. The counter label is the one the internal routes have always
 * counted under, which saved queries and dashboards read; the legacy header is the one this
 * route's shared-secret arm read, so a request carrying both is refused.
 */
const ROUTE = {
  label: 'cloud_agent_internal',
  scope: SESSION_ACCESS_INVALIDATE_SCOPE,
  workloads: [INVALIDATE_SENDER],
  legacyHeader: SESSION_INGEST_LEGACY_HEADER,
} satisfies InternalRouteContract;

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. Production is the only
 * deployed origin; a local run names the local Worker, on loopback.
 */
function createReceiver() {
  return createInternalServiceReceiver({
    receiver: SESSION_INGEST_RECEIVER,
    audience: SESSION_INGEST_STS_AUDIENCE,
    routes: [ROUTE],
    resourceOrigins: SESSION_INGEST_RESOURCE_ORIGINS,
    localOrigin: SESSION_INGEST_LOCAL_ORIGIN,
  });
}

const metadataReceiver = createReceiver();

/** RFC 9728 protected-resource metadata path; every STS challenge names it. */
export const RESOURCE_METADATA_PATH = metadataReceiver.metadataPath;

/**
 * The deployment settings this receiver reads, only from the Worker's own configuration:
 * `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry.
 */
export type InvalidateCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

/**
 * `GET /.well-known/oauth-protected-resource`: the document the STS challenge names, from
 * configuration and code only; null when the STS environment is not configured, and the path
 * answers the Worker's ordinary 404.
 */
export function protectedResourceMetadata(env: InvalidateCredentialEnv): Response | null {
  return metadataReceiver.stsProtectedResourceMetadata(env);
}

/**
 * The guard of `POST /internal/session-access/invalidate`. Create it once at module scope: it
 * holds one STS verifier per environment, built on the first STS request, so its key set serves
 * every later request. A fresh guard (tests) builds its own key set.
 */
export function createInvalidateAuth<
  E extends { Bindings: InvalidateCredentialEnv },
>(): MiddlewareHandler<E> {
  const receiver = createReceiver();
  return async (c, next) => {
    const ctx = honoExecutionCtx(c);
    const refused = await receiver.admitSts(c.req.raw, c.env, ROUTE, {
      waitUntil: promise => ctx?.waitUntil(promise),
    });
    if (refused !== null) return refused;
    await next();
  };
}
