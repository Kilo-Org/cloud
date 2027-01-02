import { kilo2PartPosition } from './kilo2-source-messages';
import { getStepFinishRoutedModel } from './part-utils';
import type { AssistantMessage, MessageInfo, Part } from './types';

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

type ModelUsageContribution = {
  providerID: string;
  modelID: string;
  steps: number;
  costUsd: number;
  tokens: SessionUsageSummaryTokens;
};

type MessageUsageContribution =
  | { kind: 'empty' }
  | { kind: 'single'; model: ModelUsageContribution }
  | { kind: 'multi'; models: ModelUsageContribution[] };

type CachedMessageUsage = {
  info: AssistantMessage;
  infoID: string;
  providerID: string;
  modelID: string;
  infoCost: number;
  input: unknown;
  output: unknown;
  reasoning: unknown;
  cacheRead: unknown;
  cacheWrite: unknown;
  parts: ReadonlyArray<Part>;
  partCount: number;
  /** Reference snapshot of each part so in-place same-index replacement is detected. */
  partRefs: ReadonlyArray<Part>;
  contribution: MessageUsageContribution;
  expiresAt: number;
};

type SessionUsageCache = {
  /** Weak keys discard replaced streaming messages once no state references them. */
  entries: WeakMap<SessionUsageMessage, CachedMessageUsage>;
  lastAccess: number;
};

const SESSION_USAGE_CACHE_TTL_MS = 60_000;
const SESSION_USAGE_CACHE_MAX_SESSIONS = 64;
const EMPTY_PART_REFS: ReadonlyArray<Part> = [];

/**
 * Per-session cached message contributions keyed by `SessionUsageMessage`
 * identity. Weak keys bound memory to live messages, sessions are bounded and
 * expire on a fixed TTL, and each session can be dropped independently. Cache
 * hits compare the fixed message info fields plus the parts array identity,
 * length, and element identities, so they never scan part fields and in-place
 * info updates, replacement part arrays, or same-index part replacements
 * recompute.
 *
 * Callers must treat each part as an immutable snapshot. Replacing a part
 * object (in the array or via a new array) is detected, but mutating fields of
 * a cached part object in place is not detected until TTL expiry or
 * `clearSessionUsageSummaryCache()`.
 */
const sessionUsageCaches = new Map<string, SessionUsageCache>();

/**
 * Drop cached message usage contributions, optionally only for one session.
 * Call this after mutating cached message parts in place.
 */
export function clearSessionUsageSummaryCache(sessionID?: string): void {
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
    cache.lastAccess = now;
  } else {
    cache = { entries: new WeakMap<SessionUsageMessage, CachedMessageUsage>(), lastAccess: now };
  }
  sessionUsageCaches.set(sessionID, cache);
  while (sessionUsageCaches.size > SESSION_USAGE_CACHE_MAX_SESSIONS) {
    const oldest = sessionUsageCaches.keys().next();
    if (oldest.done) break;
    sessionUsageCaches.delete(oldest.value);
  }
  return cache.entries;
}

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

function modelKey(providerID: string, modelID: string): string {
  return `${providerID.length}:${providerID}${modelID}`;
}

function addTokens(target: SessionUsageSummaryTokens, source: SessionUsageSummaryTokens): void {
  target.input += source.input;
  target.output += source.output;
  target.reasoning += source.reasoning;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
}

