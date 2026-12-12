import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import type { MiddlewareHandler } from 'hono';

/**
 * The credential of `POST /internal/cloud-agent/live-state`. Cloud Agent Next's Session DO used
 * to publish wakeup, activity, sandbox and roster frames over the `SESSION_INGEST` service
 * binding, which the cutover removes. This route replaces it with one bounded HTTP POST authorized
 * by a dedicated STS workload scope granted only to `cloud-agent-next`: the retired binding
 * admitted any caller that could reach it, while the browser fan-out must prove that Cloud Agent
 * Next produced the frame.
 */

/**
 * The STS audience and scope of this route, granted to `cloud-agent-next` only. The UTS user
 * scopes under the same audience (`session-ingest:sessions.*`) are a separate registry and never
 * verify as STS tokens.
 */
export const LIVE_STATE_STS_AUDIENCE = STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE.audience;
export const CLOUD_AGENT_LIVE_STATE_SCOPE = STS_SESSION_INGEST_CLOUD_AGENT_LIVE_STATE.scope;

/** The one workload that sends to this route; STS grants its scope to it alone. */
export const LIVE_STATE_SENDER = 'cloud-agent-next';

/**
 * The contract of this route. It has no legacy shared-secret arm: the route never existed before
 * this cutover, so there is no old credential to keep working and no `legacyHeader`.
 */
const ROUTE = {
  label: 'cloud_agent_live_state',
  scope: CLOUD_AGENT_LIVE_STATE_SCOPE,
  workloads: [LIVE_STATE_SENDER],
} satisfies InternalRouteContract;

/**
 * The deployment settings the receiver reads, only from the Worker's own configuration:
 * `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry.
 */
export type LiveStateCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. Production is the only
 * deployed origin; a local run names the local Worker, on loopback.
 */
function createReceiver() {
  return createInternalServiceReceiver({
    receiver: 'session-ingest',
    audience: LIVE_STATE_STS_AUDIENCE,
    routes: [ROUTE],
    resourceOrigins: { production: SESSION_INGEST_PRODUCTION_ORIGIN },
    localOrigin: 'http://localhost:8821',
  });
}

/** The route's guard. Build it once at module scope so its verifier and key set are reused. */
export function createLiveStateAuth<
  E extends { Bindings: LiveStateCredentialEnv },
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
