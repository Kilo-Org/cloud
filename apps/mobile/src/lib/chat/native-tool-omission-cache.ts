import { type ToolDefinition } from '@kilocode/harness-sdk';

import { type NativeOmission, omittedTools } from './native-tool-schema';
import { offeredTools } from './offered-tools';

/** How long a tool's omission analysis stays reusable. */
export const NATIVE_TOOL_OMISSION_CACHE_TTL_MS = 5 * 60_000;
/** The most tool omission analyses kept before the least recently used is evicted. */
export const NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES = 128;
/** Keys longer than this are not cached, so an oversized schema cannot grow memory. */
export const NATIVE_TOOL_OMISSION_CACHE_MAX_KEY_LENGTH = 32 * 1024;

type ToolOmissionCacheEntry = {
  readonly omitted: readonly NativeOmission[];
  readonly storedAt: number;
};

const toolOmissionCache = new Map<string, ToolOmissionCacheEntry>();

/** Drops every cached tool omission analysis. */
export function clearNativeToolOmissionCache(): void {
  toolOmissionCache.clear();
}

function toolOmissionKey(tool: ToolDefinition): string | undefined {
  try {
    const key = JSON.stringify([tool.name, tool.description, tool.parameters]);
    return key.length > NATIVE_TOOL_OMISSION_CACHE_MAX_KEY_LENGTH ? undefined : key;
  } catch {
    return undefined;
  }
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
  const key = toolOmissionKey(tool);
  if (key === undefined) {
    return omittedTools(offeredTools([tool]));
  }
  const now = Date.now();
  const entry = toolOmissionCache.get(key);
  if (entry !== undefined) {
    if (now - entry.storedAt >= NATIVE_TOOL_OMISSION_CACHE_TTL_MS) {
      toolOmissionCache.delete(key);
    } else {
      // A hit refreshes recency, so eviction drops the least recently used tool.
      toolOmissionCache.delete(key);
      toolOmissionCache.set(key, entry);
      return entry.omitted;
    }
  }
  const omitted = omittedTools(offeredTools([tool]));
  toolOmissionCache.delete(key);
  toolOmissionCache.set(key, { omitted, storedAt: now });
  while (toolOmissionCache.size > NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES) {
    const oldest = toolOmissionCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    toolOmissionCache.delete(oldest);
  }
  return omitted;
}

/** Every offered tool's omissions, reusing the per-tool analysis on repeat calls. */
export function omittedToolsCached(tools: readonly ToolDefinition[]): readonly NativeOmission[] {
  return tools.flatMap(tool => cachedToolOmission(tool));
}
