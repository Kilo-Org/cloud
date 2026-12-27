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
};

/**
 * Normalizes input token usage from both the gateway probe stream and the CLI event
 * stream onto one contract: `inputTokens` is the total input token count (uncached
 * input + cache read + cache write) and `cachedInputTokens` is the cached read subset.
 * Invalid or missing counts stay null rather than contributing zero.
 */
export function normalizeInputTokenUsage(raw: RawInputTokenUsage): NormalizedInputTokenUsage {
  const input = isValidTokenCount(raw.input) ? raw.input : null;
  const cacheRead = isValidTokenCount(raw.cacheRead) ? raw.cacheRead : null;
  const cacheWrite = isValidTokenCount(raw.cacheWrite) ? raw.cacheWrite : null;
  const cachedTokens = isValidTokenCount(raw.cachedTokens) ? raw.cachedTokens : null;
  return {
    inputTokens:
      input === null && cacheRead === null && cacheWrite === null
        ? null
        : (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
    cachedInputTokens: cachedTokens ?? cacheRead,
  };
}
