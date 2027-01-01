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

function emptyTokens(): SessionUsageSummaryTokens {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

const SESSION_USAGE_CACHE_TTL_MS = 60_000;
const SESSION_USAGE_CACHE_MAX_SESSIONS = 64;

type CachedMessageUsage = {
  info: MessageInfo;
  parts: ReadonlyArray<Part>;
  partsLength: number;
  expiresAt: number;
  tokens: SessionUsageSummaryTokens;
  models: SessionUsageSummaryModel[];
};

type SessionUsageCacheBucket = {
  /** Weak keys discard replaced streaming messages once no state references them. */
  entries: WeakMap<SessionUsageMessage, CachedMessageUsage>;
  expiresAt: number;
};

/**
 * Per-session message usage contributions keyed by immutable message object
 * identity. Weak keys bound memory to live messages, sessions are bounded and
 * expire on a fixed TTL, and each session can be dropped independently without
 * affecting shared messages in other sessions.
 */
const sessionUsageCaches = new Map<string | undefined, SessionUsageCacheBucket>();

/** Drop cached message usage summaries, optionally only those for one session. */
export function clearSessionUsageSummaryCache(sessionID?: string): void {
  if (sessionID === undefined) {
    sessionUsageCaches.clear();
    return;
  }
  sessionUsageCaches.delete(sessionID);
}

function sweepExpiredSessionUsageCaches(now: number): void {
  for (const [sessionID, cache] of sessionUsageCaches) {
    if (now >= cache.expiresAt) sessionUsageCaches.delete(sessionID);
  }
}

function sessionUsageCacheForSession(
  sessionID: string | undefined,
  now: number
): WeakMap<SessionUsageMessage, CachedMessageUsage> {
  let cache = sessionUsageCaches.get(sessionID);
  if (cache && now >= cache.expiresAt) {
    sessionUsageCaches.delete(sessionID);
    cache = undefined;
  }
  if (cache) {
    // Refresh insertion order so eviction drops the least recently used session.
    sessionUsageCaches.delete(sessionID);
  } else {
    sweepExpiredSessionUsageCaches(now);
    cache = {
      entries: new WeakMap<SessionUsageMessage, CachedMessageUsage>(),
      expiresAt: now + SESSION_USAGE_CACHE_TTL_MS,
    };
  }
  sessionUsageCaches.set(sessionID, cache);
  while (sessionUsageCaches.size > SESSION_USAGE_CACHE_MAX_SESSIONS) {
    const oldest = sessionUsageCaches.keys().next();
    if (oldest.done) break;
    sessionUsageCaches.delete(oldest.value);
  }
  return cache.entries;
}

function computeMessageUsage(message: SessionUsageMessage): {
  tokens: SessionUsageSummaryTokens;
  models: SessionUsageSummaryModel[];
} {
  const info = message.info as AssistantMessage;
  const tokens = emptyTokens();
  const models: SessionUsageSummaryModel[] = [];
  let modelIndexes: Map<string, number> | undefined;

  const addModel = (
    providerID: string,
    modelID: string,
    costUsd: number,
    tokenSource: TokenSource
  ): number => {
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

    if (modelIndexes) {
      const key = `${providerID.length}:${providerID}${modelID}`;
      const existingIndex = modelIndexes.get(key);
      if (existingIndex !== undefined) {
        const existing = models[existingIndex];
        if (existing) {
          existing.steps += 1;
          existing.costUsd += costUsd;
          existing.tokens.input += input;
          existing.tokens.output += output;
          existing.tokens.reasoning += reasoning;
          existing.tokens.cacheRead += cacheRead;
          existing.tokens.cacheWrite += cacheWrite;
        }
        return existingIndex;
      }
      const index = models.length;
      models.push({
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { input, output, reasoning, cacheRead, cacheWrite },
      });
      modelIndexes.set(key, index);
      return index;
    }

    const first = models[0];
    if (!first) {
      models.push({
        providerID,
        modelID,
        steps: 1,
        costUsd,
        tokens: { input, output, reasoning, cacheRead, cacheWrite },
      });
      return 0;
    }
    if (first.providerID === providerID && first.modelID === modelID) {
      first.steps += 1;
      first.costUsd += costUsd;
      first.tokens.input += input;
      first.tokens.output += output;
      first.tokens.reasoning += reasoning;
      first.tokens.cacheRead += cacheRead;
      first.tokens.cacheWrite += cacheWrite;
      return 0;
    }

    modelIndexes = new Map<string, number>();
    modelIndexes.set(`${first.providerID.length}:${first.providerID}${first.modelID}`, 0);
    const index = models.length;
    models.push({
      providerID,
      modelID,
      steps: 1,
      costUsd,
      tokens: { input, output, reasoning, cacheRead, cacheWrite },
    });
    modelIndexes.set(`${providerID.length}:${providerID}${modelID}`, index);
    return index;
  };

  let hasTaskTool = false;
  let hasValidStepCost = false;
  let stepCount = 0;
  let fallbackIndex: number | undefined;

  for (const part of message.parts) {
    const partType = part.type;
    if (partType === 'step-finish') {
      stepCount += 1;
      const routed = getStepFinishRoutedModel(part);
      const providerID = routed?.providerID ?? info.providerID;
      const modelID = routed?.modelID ?? info.modelID;
      const stepCost = validStepCost(part.cost);
      if (stepCost !== undefined) hasValidStepCost = true;
      const index = addModel(providerID, modelID, stepCost ?? 0, part.tokens);
      fallbackIndex ??= index;
    } else if (partType === 'tool' && part.tool === 'task') {
      hasTaskTool = true;
    }
  }

  if (stepCount > 0) {
    if (!hasValidStepCost && fallbackIndex !== undefined) {
      const fallbackCost = validCount(info.cost);
      if (fallbackCost > 0 && (!hasTaskTool || isKilo2Message(message))) {
        const fallbackEntry = models[fallbackIndex];
        if (fallbackEntry) fallbackEntry.costUsd += fallbackCost;
      }
    }
    return { tokens, models };
  }

  const infoCost = validCount(info.cost);
  const foldedWrapper = infoCost > 0 && hasTaskTool && !isKilo2Message(message);
  addModel(info.providerID, info.modelID, foldedWrapper ? 0 : infoCost, info.tokens);
  return { tokens, models };
}

function getCachedMessageUsage(
  cache: WeakMap<SessionUsageMessage, CachedMessageUsage>,
  message: SessionUsageMessage,
  now: number
): CachedMessageUsage {
  let entry = cache.get(message);
  if (
    entry &&
    (now >= entry.expiresAt ||
      entry.info !== message.info ||
      entry.parts !== message.parts ||
      entry.partsLength !== message.parts.length)
  ) {
    cache.delete(message);
    entry = undefined;
  }
  if (!entry) {
    const { tokens, models } = computeMessageUsage(message);
    entry = {
      info: message.info,
      parts: message.parts,
      partsLength: message.parts.length,
      expiresAt: now + SESSION_USAGE_CACHE_TTL_MS,
      tokens,
      models,
    };
    cache.set(message, entry);
  }
  return entry;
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
  if (messages.length === 0) return { tokens: emptyTokens(), models: [] };

  const now = Date.now();
  const grouped = new Map<string, SessionUsageSummaryModel>();
  const tokens = emptyTokens();
  let currentSessionID: string | undefined;
  let currentCache: WeakMap<SessionUsageMessage, CachedMessageUsage> | undefined;

  for (const message of messages) {
    const info = message.info;
    if (info.role !== 'assistant') continue;

    const sessionID = info.sessionID;
    if (!currentCache || sessionID !== currentSessionID) {
      currentSessionID = sessionID;
      currentCache = sessionUsageCacheForSession(sessionID, now);
    }
    const cached = getCachedMessageUsage(currentCache, message, now);

    tokens.input += cached.tokens.input;
    tokens.output += cached.tokens.output;
    tokens.reasoning += cached.tokens.reasoning;
    tokens.cacheRead += cached.tokens.cacheRead;
    tokens.cacheWrite += cached.tokens.cacheWrite;

    for (const model of cached.models) {
      const key = `${model.providerID.length}:${model.providerID}${model.modelID}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.steps += model.steps;
        existing.costUsd += model.costUsd;
        existing.tokens.input += model.tokens.input;
        existing.tokens.output += model.tokens.output;
        existing.tokens.reasoning += model.tokens.reasoning;
        existing.tokens.cacheRead += model.tokens.cacheRead;
        existing.tokens.cacheWrite += model.tokens.cacheWrite;
        continue;
      }
      grouped.set(key, {
        providerID: model.providerID,
        modelID: model.modelID,
        steps: model.steps,
        costUsd: model.costUsd,
        tokens: { ...model.tokens },
      });
    }
  }

  return { tokens, models: [...grouped.values()] };
}
