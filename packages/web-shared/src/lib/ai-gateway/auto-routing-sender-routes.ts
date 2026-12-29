import {
  AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
  AUTO_ROUTING_PRODUCTION_ORIGIN,
} from '@kilocode/auto-routing-contracts';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import {
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  STS_AUTO_ROUTING_DECIDE,
  STS_AUTO_ROUTING_CLASSIFY,
} from '@kilocode/sts-contracts';

/**
 * The route families of both auto-routing receivers, as their `GOVERNED_ROUTES` name them (the
 * benchmark's prefixed `benchmark`).
 */
export type AutoRoutingSenderRoute =
  | 'decide'
  | 'classify'
  | 'adminRead'
  | 'adminWrite'
  | 'benchmarkRoutingTablesRead'
  | 'benchmarkAdminRead'
  | 'benchmarkAdminWrite';

export type AutoRoutingReceiver = 'auto-routing' | 'auto-routing-benchmark';

/**
 * Each receiver's production origin, shared with its `RESOURCE_ORIGINS`
 * (`services/auto-routing/src/auth.ts`, `services/auto-routing-benchmark/src/auth.ts`): the only
 * place either app's sender sends a production STS token.
 */
export const AUTO_ROUTING_RECEIVER_PRODUCTION_ORIGINS = {
  'auto-routing': AUTO_ROUTING_PRODUCTION_ORIGIN,
  'auto-routing-benchmark': AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
} as const satisfies Record<AutoRoutingReceiver, string>;

export type AutoRoutingSenderRouteEntry = {
  readonly receiver: AutoRoutingReceiver;
  readonly productionOrigin: string;
  readonly scope: ServiceTokenRequest;
};

function routeEntry<R extends AutoRoutingReceiver, S extends ServiceTokenRequest>(
  receiver: R,
  scope: S
): {
  receiver: R;
  productionOrigin: (typeof AUTO_ROUTING_RECEIVER_PRODUCTION_ORIGINS)[R];
  scope: S;
} {
  return {
    receiver,
    productionOrigin: AUTO_ROUTING_RECEIVER_PRODUCTION_ORIGINS[receiver],
    scope,
  };
}

/**
 * The single registry of each auto-routing route family's receiver, production origin and STS
 * scope. Origin validation, sender routing and token minting all derive from these entries so
 * they cannot disagree for the same route.
 */
export const AUTO_ROUTING_SENDER_ROUTES = {
  decide: routeEntry('auto-routing', STS_AUTO_ROUTING_DECIDE),
  classify: routeEntry('auto-routing', STS_AUTO_ROUTING_CLASSIFY),
  adminRead: routeEntry('auto-routing', STS_AUTO_ROUTING_ADMIN_READ),
  adminWrite: routeEntry('auto-routing', STS_AUTO_ROUTING_ADMIN_WRITE),
  benchmarkRoutingTablesRead: routeEntry(
    'auto-routing-benchmark',
    STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ
  ),
  benchmarkAdminRead: routeEntry('auto-routing-benchmark', STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ),
  benchmarkAdminWrite: routeEntry('auto-routing-benchmark', STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE),
} as const satisfies Record<AutoRoutingSenderRoute, AutoRoutingSenderRouteEntry>;
