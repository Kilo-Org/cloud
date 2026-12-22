import {
  AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
  AUTO_ROUTING_PRODUCTION_ORIGIN,
} from '@kilocode/auto-routing-contracts';
import { isLoopbackHostname } from '../loopback-host';

/**
 * The credential the shared auto-routing clients (`auto-routing-decision.ts`,
 * `auto-routing-admin-client.ts`, `auto-routing-benchmark-admin-client.ts`) present to the
 * auto-routing and auto-routing-benchmark Workers (design 6.5, decision D59: the shared
 * `INTERNAL_API_SECRET` bearer moves to an STS service token, one scope per route family).
 *
 * The clients run in two apps, so the app chooses the credential, never the request: each app's
 * `instrumentation.ts` installs its own sender.
 * - `apps/web` installs `apps/web/src/lib/auto-routing-sender.ts`.
 * - `apps/ai-gateway` installs `auto-routing-gateway-sender.ts`.
 * Both receivers admit only their scoped STS token, so a route the installed sender serves gets
 * one. A route it does not serve is not sent at all, and a process that installs none (scripts,
 * tests) sends nothing: only a sender can mint the token, and nothing falls back to the secret.
 */

/**
 * The route families of both receivers, as their `GOVERNED_ROUTES` name them (the benchmark's
 * prefixed `benchmark`); each maps to one scope (`auto-routing-sender-scopes.ts`).
 */
export type AutoRoutingSenderRoute =
  | 'decide'
  | 'adminRead'
  | 'adminWrite'
  | 'benchmarkRoutingTablesRead'
  | 'benchmarkAdminRead'
  | 'benchmarkAdminWrite';

/**
 * Each receiver's production origin, shared with its `RESOURCE_ORIGINS`
 * (`services/auto-routing/src/auth.ts`, `services/auto-routing-benchmark/src/auth.ts`): the only
 * place either app's sender sends a production STS token. In development the sender only talks
 * to the local Worker on loopback, whose dev-stack port carries the worktree's offset.
 */
const RECEIVER_PRODUCTION_ORIGINS = {
  'auto-routing': AUTO_ROUTING_PRODUCTION_ORIGIN,
  'auto-routing-benchmark': AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
} as const;

/** The STS environments the receivers serve. */
export type AutoRoutingReceiverEnvironment = 'production' | 'development';

/** A loopback `http://<loopback>:<port>` origin, worktree offset included. */
function isLoopbackOrigin(url: URL): boolean {
  return url.protocol === 'http:' && url.port !== '' && isLoopbackHostname(url.hostname);
}

/** Whether `url` is a destination the route's receiver admits in `environment`. */
export function isAutoRoutingReceiverOrigin(
  route: AutoRoutingSenderRoute,
  url: URL,
  environment: AutoRoutingReceiverEnvironment
): boolean {
  if (environment === 'development') return isLoopbackOrigin(url);
  const receiver = route.startsWith('benchmark') ? 'auto-routing-benchmark' : 'auto-routing';
  return url.origin === RECEIVER_PRODUCTION_ORIGINS[receiver];
}

export type AutoRoutingCredential =
  /** `authorization` is the complete `Authorization` header value of an STS service token. */
  | { kind: 'sts'; authorization: string }
  /**
   * Send nothing: the switch or its destination is invalid (`misconfigured`), or no token arrived
   * before the request's deadline or STS gave none (`token_unavailable`). Never the secret.
   */
  | { kind: 'unavailable'; reason: 'misconfigured' | 'token_unavailable' };

/**
 * One app's sender. `url` is the exact request destination; `signal` is the request's own deadline,
 * which also bounds a cold mint.
 */
export type AutoRoutingSender = (
  route: AutoRoutingSenderRoute,
  request: { url: URL; signal?: AbortSignal }
) => Promise<AutoRoutingCredential>;

declare global {
  // Next.js evaluates a module once per bundle layer, so a sender an app installs from
  // `instrumentation.ts` reaches its route handlers only through a process-wide slot.
  var __kilocodeAutoRoutingSender: AutoRoutingSender | undefined;
}

/** Called once per process, from the `instrumentation.ts` of `apps/web` or `apps/ai-gateway`. */
export function installAutoRoutingSender(sender: AutoRoutingSender): void {
  globalThis.__kilocodeAutoRoutingSender = sender;
}

let noSenderReported = false;

/**
 * The credential of one request: the installed sender's, else nothing. Both receivers admit only
 * their scoped STS token, so a process that installs no sender has no credential any receiver
 * accepts; it reports the missing installation once per process instead of sending the secret.
 */
export async function autoRoutingCredential(
  route: AutoRoutingSenderRoute,
  request: { url: URL; signal?: AbortSignal }
): Promise<AutoRoutingCredential> {
  const sender = globalThis.__kilocodeAutoRoutingSender;
  if (sender !== undefined) return sender(route, request);
  if (!noSenderReported) {
    noSenderReported = true;
    console.error(
      '[auto-routing-sender] this process installed no auto-routing sender; requests not sent'
    );
  }
  return { kind: 'unavailable', reason: 'misconfigured' };
}
