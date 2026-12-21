import * as z from 'zod';
import { KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';

export { KILO_AUTO_MODEL_NAMESPACE_PREFIX };

export const AUTO_ROUTERS = ['efficient', 'frontier'] as const;
export const AutoRouterSchema = z.enum(AUTO_ROUTERS);
export type AutoRouter = z.infer<typeof AutoRouterSchema>;
export const DEFAULT_AUTO_ROUTER: AutoRouter = 'efficient';

type AutoRouterModelIdValue = `${typeof KILO_AUTO_MODEL_NAMESPACE_PREFIX}${AutoRouter}`;

export function autoRouterModelId(router: AutoRouter): AutoRouterModelIdValue {
  return `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}${router}`;
}

/** Built-in auto-router model IDs, derived from {@link AUTO_ROUTERS} in order. */
export const AUTO_ROUTER_MODEL_IDS = AUTO_ROUTERS.map(autoRouterModelId) as unknown as readonly [
  AutoRouterModelIdValue,
  ...AutoRouterModelIdValue[],
];

export const AutoRouterModelIdSchema = z.enum(AUTO_ROUTER_MODEL_IDS);
export type AutoRouterModelId = z.infer<typeof AutoRouterModelIdSchema>;

export function parseAutoRouterModelId(value: string): AutoRouter | null {
  return AUTO_ROUTERS.find(router => autoRouterModelId(router) === value) ?? null;
}

export const AutoRoutingModeSchema = z.enum(['cost_per_accuracy', 'best_accuracy', 'cheapest']);
export type AutoRoutingMode = z.infer<typeof AutoRoutingModeSchema>;
export const DEFAULT_AUTO_ROUTING_MODE: AutoRoutingMode = 'cost_per_accuracy';
