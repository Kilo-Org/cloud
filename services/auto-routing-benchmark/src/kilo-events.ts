import * as z from 'zod';
import { isValidTokenCount, normalizeInputTokenUsage } from './token-usage';

/**
 * What the measured turn did with tools. Only events of the run itself count: a continuation
 * case's imported steps are not replayed on stdout.
 */
export const ToolEvidenceSchema = z.object({
  /** Tool calls that finished, completed or failed. */
  calls: z.number().int().nonnegative(),
  /** Distinct tool names in first-use order. */
  names: z.array(z.string()),
  steps: z.number().int().nonnegative(),
  /** `reason` of the last step_finish: `stop` ends the turn, `tool-calls` expects another step. */
  finalFinishReason: z.string().nullable(),
});

export type ToolEvidence = z.infer<typeof ToolEvidenceSchema>;

export type ParsedKiloRun = {
  text: string;
  costUsd: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  // Diagnostics for empty-output investigations: how many event lines parsed
  // and the trailing event types (never the payloads, which may be sensitive).
  eventCount: number;
  lastEventTypes: string[];
  tools: ToolEvidence;
  /** An `error` event carried a throttle diagnostic, without retaining the payload. */
  hasThrottleError: boolean;
  /** Ordered `providerID/modelID` identities from `ProviderModelNotFoundError` events. */
  notFoundModels: string[];
};

export const THROTTLE_DIAGNOSTIC = /(?:\b429\b|rate.?limit|throttl|too many requests)/i;

export const PROVIDER_UNAVAILABLE_DIAGNOSTIC =
  /(?<![A-Za-z0-9])(?:HTTP|status|code)\s*:?\s*5\d\d(?![A-Za-z0-9])|(?<![A-Za-z0-9])(?:internal server error|bad gateway|service unavailable|gateway timeout|temporarily unavailable|overloaded)(?![A-Za-z0-9])/i;

type LooseEvent = {
  type?: unknown;
  text?: unknown;
  cost?: unknown;
  error?: unknown;
  time?: { end?: unknown };
  part?: {
    text?: unknown;
    cost?: unknown;
    tool?: unknown;
    reason?: unknown;
    tokens?: {
      input?: unknown;
      cache?: { read?: unknown; write?: unknown };
      output?: unknown;
      reasoning?: unknown;
    };
    time?: { end?: unknown };
  };
};

function isCompletedTextEvent(evt: LooseEvent): boolean {
  const end = evt.part?.time?.end ?? evt.time?.end;
  return end !== undefined && end !== null;
}

function readText(evt: LooseEvent): string | null {
  const partText = evt.part?.text;
  if (typeof partText === 'string') return partText;
  if (typeof evt.text === 'string') return evt.text;
  return null;
}

function readCost(evt: LooseEvent): number | null {
  const partCost = evt.part?.cost;
  if (isCost(partCost)) return partCost;
  if (isCost(evt.cost)) return evt.cost;
  return null;
}

function isCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function readTokenCount(value: unknown): number | null {
  return isValidTokenCount(value) ? value : null;
}

type TokenAccumulator = { total: number; seen: boolean; overflowed: boolean };

function addTokenCount(accumulator: TokenAccumulator, value: number | null): void {
  if (value === null) return;
  accumulator.seen = true;
  if (accumulator.overflowed) return;
  const total = accumulator.total + value;
  if (isValidTokenCount(total)) accumulator.total = total;
  else accumulator.overflowed = true;
}

function markTokenCountOverflow(accumulator: TokenAccumulator): void {
  accumulator.seen = true;
  accumulator.overflowed = true;
}

function accumulatedTokenCount(accumulator: TokenAccumulator): number | null {
  return accumulator.seen && !accumulator.overflowed ? accumulator.total : null;
}