function computeMessageUsageContribution(message: SessionUsageMessage): MessageUsageContribution {
  const info = message.info;
  if (info.role !== 'assistant') return { kind: 'empty' };
  let hasTaskTool = false;
  let hasValidStepCost = false;
  let stepCount = 0;
  let firstKey: string | undefined;
  let firstModel: ModelUsageContribution | undefined;
  let grouped: Map<string, ModelUsageContribution> | undefined;
  let fallbackModel: ModelUsageContribution | undefined;

  const addStep = (
    providerID: string,
    modelID: string,
    costUsd: number,
    tokenSource: TokenSource
  ): ModelUsageContribution => {
    const input = validCount(tokenSource?.input);
    const output = validCount(tokenSource?.output);
    const reasoning = validCount(tokenSource?.reasoning);
    const cacheRead = validCount(tokenSource?.cache?.read);
    const cacheWrite = validCount(tokenSource?.cache?.write);
    const key = modelKey(providerID, modelID);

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
      const entry: ModelUsageContribution = {
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { input, output, reasoning, cacheRead, cacheWrite },
      };
      grouped.set(key, entry);
      return entry;
    }

    if (firstModel) {
      if (key === firstKey) {
        firstModel.steps += 1;
        firstModel.costUsd += costUsd;
        firstModel.tokens.input += input;
        firstModel.tokens.output += output;
        firstModel.tokens.reasoning += reasoning;
        firstModel.tokens.cacheRead += cacheRead;
        firstModel.tokens.cacheWrite += cacheWrite;
        return firstModel;
      }
      grouped = new Map<string, ModelUsageContribution>();
      grouped.set(firstKey as string, firstModel);
      const entry: ModelUsageContribution = {
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { input, output, reasoning, cacheRead, cacheWrite },
      };
      grouped.set(key, entry);
      return entry;
    }

    firstKey = key;
    firstModel = {
      providerID,
      modelID,
      steps: 1,
      costUsd,
      tokens: { input, output, reasoning, cacheRead, cacheWrite },
    };
    return firstModel;
  };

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
      fallbackModel ??= entry;
    } else if (partType === 'tool' && part.tool === 'task') {
      hasTaskTool = true;
    }
  }

  if (stepCount > 0) {
    if (!hasValidStepCost && fallbackModel) {
      const fallbackCost = validCount(info.cost);
      if (fallbackCost > 0 && (!hasTaskTool || isKilo2Message(message))) {
        fallbackModel.costUsd += fallbackCost;
      }
    }
  } else {
    const infoCost = validCount(info.cost);
    const foldedWrapper = infoCost > 0 && hasTaskTool && !isKilo2Message(message);
    addStep(info.providerID, info.modelID, foldedWrapper ? 0 : infoCost, info.tokens);
  }

  if (grouped) return { kind: 'multi', models: [...grouped.values()] };
  if (firstModel) return { kind: 'single', model: firstModel };
  return { kind: 'empty' };
}

function cachedInfoMatches(
  entry: CachedMessageUsage,
  info: AssistantMessage,
  tokens: TokenSource
): boolean {
  return (
    entry.info === info &&
    Object.is(entry.infoID, info.id) &&
    Object.is(entry.providerID, info.providerID) &&
    Object.is(entry.modelID, info.modelID) &&
    Object.is(entry.infoCost, info.cost) &&
    Object.is(entry.input, tokens?.input) &&
    Object.is(entry.output, tokens?.output) &&
    Object.is(entry.reasoning, tokens?.reasoning) &&
    Object.is(entry.cacheRead, tokens?.cache?.read) &&
    Object.is(entry.cacheWrite, tokens?.cache?.write)
  );
}

function cachedPartsMatch(entry: CachedMessageUsage, parts: ReadonlyArray<Part>): boolean {
  if (entry.parts !== parts || entry.partCount !== parts.length) return false;
  const partRefs = entry.partRefs;
  for (let index = 0; index < parts.length; index += 1) {
    if (partRefs[index] !== parts[index]) return false;
  }
  return true;
}

