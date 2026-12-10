import { stsIssuerForEnvironment } from '@kilocode/web-shared/lib/sts-deployment';
import {
  AUTO_ROUTING_BENCHMARK_WORKER_URL,
  AUTO_ROUTING_WORKER_URL,
} from '@kilocode/web-shared/lib/config.server';
import {
  resolveServiceSenderAuth,
  type ServiceSenderRefusal,
  type VercelRuntime,
} from '@kilocode/web-shared/lib/service-sender-auth';
import type { StsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  isAutoRoutingReceiverOrigin,
  type AutoRoutingCredential,
  type AutoRoutingReceiverEnvironment,
  type AutoRoutingSender,
  type AutoRoutingSenderRoute,
} from './auto-routing-sender';

/**
 * The AI Gateway's auto-routing sender (`auto-routing-sender.ts`), installed by
 * `apps/ai-gateway/src/instrumentation.ts`. Both receivers admit only the scoped STS token in
 * every environment, so its two edges always send one:
 * - `POST /decide` on auto-routing, scope `auto-routing:decide`;
 * - the benchmark routing-table reads, scope `auto-routing-benchmark:routing-tables.read`.
 * Each token is minted with the deployment's Vercel identity and goes only to the receiver's own
 * origin; the shared secret is never read, and a missing token never falls back to it. Both
 * Workers serve production only, so Vercel production mints from production STS and a process
 * outside Vercel (local development) from `LOCAL_STS_ISSUER`, the issuer the local Worker on
 * loopback verifies; the staging custom environment and previews send nothing. STS grants these
 * scopes to the `ai-gateway` workload, so a build without `KILO_STS_WORKLOAD=ai-gateway` (inlined
 * by `apps/ai-gateway/next.config.mjs`) sends nothing rather than ask for a token it cannot hold.
 * Every other route keeps the secret: the gateway has no edge there.
 *
 * This module imports no STS code, so a process that never sends one never loads the token client
 * or the Vercel OIDC exchange; `auto-routing-sender-sts.ts` holds them and is imported only for an
 * STS send. The STS environment and the URL rule are `service-sender-auth.ts`'s.
 */
type GatewayEdgeName = 'auto-routing' | 'auto-routing-benchmark';

const GATEWAY_EDGES: Partial<Record<AutoRoutingSenderRoute, GatewayEdgeName>> = {
  decide: 'auto-routing',
  benchmarkRoutingTablesRead: 'auto-routing-benchmark',
};

export type GatewaySenderFailure =
  /** The switch value, the deployment or the configured Worker URL refuses `sts`. */
  | ServiceSenderRefusal
  /** `sts` outside the `ai-gateway` build, which alone holds these scopes. */
  | 'not_ai_gateway'
  /** The request URL is not the receiver's origin in this deployment's STS environment. */
  | 'origin_mismatch'
  /** The request's deadline ended before a token arrived; the mint runs on under `waitUntil`. */
  | 'token_deadline'
  /** STS refused the token; a policy, identity or registry change fixes it, waiting does not. */
  | 'token_denied'
  /** STS gave no token, or the transport failed; a later request may succeed. */
  | 'token_unavailable';

/** One switch, resolved once when the sender is built. */
type GatewayEdge =
  | {
      kind: 'sts';
      /** The receiver origin set: production, or the local Worker on loopback. */
      environment: AutoRoutingReceiverEnvironment;
      /** The STS issuer this deployment mints from. */
      issuer: string;
    }
  | { kind: 'unavailable'; reason: GatewaySenderFailure };

function resolveEdge(url: string, runtime: VercelRuntime): GatewayEdge {
  const sender = resolveServiceSenderAuth({ auth: 'sts', url, runtime });
  // `auth: 'sts'` never resolves the legacy credential, so anything else is a refusal.
  if (sender.kind !== 'sts') {
    return {
      kind: 'unavailable',
      reason: sender.kind === 'refused' ? sender.reason : 'invalid_auth',
    };
  }
  // Literal `process.env` access, so Next inlines the value `apps/ai-gateway/next.config.mjs`
  // sets at build time (`web-internal-sts.ts` does the same).
  if (process.env.KILO_STS_WORKLOAD !== 'ai-gateway') {
    return { kind: 'unavailable', reason: 'not_ai_gateway' };
  }
  if (sender.environment === 'production') {
    return {
      kind: 'sts',
      environment: 'production',
      issuer: stsIssuerForEnvironment('production'),
    };
  }
  // Local development sends to the local Worker on loopback, and that Worker verifies only the
  // loopback issuer `sts-local` serves, never the hosted staging STS.
  return { kind: 'sts', environment: 'staging', issuer: stsIssuerForEnvironment('development') };
}

/** Reported once per switch and reason per process: decide and the table reads are hot paths. */
const reported = new Set<string>();

function unavailable(
  edge: GatewayEdgeName,
  reason: GatewaySenderFailure,
  detail: { failure?: StsTokenFailure } = {}
): AutoRoutingCredential {
  const key = `${edge} ${reason}`;
  if (!reported.has(key)) {
    reported.add(key);
    // The receiver and the reason; never the token, the secret or an error message.
    console.warn('[auto-routing-gateway-sender] no credential; request not sent', {
      edge,
      reason,
      ...detail,
    });
  }
  const tokenFailure =
    reason === 'token_deadline' || reason === 'token_denied' || reason === 'token_unavailable';
  return { kind: 'unavailable', reason: tokenFailure ? 'token_unavailable' : 'misconfigured' };
}

/**
 * The gateway's sender. Both switches are resolved once, here; a request only checks its
 * destination and reads the token. A held token is a memory read; a cold one waits for one mint
 * until the request's `signal` aborts, after which the mint runs on under `waitUntil` for a later
 * request. The token client renews a held token in the background at 80% of its lifetime, so a
 * warm instance never waits.
 */
export function createGatewayAutoRoutingSender(
  runtime: VercelRuntime = process.env
): AutoRoutingSender {
  const edges: Record<GatewayEdgeName, GatewayEdge> = {
    'auto-routing': resolveEdge(AUTO_ROUTING_WORKER_URL, runtime),
    'auto-routing-benchmark': resolveEdge(AUTO_ROUTING_BENCHMARK_WORKER_URL, runtime),
  };
  return async (route, { url, signal }) => {
    const edgeName = GATEWAY_EDGES[route];
    if (edgeName === undefined) return { kind: 'unavailable', reason: 'misconfigured' };
    const edge = edges[edgeName];
    if (edge.kind === 'unavailable') return unavailable(edgeName, edge.reason);
    if (!isAutoRoutingReceiverOrigin(route, url, edge.environment)) {
      return unavailable(edgeName, 'origin_mismatch');
    }
    // Loaded only under `sts`, so a `legacy` deployment never evaluates the token client, the STS
    // contracts or the Vercel OIDC exchange on the decide and routing-table paths.
    const { autoRoutingSenderToken } = await import('./auto-routing-sender-sts');
    const read = await autoRoutingSenderToken(edge.issuer, route, signal);
    switch (read.kind) {
      case 'token':
        return { kind: 'sts', authorization: `Bearer ${read.token}` };
      case 'deadline':
        return unavailable(edgeName, 'token_deadline');
      case 'failed':
        return unavailable(
          edgeName,
          read.failure.reason === 'denied' ? 'token_denied' : 'token_unavailable',
          { failure: read.failure }
        );
    }
  };
}
