import type { AutoRoutingDecisionResponse } from '@kilocode/auto-routing-contracts';
import { DecisionRoutingUsageSchema, type DecisionRoutingUsage } from '@kilocode/usage-contracts';
import { projectRoutingUsageMetadata } from '@kilocode/usage-contracts/auto-routing-usage-projection';
import { KILO_AUTO_EFFICIENT_MODEL, KILO_AUTO_FRONTIER_MODEL } from './index';

export function toRoutingUsageMetadata(
  autoModelId: string,
  response: AutoRoutingDecisionResponse | null
): DecisionRoutingUsage {
  if (
    (autoModelId !== KILO_AUTO_EFFICIENT_MODEL.id && autoModelId !== KILO_AUTO_FRONTIER_MODEL.id) ||
    response?.decision?.entry
  ) {
    return DecisionRoutingUsageSchema.parse({});
  }
  return projectRoutingUsageMetadata(response);
}
