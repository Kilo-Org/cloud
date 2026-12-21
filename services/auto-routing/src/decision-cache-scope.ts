import type { AutoRouter } from '@kilocode/auto-routing-contracts';

// A platform router name, or the custom router scope from customRouterDecisionScope.
export type DecisionScope = AutoRouter | `custom:${string}`;

export function customRouterDecisionScope(routerId: string): DecisionScope {
  return `custom:${routerId}`;
}

// The single Durable Object naming rule shared by decision-cache reads/writes and classifier
// usage/retry writes. Both must resolve to the same object for a given scope and conversation.
export function decisionCacheObjectName(scope: DecisionScope, conversationKey: string): string {
  return `${scope}:${conversationKey}`;
}
