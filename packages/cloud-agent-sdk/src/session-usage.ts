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

type CachedModelUsage = {
  key: string;
  providerID: string;
  modelID: string;
  steps: number;
  costUsd: number;
  tokens: SessionUsageSummaryTokens;
};

type MessageUsageContribution = {
  tokens: SessionUsageSummaryTokens;
  models: CachedModelUsage[];
};

type CachedMessageUsage = {
  info: MessageInfo;
  parts: ReadonlyArray<Part>;
  partsLength: number;
  expiresAt: number;
  contribution: MessageUsageContribution | null;
};

type SessionUsageCache = {
  /** Weak keys discard replaced streaming messages once no state references them. */
  entries: WeakMap<SessionUsageMessage, CachedMessageUsage>;
  lastAccess: number;
};

const SESSION_USAGE_CACHE_TTL_MS = 60_000;
const SESSION_USAGE_CACHE_MAX_SESSIONS = 64;

/**
 * Per-session message contributions keyed by message object identity. Weak
 * keys let replaced streaming messages be collected, sessions are bounded with
 * LRU eviction and a fixed TTL, and each session can be dropped independently.
 */
const sessionUsageCaches = new Map<string, SessionUsageCache>();

/** Drop cached message contributions, optionally only those read for one session. */
export function clearSessionUsageCache(sessionID?: string): void {
  if (sessionID === undefined) {
    sessionUsageCaches.clear();
    return;
  }
  sessionUsageCaches.delete(sessionID);
}

function sweepExpiredSessionUsageCaches(now: number): void {
  // Map insertion order is LRU order, so the oldest entries expire first.
  for (const [sessionID, cache] of sessionUsageCaches) {
    if (now - cache.lastAccess < SESSION_USAGE_CACHE_TTL_MS) break;
    sessionUsageCaches.delete(sessionID);
  }
}

function sessionUsageCacheForSession(
  sessionID: string,
  now: number
): WeakMap<SessionUsageMessage, CachedMessageUsage> {
  sweepExpiredSessionUsageCaches(now);
  let cache = sessionUsageCaches.get(sessionID);
  if (cache) {
    // Refresh insertion order so eviction drops the least recently used session.
    sessionUsageCaches.delete(sessionID);
  } else {
    cache = { entries: new WeakMap<SessionUsageMessage, CachedMessageUsage>(), lastAccess: now };
  }
  cache.lastAccess = now;
  sessionUsageCaches.set(sessionID, cache);
  while (sessionUsageCaches.size > SESSION_USAGE_CACHE_MAX_SESSIONS) {
    const oldest = sessionUsageCaches.keys().next();
    if (oldest.done) break;
    sessionUsageCaches.delete(oldest.value);
  }
  return cache.entries;
}