function readNotFoundModel(evt: LooseEvent): string | null {
  if (evt.type !== 'error') return null;
  const error = evt.error;
  if (typeof error !== 'object' || error === null) return null;
  const isNotFound =
    ('name' in error && error.name === 'ProviderModelNotFoundError') ||
    ('_tag' in error && error._tag === 'ProviderModelNotFoundError');
  if (!isNotFound) return null;
  const data =
    'data' in error && typeof error.data === 'object' && error.data !== null ? error.data : error;
  if (
    !('providerID' in data) ||
    typeof data.providerID !== 'string' ||
    !('modelID' in data) ||
    typeof data.modelID !== 'string'
  )
    return null;
  return `${data.providerID}/${data.modelID}`;
}

export function parseKiloRunEvents(lines: string[]): ParsedKiloRun {
  const textParts: string[] = [];
  let costUsd: number | null = null;
  const inputTokens: TokenAccumulator = { total: 0, seen: false, overflowed: false };
  const cachedInputTokens: TokenAccumulator = { total: 0, seen: false, overflowed: false };
  const outputTokens: TokenAccumulator = { total: 0, seen: false, overflowed: false };
  const reasoningTokens: TokenAccumulator = { total: 0, seen: false, overflowed: false };
  const eventTypes: string[] = [];
  const tools: ToolEvidence = { calls: 0, names: [], steps: 0, finalFinishReason: null };
  let hasThrottleError = false;
  const notFoundModels: string[] = [];

  for (const line of lines) {
    let evt: LooseEvent;
    try {
      evt = JSON.parse(line) as LooseEvent;
    } catch {
      continue;
    }
    if (evt === null || typeof evt !== 'object') continue;
    if (typeof evt.type === 'string') eventTypes.push(evt.type);

    if (evt.type === 'error') {
      if (THROTTLE_DIAGNOSTIC.test(line)) hasThrottleError = true;
      const notFoundModel = readNotFoundModel(evt);
      if (notFoundModel !== null) notFoundModels.push(notFoundModel);
    }

    if (evt.type === 'text' && isCompletedTextEvent(evt)) {
      const text = readText(evt);
      if (text !== null) textParts.push(text);
    }

    if (evt.type === 'tool_use') {
      tools.calls += 1;
      const name = evt.part?.tool;
      if (typeof name === 'string' && !tools.names.includes(name)) tools.names.push(name);
    }

    if (evt.type === 'step_start' || evt.type === 'step-start') tools.steps += 1;

    // The CLI emits `step_finish` at the top level (part.type is the
    // hyphenated `step-finish`); accept both spellings across versions.
    if (evt.type === 'step_finish' || evt.type === 'step-finish') {
      const cost = readCost(evt);
      if (cost !== null) costUsd = (costUsd ?? 0) + cost;
      const tokens = evt.part?.tokens;
      const normalizedInput = normalizeInputTokenUsage({
        input: readTokenCount(tokens?.input),
        cacheRead: readTokenCount(tokens?.cache?.read),
        cacheWrite: readTokenCount(tokens?.cache?.write),
      });
      const output = readTokenCount(tokens?.output);
      const reasoning = readTokenCount(tokens?.reasoning);
      if (normalizedInput.inputOverflowed) markTokenCountOverflow(inputTokens);
      else addTokenCount(inputTokens, normalizedInput.inputTokens);
      addTokenCount(cachedInputTokens, normalizedInput.cachedInputTokens);
      addTokenCount(outputTokens, output);
      addTokenCount(reasoningTokens, reasoning);
      const reason = evt.part?.reason;
      tools.finalFinishReason = typeof reason === 'string' ? reason : null;
    }
  }

  return {
    text: textParts.join('\n'),
    costUsd,
    inputTokens: accumulatedTokenCount(inputTokens),
    cachedInputTokens: accumulatedTokenCount(cachedInputTokens),
    outputTokens: accumulatedTokenCount(outputTokens),
    reasoningTokens: accumulatedTokenCount(reasoningTokens),
    eventCount: eventTypes.length,
    lastEventTypes: eventTypes.slice(-3),
    tools,
    hasThrottleError,
    notFoundModels,
  };
}
