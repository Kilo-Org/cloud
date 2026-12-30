import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import {
  AUTO_ROUTING_SENDER_ROUTES,
  type AutoRoutingSenderRoute,
} from './auto-routing-sender-routes';

/**
 * Each route family's one scope, derived from the shared route registry so the scope minted for a
 * request always matches its receiver (`services/auto-routing/src/auth.ts`,
 * `services/auto-routing-benchmark/src/auth.ts`).
 */
export const AUTO_ROUTING_SENDER_SCOPES = {
  decide: AUTO_ROUTING_SENDER_ROUTES.decide.scope,
  classify: AUTO_ROUTING_SENDER_ROUTES.classify.scope,
  adminRead: AUTO_ROUTING_SENDER_ROUTES.adminRead.scope,
  adminWrite: AUTO_ROUTING_SENDER_ROUTES.adminWrite.scope,
  benchmarkRoutingTablesRead: AUTO_ROUTING_SENDER_ROUTES.benchmarkRoutingTablesRead.scope,
  benchmarkAdminRead: AUTO_ROUTING_SENDER_ROUTES.benchmarkAdminRead.scope,
  benchmarkAdminWrite: AUTO_ROUTING_SENDER_ROUTES.benchmarkAdminWrite.scope,
} as const satisfies Record<AutoRoutingSenderRoute, ServiceTokenRequest>;
