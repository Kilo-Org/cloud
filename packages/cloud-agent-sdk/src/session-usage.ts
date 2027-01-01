import { kilo2PartPosition } from './kilo2-source-messages';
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

type TokenSource =
  | {
      input?: unknown;
      output?: unknown;
      reasoning?: unknown;
      cache?: { read?: unknown; write?: unknown } | null;
    }
  | null
  | undefined;

function validCount(count: unknown): number {
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 0;
}

function validStepCost(cost: unknown): number | undefined {
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

function isKilo2Message(message: SessionUsageMessage): boolean {
  return message.parts.some(
    part => typeof part.id === 'string' && kilo2PartPosition(message.info.id, part.id) !== undefined
  );
}

/**
 * Single source of truth for per-model session cost, step counts, and token
 * totals. Each assistant step-finish part is attributed to its routed model
 * (falling back to the message info). When a message has step-finish parts but
 * none carries a valid non-negative finite `cost`, a positive `info.cost` is
 * added to the first step-finish model entry, unless the message is a
 * non-Kilo2 message with a `task` tool part.
 *
 * Messages without step-finish parts use a single info-level step. Only
 * non-Kilo2 stepless `task` wrappers (where `isKilo2Message` returns false via
 * `kilo2PartPosition`) have their positive `info.cost` zeroed out to avoid
 * double-counting folded subagent cost, while their step and token counts are
 * still recorded. Kilo2 messages retain `info.cost` in both the step-finish
 * fallback and stepless paths.
 */
export function getSessionUsageSummary(
  messages: ReadonlyArray<SessionUsageMessage>
): SessionUsageSummary {
  const grouped = new Map<string, SessionUsageSummaryModel>();
  const tokens: SessionUsageSummaryTokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };

  const addStep = (
    providerID: string,
    modelID: string,
    costUsd: number,
    tokenSource: TokenSource
  ): SessionUsageSummaryModel => {
    const input = validCount(tokenSource?.input);
    const output = validCount(tokenSource?.output);
    const reasoning = validCount(tokenSource?.reasoning);
    const cacheRead = validCount(tokenSource?.cache?.read);
    const cacheWrite = validCount(tokenSource?.cache?.write);

    tokens.input += input;
    tokens.output += output;
    tokens.reasoning += reasoning;
    tokens.cacheRead += cacheRead;
    tokens.cacheWrite += cacheWrite;

    const key = `${providerID.length}:${providerID}${modelID}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.steps += 1;
      existing.costUsd += costUsd;
      existing.tokens.input += input;
      existing.tokens.output += output;
      existing.tokens.reasoning += reasoning;
      existing.tokens.cacheRead += cacheRead;
      existing.tokens.cacheWrite += cacheWrite;
      return existing;
    }

    const entry: SessionUsageSummaryModel = {
      providerID,
      modelID,
      steps: 1,
      costUsd,
      tokens: { input, output, reasoning, cacheRead, cacheWrite },
    };
    grouped.set(key, entry);
    return entry;
  };

  for (const message of messages) {
    const info = message.info;
    if (info.role !== 'assistant') continue;

    let hasTaskTool = false;
    let hasValidStepCost = false;
    let stepCount = 0;
    let fallbackEntry: SessionUsageSummaryModel | undefined;

    for (const part of message.parts) {
      const partType = part.type;
      if (partType === 'step-finish') {
        stepCount += 1;
        const routed = getStepFinishRoutedModel(part);
        const providerID = routed?.providerID ?? info.providerID;
        const modelID = routed?.modelID ?? info.modelID;
        const stepCost = validStepCost(part.cost);
        if (stepCost !== undefined) hasValidStepCost = true;
        const entry = addStep(providerID, modelID, stepCost ?? 0, part.tokens);
        fallbackEntry ??= entry;
      } else if (partType === 'tool' && part.tool === 'task') {
        hasTaskTool = true;
      }
    }

    if (stepCount > 0) {
      if (!hasValidStepCost && fallbackEntry) {
        const fallbackCost = validCount(info.cost);
        if (fallbackCost > 0 && (!hasTaskTool || isKilo2Message(message))) {
          fallbackEntry.costUsd += fallbackCost;
        }
      }
      continue;
    }

    const infoCost = validCount(info.cost);
    const foldedWrapper = infoCost > 0 && hasTaskTool && !isKilo2Message(message);
    addStep(info.providerID, info.modelID, foldedWrapper ? 0 : infoCost, info.tokens);
  }

  return { tokens, models: [...grouped.values()] };
}
