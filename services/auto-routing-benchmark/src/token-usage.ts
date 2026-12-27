export function isValidTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export type RawInputTokenUsage = {
  /** Uncached prompt input tokens. */
  input?: unknown;
  /** Cached prompt input tokens read from the prompt cache. */
  cacheRead?: unknown;
  /** Prompt input tokens written to the prompt cache. */
  cacheWrite?: unknown;
  /** Explicit cached token count when a provider reports it separately from cacheRead. */
  cachedTokens?: unknown;
};

export type NormalizedInputTokenUsage = {
  /** Total input tokens: uncached input plus cache reads and cache writes. */
  inputTokens: number | null;
  /** Cached read subset of inputTokens. */
  cachedInputTokens: number | null;
  /** True when valid input components were present but their total left the safe-integer range. */
  inputOverflowed: boolean;
};

/**
 * Normalizes input token usage from both the gateway probe stream and the CLI event
 * stream onto one contract: `inputTokens` is the total input token count (uncached
 * input + cache read + cache write) and `cachedInputTokens` is the cached read subset.
 * Invalid or missing counts stay null rather than contributing zero, and a summed total
 * that leaves the safe-integer range is null rather than an imprecise number.
 */
export function normalizeInputTokenUsage(raw: RawInputTokenUsage): NormalizedInputTokenUsage {
  const input = isValidTokenCount(raw.input) ? raw.input : null;
  const cacheRead = isValidTokenCount(raw.cacheRead) ? raw.cacheRead : null;
  const cacheWrite = isValidTokenCount(raw.cacheWrite) ? raw.cacheWrite : null;
  const cachedTokens = isValidTokenCount(raw.cachedTokens) ? raw.cachedTokens : null;
  const summedInput =
    input === null && cacheRead === null && cacheWrite === null
      ? null
      : (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    inputTokens: isValidTokenCount(summedInput) ? summedInput : null,
    cachedInputTokens: cachedTokens ?? cacheRead,
    inputOverflowed: summedInput !== null && !isValidTokenCount(summedInput),
  };
}

export type SummaryInputTokenUsage = {
  /** Measured input outside the cached-read subset, including cache writes. */
  inputTokens: number | null;
  /** Cached read subset of the measured input. */
  cachedInputTokens: number | null;
};

/**
 * Converts total-input stream usage into the disjoint counts persisted in benchmark
 * summaries. `linkedAvgCostUsd` prices summary `avgInputTokens` at the prompt rate and
 * `avgCachedInputTokens` at the cache-read rate, so the cached-read subset is removed from
 * the stored input instead of being priced twice.
 */
export function toSummaryInputTokenUsage(usage: {
  inputTokens: number | null;
  cachedInputTokens: number | null;
}): SummaryInputTokenUsage {
  const { inputTokens, cachedInputTokens } = usage;
  if (inputTokens === null) return { inputTokens: null, cachedInputTokens };
  if (cachedInputTokens === null) return { inputTokens, cachedInputTokens: null };
  const cached = Math.min(cachedInputTokens, inputTokens);
  return { inputTokens: inputTokens - cached, cachedInputTokens: cached };
}
