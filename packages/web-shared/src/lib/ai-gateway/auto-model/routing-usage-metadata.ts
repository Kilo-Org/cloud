import type { AutoRoutingDecisionResponse } from '@kilocode/auto-routing-contracts';
import { DecisionRoutingUsageSchema, type DecisionRoutingUsage } from '@kilocode/usage-contracts';
import { projectRoutingUsageMetadata } from '@kilocode/usage-contracts/auto-routing-usage-projection';

export function toRoutingUsageMetadata(
  autoModelId: string,
  response: AutoRoutingDecisionResponse | null
): DecisionRoutingUsage {
  if (
    (autoModelId !== 'kilo-auto/efficient' && autoModelId !== 'kilo-auto/frontier') ||
    response?.decision?.entry
  ) {
    return DecisionRoutingUsageSchema.parse({});
  }
  return projectRoutingUsageMetadata(response);
}
