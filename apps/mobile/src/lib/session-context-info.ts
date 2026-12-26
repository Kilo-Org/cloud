import {
  calculateContextUsagePercentage,
  type ContextUsage,
} from '@kilocode/cloud-agent-sdk/context-usage';
import {
  buildContextLengthByProviderAndModel,
  type ProviderModelContextLength,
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

const EMPTY_CONTEXT_LENGTH_BY_MODEL_ID: ReadonlyMap<string, number> = new Map();

// Pure resolver for the runtime context window. Matches the Cloud Agent
// Gateway catalog only when the response reports `providerID === 'kilo'` and
// resolves a remote CLI response by exact provider+model identity. Conflicting
// duplicate exact identities are blacklisted so callers never see an arbitrary
// guess.
export function resolveSessionContextInfo(
  contextUsage: ContextUsage | undefined,
  options: readonly SessionModelOption[]
): SessionContextInfo | undefined {
  if (!contextUsage) {
    return undefined;
  }

  const contextWindow = resolveOptionContextWindow(contextUsage, options);
  const percentage = calculateContextUsagePercentage(contextUsage.contextTokens, contextWindow);

  return {
    contextTokens: contextUsage.contextTokens,
    providerID: contextUsage.providerID,
    modelID: contextUsage.modelID,
    contextWindow,
    percentage,
  };
}

function resolveOptionContextWindow(
  contextUsage: ContextUsage,
  options: readonly SessionModelOption[]
): number | undefined {
  const contextLengthByProviderAndModel = buildContextLengthByProviderAndModel(
    toProviderContextLengths(options)
  );
  return resolveContextWindow(
    contextUsage,
    EMPTY_CONTEXT_LENGTH_BY_MODEL_ID,
    contextLengthByProviderAndModel
  );
}

type ContextLengthModel = ProviderModelContextLength['models'][number];

function toProviderContextLengths(
  options: readonly SessionModelOption[]
): ProviderModelContextLength[] {
  const modelsByProvider = new Map<string, ContextLengthModel[]>();

  for (const option of options) {
    if (isRecordable(option)) {
      const providerID =
        option.modelRef?.providerID ?? (option.showGatewayMetadata ? 'kilo' : null);
      const modelID = option.modelRef?.modelID ?? (option.showGatewayMetadata ? option.id : null);
      if (providerID && modelID) {
        let models = modelsByProvider.get(providerID);
        if (!models) {
          models = [];
          modelsByProvider.set(providerID, models);
        }
        models.push({ id: modelID, limits: { context: option.contextWindow } });
      }
    }
  }

  return Array.from(modelsByProvider, ([id, models]) => ({ id, models }));
}

function isRecordable(option: SessionModelOption): option is SessionModelOption & {
  contextWindow: number;
} {
  return !option.unavailable && option.contextWindow !== undefined;
}
