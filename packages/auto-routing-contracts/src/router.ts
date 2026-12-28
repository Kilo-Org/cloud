import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import * as z from 'zod';

export const AUTO_ROUTERS = ['efficient', 'frontier'] as const;
export const AutoRouterSchema = z.enum(AUTO_ROUTERS);
export type AutoRouter = z.infer<typeof AutoRouterSchema>;
export const DEFAULT_AUTO_ROUTER: AutoRouter = 'efficient';

/** Gateway model ids for the built-in routers, derived from the canonical tier table. */
export const AUTO_ROUTER_MODEL_IDS = {
  efficient: KILO_AUTO_MODEL_TIERS.efficient.id,
  frontier: KILO_AUTO_MODEL_TIERS.frontier.id,
} as const satisfies Record<AutoRouter, string>;
export type AutoRouterModelId = (typeof AUTO_ROUTER_MODEL_IDS)[AutoRouter];
export const AutoRouterModelIdSchema = z.enum([
  AUTO_ROUTER_MODEL_IDS.efficient,
  AUTO_ROUTER_MODEL_IDS.frontier,
]);

export const AutoRoutingModeSchema = z.enum(['cost_per_accuracy', 'best_accuracy', 'cheapest']);
export type AutoRoutingMode = z.infer<typeof AutoRoutingModeSchema>;
export const DEFAULT_AUTO_ROUTING_MODE: AutoRoutingMode = 'cost_per_accuracy';
