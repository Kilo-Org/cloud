import { type ToolDefinition } from '@kilocode/harness-sdk';

import { createNativeToolCache } from './native-tool-cache';
import { type NativeOmission, omittedTools } from './native-tool-schema';
import { offeredTools } from './offered-tools';

/** How long a tool's omission analysis stays reusable. */
export const NATIVE_TOOL_OMISSION_CACHE_TTL_MS = 5 * 60_000;
/** The most tool omission analyses kept before the least recently used is evicted. */
export const NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES = 128;
/** Keys longer than this are not cached, so an oversized schema cannot grow memory. */
export const NATIVE_TOOL_OMISSION_CACHE_MAX_KEY_LENGTH = 32 * 1024;

const toolOmissionCache = createNativeToolCache<readonly NativeOmission[]>({
  ttlMs: NATIVE_TOOL_OMISSION_CACHE_TTL_MS,
  maxEntries: NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES,
  maxKeyLength: NATIVE_TOOL_OMISSION_CACHE_MAX_KEY_LENGTH,
});

/** Drops every cached tool omission analysis. */
export function clearNativeToolOmissionCache(): void {
  toolOmissionCache.clear();
}

/**
 * One tool's omission analysis, memoized against its offered definition.
 *
 * Both empty and non-empty results are kept: a tool the converter accepts
 * fully is as expensive to validate as one it leaves parts of, and callers
 * mostly ask about the same accepted tools on every status refresh. The wait
 * field is stripped on the miss path only, as before, because the key already
 * carries the raw definition and a hit must return the same omissions.
 */
function cachedToolOmission(tool: ToolDefinition): readonly NativeOmission[] {
  return toolOmissionCache.getOrCompute(tool, () => omittedTools(offeredTools([tool])));
}

/** Every offered tool's omissions, reusing the per-tool analysis on repeat calls. */
export function omittedToolsCached(tools: readonly ToolDefinition[]): readonly NativeOmission[] {
  return tools.flatMap(tool => cachedToolOmission(tool));
}