function zeroTokens(): SessionUsageSummaryTokens {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

function validCount(count: unknown): number {
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 0;
}

function validStepCost(cost: unknown): number | undefined {
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

function isKilo2Message(messageID: string, parts: ReadonlyArray<Part>): boolean {
  return parts.some(
    part => typeof part.id === 'string' && kilo2PartPosition(messageID, part.id) !== undefined
  );
}

function computeMessageUsage(
  info: MessageInfo,
  parts: ReadonlyArray<Part>
): MessageUsageContribution | null {
  if (info.role !== 'assistant') return null;

  const tokens = zeroTokens();
  let singleEntry: CachedModelUsage | undefined;
  let singleKey = '';
  let grouped: Map<string, CachedModelUsage> | undefined;

  const addStep = (
    providerID: string,
    modelID: string,
    costUsd: number,
    tokenSource: TokenSource
  ): CachedModelUsage => {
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
    if (grouped) {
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
      const entry: CachedModelUsage = {
        key,
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { input, output, reasoning, cacheRead, cacheWrite },
      };
      grouped.set(key, entry);
      return entry;
    }

    if (singleEntry) {
      if (singleKey === key) {
        singleEntry.steps += 1;
        singleEntry.costUsd += costUsd;
        singleEntry.tokens.input += input;
        singleEntry.tokens.output += output;
        singleEntry.tokens.reasoning += reasoning;
        singleEntry.tokens.cacheRead += cacheRead;
        singleEntry.tokens.cacheWrite += cacheWrite;
        return singleEntry;
      }
      // Allocate a map lazily only once a second distinct model appears.
      grouped = new Map<string, CachedModelUsage>();
      grouped.set(singleKey, singleEntry);
      const entry: CachedModelUsage = {
        key,
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { input, output, reasoning, cacheRead, cacheWrite },
      };
      grouped.set(key, entry);
      singleEntry = undefined;
      return entry;
    }

    singleEntry = {
      key,
      providerID,
      modelID,
      steps: 1,
      costUsd,
      tokens: { input, output, reasoning, cacheRead, cacheWrite },
    };
    singleKey = key;
    return singleEntry;
  };

  let hasTaskTool = false;
  let hasValidStepCost = false;
  let stepCount = 0;
  let fallbackEntry: CachedModelUsage | undefined;

  for (const part of parts) {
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
      if (fallbackCost > 0 && (!hasTaskTool || isKilo2Message(info.id, parts))) {
        fallbackEntry.costUsd += fallbackCost;
      }
    }
  } else {
    const infoCost = validCount(info.cost);
    const foldedWrapper = infoCost > 0 && hasTaskTool && !isKilo2Message(info.id, parts);
    addStep(info.providerID, info.modelID, foldedWrapper ? 0 : infoCost, info.tokens);
  }

  const models = grouped ? [...grouped.values()] : singleEntry ? [singleEntry] : [];
  return { tokens, models };
}

function copyCachedModel(model: CachedModelUsage): SessionUsageSummaryModel {
  return {
    providerID: model.providerID,
    modelID: model.modelID,
    steps: model.steps,
    costUsd: model.costUsd,
    tokens: {
      input: model.tokens.input,
      output: model.tokens.output,
      reasoning: model.tokens.reasoning,
      cacheRead: model.tokens.cacheRead,
      cacheWrite: model.tokens.cacheWrite,
    },
  };
}

function accumulateModel(target: SessionUsageSummaryModel, source: CachedModelUsage): void {
  target.steps += source.steps;
  target.costUsd += source.costUsd;
  target.tokens.input += source.tokens.input;
  target.tokens.output += source.tokens.output;
  target.tokens.reasoning += source.tokens.reasoning;
  target.tokens.cacheRead += source.tokens.cacheRead;
  target.tokens.cacheWrite += source.tokens.cacheWrite;
}

/**
 * Single source of truth for per-model session cost, step counts, and token
 * totals. Each assistant step-finish part is attributed to its routed model
 * (falling back to the message info); messages without step-finish parts use a
 * single info-level step, except stepless `task` wrappers whose folded subagent
 * cost is excluded to avoid double-counting.
 *
 * Per-message contributions are cached by message identity so streaming
 * updates only recompute the active message while historical messages hit.
 */
export function getSessionUsageSummary(
  messages: ReadonlyArray<SessionUsageMessage>
): SessionUsageSummary {
  if (messages.length === 0) return { tokens: zeroTokens(), models: [] };

  const now = Date.now();
  const tokens = zeroTokens();
  let singleModel: SessionUsageSummaryModel | undefined;
  let singleModelKey = '';
  let grouped: Map<string, SessionUsageSummaryModel> | undefined;

  const addModel = (model: CachedModelUsage): void => {
    if (grouped) {
      const existing = grouped.get(model.key);
      if (existing) {
        accumulateModel(existing, model);
        return;
      }
      grouped.set(model.key, copyCachedModel(model));
      return;
    }

    if (singleModel) {
      if (singleModelKey === model.key) {
        accumulateModel(singleModel, model);
        return;
      }
      grouped = new Map<string, SessionUsageSummaryModel>();
      grouped.set(singleModelKey, singleModel);
      grouped.set(model.key, copyCachedModel(model));
      singleModel = undefined;
      return;
    }

    singleModel = copyCachedModel(model);
    singleModelKey = model.key;
  };

  let currentSessionID: string | undefined;
  let currentEntries: WeakMap<SessionUsageMessage, CachedMessageUsage> | undefined;

  for (const message of messages) {
    const info = message.info;
    const sessionID = info.sessionID;
    if (!currentEntries || sessionID !== currentSessionID) {
      currentEntries = sessionUsageCacheForSession(sessionID, now);
      currentSessionID = sessionID;
    }

    const parts = message.parts;
    let cached = currentEntries.get(message);
    if (
      cached &&
      (cached.info !== info ||
        cached.parts !== parts ||
        cached.partsLength !== parts.length ||
        now >= cached.expiresAt)
    ) {
      currentEntries.delete(message);
      cached = undefined;
    }

    let contribution: MessageUsageContribution | null;
    if (cached) {
      contribution = cached.contribution;
    } else {
      contribution = computeMessageUsage(info, parts);
      currentEntries.set(message, {
        info,
        parts,
        partsLength: parts.length,
        expiresAt: now + SESSION_USAGE_CACHE_TTL_MS,
        contribution,
      });
    }

    if (!contribution) continue;

    const contributionTokens = contribution.tokens;
    tokens.input += contributionTokens.input;
    tokens.output += contributionTokens.output;
    tokens.reasoning += contributionTokens.reasoning;
    tokens.cacheRead += contributionTokens.cacheRead;
    tokens.cacheWrite += contributionTokens.cacheWrite;

    for (const model of contribution.models) addModel(model);
  }

  const models = grouped ? [...grouped.values()] : singleModel ? [singleModel] : [];
  return { tokens, models };
}
