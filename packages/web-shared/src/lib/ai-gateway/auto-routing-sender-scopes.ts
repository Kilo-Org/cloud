import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { AUTO_ROUTING_ROUTE_CONTRACTS } from '@kilocode/sts-contracts';
import type { AutoRoutingSenderRoute } from './auto-routing-sender';

/**
 * Each sender route family's one scope request, derived from the canonical route contracts both
 * receivers also derive their `ROUTE_CONTRACTS` from.
 */
export const AUTO_ROUTING_SENDER_SCOPES = {
  decide: AUTO_ROUTING_ROUTE_CONTRACTS.decide.request,
  adminRead: AUTO_ROUTING_ROUTE_CONTRACTS.adminRead.request,
  adminWrite: AUTO_ROUTING_ROUTE_CONTRACTS.adminWrite.request,
  benchmarkRoutingTablesRead: AUTO_ROUTING_ROUTE_CONTRACTS.benchmarkRoutingTablesRead.request,
  benchmarkAdminRead: AUTO_ROUTING_ROUTE_CONTRACTS.benchmarkAdminRead.request,
  benchmarkAdminWrite: AUTO_ROUTING_ROUTE_CONTRACTS.benchmarkAdminWrite.request,
} as const satisfies Record<AutoRoutingSenderRoute, ServiceTokenRequest>;
