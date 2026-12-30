import { getStepFinishRoutedModel } from './part-utils';
import type { MessageInfo, Part } from './types';

export type SessionUsageSummaryTokens = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type SessionUsageSummaryModel = {
  providerID: string;
  modelID: string;
  steps: number;
  costUsd: number;
  tokens: SessionUsageSummaryTokens;
};

export type SessionUsageSummary = {
  tokens: SessionUsageSummaryTokens;
  models: SessionUsageSummaryModel[];
};

type SessionUsageMessage = {
  info: MessageInfo;
  parts: ReadonlyArray<Part>;
};

type TokenSource = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};

function validCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function sanitizeTokens(tokens: TokenSource): SessionUsageSummaryTokens {
  return {
    input: validCount(tokens.input),
    output: validCount(tokens.output),
    reasoning: validCount(tokens.reasoning),
    cacheRead: validCount(tokens.cache.read),
    cacheWrite: validCount(tokens.cache.write),
  };
}

function hasTaskToolPart(parts: ReadonlyArray<Part>): boolean {
  for (const part of parts) {
    if (part.type === 'tool' && part.tool === 'task') return true;
  }
  return false;
}

/**
 * Single source of truth for per-model session cost, step counts, and token
 * totals. Each assistant step-finish part is attributed to its routed model
 * (falling back to the message info); messages without step-finish parts use a
 * single info-level step, except stepless `task` wrappers whose folded subagent
 * cost is excluded to avoid double-counting.
 */
export function getSessionUsageSummary(
  messages: ReadonlyArray<SessionUsageMessage>
): SessionUsageSummary {
  const grouped = new Map<string, SessionUsageSummaryModel>();

  const addStep = (
    providerID: string,
    modelID: string,
    costUsd: number,
    tokens: SessionUsageSummaryTokens
  ) => {
    const key = JSON.stringify([providerID, modelID]);
    const existing = grouped.get(key);
    if (existing) {
      existing.steps += 1;
      existing.costUsd += costUsd;
      existing.tokens.input += tokens.input;
      existing.tokens.output += tokens.output;
      existing.tokens.reasoning += tokens.reasoning;
      existing.tokens.cacheRead += tokens.cacheRead;
      existing.tokens.cacheWrite += tokens.cacheWrite;
    } else {
      grouped.set(key, {
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { ...tokens },
      });
    }
  };

  for (const message of messages) {
    if (message.info.role !== 'assistant') continue;
    const info = message.info;
    const stepFinishParts = message.parts.filter(part => part.type === 'step-finish');

    if (stepFinishParts.length > 0) {
      for (const part of stepFinishParts) {
        if (part.type !== 'step-finish') continue;
        const routed = getStepFinishRoutedModel(part);
        addStep(
          routed?.providerID ?? info.providerID,
          routed?.modelID ?? info.modelID,
          validCount(part.cost),
          sanitizeTokens(part.tokens)
        );
      }
      continue;
    }

    addStep(
      info.providerID,
      info.modelID,
      hasTaskToolPart(message.parts) ? 0 : validCount(info.cost),
      sanitizeTokens(info.tokens)
    );
  }

  const models = [...grouped.values()];
  const tokens: SessionUsageSummaryTokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  for (const model of models) {
    tokens.input += model.tokens.input;
    tokens.output += model.tokens.output;
    tokens.reasoning += model.tokens.reasoning;
    tokens.cacheRead += model.tokens.cacheRead;
    tokens.cacheWrite += model.tokens.cacheWrite;
  }

  return { tokens, models };
}
