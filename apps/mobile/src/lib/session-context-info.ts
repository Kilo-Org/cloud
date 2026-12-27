import {
  calculateContextUsagePercentage,
  type ContextUsage,
} from '@kilocode/cloud-agent-sdk/context-usage';
import {
  buildContextLengthByProviderAndModel,
  resolveContextWindow,
} from '@kilocode/cloud-agent-sdk/model-context-lengths';

import { type SessionModelOption } from './hooks/use-session-model-options';

export type SessionContextInfo = {
  contextTokens: number;
  providerID: string;
  modelID: string;
  contextWindow: number | undefined;
  percentage: number | undefined;
};

// Pure resolver for the runtime context window. Gateway and CLI catalog values
// are resolved through the shared exact-identity resolver; conflicting
// duplicate identities are blacklisted there so callers never see an arbitrary
// guess.
export function resolveSessionContextInfo(
  contextUsage: ContextUsage | undefined,
  options: readonly SessionModelOption[]
): SessionContextInfo | undefined {
  if (!contextUsage) {
    return undefined;
  }

  const contextWindow = resolveContextWindowFromOptions(contextUsage, options);
  const percentage = calculateContextUsagePercentage(contextUsage.contextTokens, contextWindow);

  return {
    contextTokens: contextUsage.contextTokens,
    providerID: contextUsage.providerID,
    modelID: contextUsage.modelID,
    contextWindow,
    percentage,
  };
}

const EMPTY_CONTEXT_LENGTHS: ReadonlyMap<string, number> = new Map();

function isRecordable(option: SessionModelOption): option is SessionModelOption & {
  contextWindow: number;
} {
  if (option.unavailable) {
    return false;
  }
  if (option.contextWindow === undefined) {
    return false;
  }
  return Number.isFinite(option.contextWindow) && option.contextWindow > 0;
}

function resolveContextWindowFromOptions(
  contextUsage: ContextUsage,
  options: readonly SessionModelOption[]
): number | undefined {
  const providers: {
    id: string;
    models: { id: string; limits: { context: number } }[];
  }[] = [];

  for (const option of options) {
    if (isRecordable(option)) {
      const providerID =
        option.modelRef?.providerID ?? (option.showGatewayMetadata ? 'kilo' : null);
      const modelID = option.modelRef?.modelID ?? (option.showGatewayMetadata ? option.id : null);
      if (providerID && modelID) {
        providers.push({
          id: providerID,
          models: [{ id: modelID, limits: { context: option.contextWindow } }],
        });
      }
    }
  }

  return resolveContextWindow(
    contextUsage,
    EMPTY_CONTEXT_LENGTHS,
    buildContextLengthByProviderAndModel(providers)
  );
}