function cachedMessageUsageContribution(
  cache: WeakMap<SessionUsageMessage, CachedMessageUsage>,
  message: SessionUsageMessage,
  now: number
): MessageUsageContribution {
  const info = message.info;
  if (info.role !== 'assistant') {
    cache.delete(message);
    return computeMessageUsageContribution(message);
  }
  const tokens: TokenSource = info.tokens;
  const entry = cache.get(message);
  if (
    entry &&
    now < entry.expiresAt &&
    cachedInfoMatches(entry, info, tokens) &&
    cachedPartsMatch(entry, message.parts)
  ) {
    return entry.contribution;
  }
  if (entry) cache.delete(message);
  const contribution = computeMessageUsageContribution(message);
  const parts = message.parts;
  cache.set(message, {
    info,
    infoID: info.id,
    providerID: info.providerID,
    modelID: info.modelID,
    infoCost: info.cost,
    input: tokens?.input,
    output: tokens?.output,
    reasoning: tokens?.reasoning,
    cacheRead: tokens?.cache?.read,
    cacheWrite: tokens?.cache?.write,
    parts,
    partCount: parts.length,
    partRefs: parts.length === 0 ? EMPTY_PART_REFS : parts.slice(),
    contribution,
    expiresAt: now + SESSION_USAGE_CACHE_TTL_MS,
  });
  return contribution;
}

function createZeroSummary(): SessionUsageSummary {
  return {
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    models: [],
  };
}

/**
 * Single source of truth for per-model session cost, step counts, and token
 * totals. Each assistant step-finish part is attributed to its routed model
 * (falling back to the message info); messages without step-finish parts use a
 * single info-level step, except stepless `task` wrappers whose folded subagent
 * cost is excluded to avoid double-counting.
 *
 * Contributions are cached per message identity and validated by the message
 * info fields plus the parts array reference, length, and element identities.
 * Replacing the parts array or a part object triggers recomputation, but
 * mutating fields of a cached part object in place may return stale usage until
 * TTL expiry or `clearSessionUsageSummaryCache()`.
 */
export function getSessionUsageSummary(
  messages: ReadonlyArray<SessionUsageMessage>
): SessionUsageSummary {
  if (messages.length === 0) return createZeroSummary();

  const now = Date.now();
  const tokens: SessionUsageSummaryTokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  let firstKey: string | undefined;
  let firstModel: SessionUsageSummaryModel | undefined;
  let grouped: Map<string, SessionUsageSummaryModel> | undefined;

  const mergeModel = (model: ModelUsageContribution): void => {
    addTokens(tokens, model.tokens);
    const key = modelKey(model.providerID, model.modelID);

    let existing: SessionUsageSummaryModel | undefined;
    if (grouped) {
      existing = grouped.get(key);
    } else if (firstModel) {
      if (key === firstKey) {
        existing = firstModel;
      } else {
        grouped = new Map<string, SessionUsageSummaryModel>();
        grouped.set(firstKey as string, firstModel);
      }
    }

    if (existing) {
      existing.steps += model.steps;
      existing.costUsd += model.costUsd;
      addTokens(existing.tokens, model.tokens);
      return;
    }

    const entry: SessionUsageSummaryModel = {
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
    if (grouped) {
      grouped.set(key, entry);
    } else {
      firstKey = key;
      firstModel = entry;
    }
  };

  let hasActiveSession = false;
  let activeSessionID: string | undefined;
  let activeCache: WeakMap<SessionUsageMessage, CachedMessageUsage> | undefined;

  for (const message of messages) {
    const info = message.info;
    if (info.role !== 'assistant') {
      sessionUsageCaches.get(info.sessionID)?.entries.delete(message);
      continue;
    }

    const sessionID = info.sessionID;
    if (!hasActiveSession || sessionID !== activeSessionID) {
      activeCache = sessionUsageCacheForSession(sessionID, now);
      activeSessionID = sessionID;
      hasActiveSession = true;
    }

    const contribution = cachedMessageUsageContribution(
      activeCache as WeakMap<SessionUsageMessage, CachedMessageUsage>,
      message,
      now
    );
    if (contribution.kind === 'single') {
      mergeModel(contribution.model);
    } else if (contribution.kind === 'multi') {
      for (const model of contribution.models) mergeModel(model);
    }
  }

  const models = grouped ? [...grouped.values()] : firstModel ? [firstModel] : [];
  return { tokens, models };
}
