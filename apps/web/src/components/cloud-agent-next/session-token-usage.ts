import { getSessionUsageSummary, type StoredMessage } from '@kilocode/cloud-agent-sdk';

export type SessionTokenUsage = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type SessionModelUsage = {
  providerID: string;
  modelID: string;
  costUsd: number;
  tokens: SessionTokenUsage;
};

export type SessionUsage = {
  tokens: SessionTokenUsage;
  models: SessionModelUsage[];
};

export function getSessionUsage(messages: ReadonlyArray<StoredMessage>): SessionUsage {
  const summary = getSessionUsageSummary(messages);
  return {
    tokens: summary.tokens,
    models: summary.models.map(({ providerID, modelID, costUsd, tokens }) => ({
      providerID,
      modelID,
      costUsd,
      tokens,
    })),
  };
}

export function getSessionTokenUsage(messages: ReadonlyArray<StoredMessage>): SessionTokenUsage {
  return getSessionUsageSummary(messages).tokens;
}
