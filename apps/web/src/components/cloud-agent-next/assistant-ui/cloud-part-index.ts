import type { MessagePartState } from '@assistant-ui/react';
import type { CloudMessagePresentation, CloudPartPresentation } from './presentation-types';

export type CloudPartLookupBucket = {
  readonly byId: ReadonlyMap<string, CloudPartPresentation>;
  readonly byToolCallId: ReadonlyMap<string, CloudPartPresentation>;
};

export type CloudPartLookupIndex = {
  readonly prefix: CloudPartLookupBucket;
  readonly tailStart: number;
  readonly tailById: ReadonlyMap<string, CloudPartPresentation>;
  readonly tailByToolCallId: ReadonlyMap<string, CloudPartPresentation>;
};

const emptyLookup: ReadonlyMap<string, CloudPartPresentation> = new Map();
const indexCache = new WeakMap<readonly CloudPartPresentation[], CloudPartLookupIndex>();

function buildLookupBucket(
  parts: readonly CloudPartPresentation[],
  length: number
): CloudPartLookupBucket {
  const byId = new Map<string, CloudPartPresentation>();
  const byToolCallId = new Map<string, CloudPartPresentation>();
  for (let index = 0; index < length; index++) {
    const candidate = parts[index];
    if (!candidate) continue;
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
    if (candidate.toolCallId !== undefined && !byToolCallId.has(candidate.toolCallId)) {
      byToolCallId.set(candidate.toolCallId, candidate);
    }
  }
  return { byId, byToolCallId };
}

/**
 * Returns the lookup bucket for the unchanged prefix of an array that may have
 * one replaced tail part. Incremental snapshots keep the same prefix bucket so
 * repeated updates never rescan the prefix.
 */
export function getCloudPartPrefixLookup(
  parts: readonly CloudPartPresentation[],
  prefixLength: number
): CloudPartLookupBucket {
  const cached = indexCache.get(parts);
  if (cached && cached.tailStart === prefixLength) return cached.prefix;
  return buildLookupBucket(parts, prefixLength);
}

export function registerIncrementalCloudPartLookup(
  parts: readonly CloudPartPresentation[],
  prefix: CloudPartLookupBucket,
  tailStart: number,
  tail: CloudPartPresentation
): void {
  const tailById = new Map<string, CloudPartPresentation>();
  const tailByToolCallId = new Map<string, CloudPartPresentation>();
  if (!prefix.byId.has(tail.id)) tailById.set(tail.id, tail);
  if (tail.toolCallId !== undefined && !prefix.byToolCallId.has(tail.toolCallId)) {
    tailByToolCallId.set(tail.toolCallId, tail);
  }
  indexCache.set(parts, { prefix, tailStart, tailById, tailByToolCallId });
}

function getCloudPartLookupIndex(parts: readonly CloudPartPresentation[]): CloudPartLookupIndex {
  const cached = indexCache.get(parts);
  if (cached) return cached;

  const index: CloudPartLookupIndex = {
    prefix: buildLookupBucket(parts, parts.length),
    tailStart: parts.length,
    tailById: emptyLookup,
    tailByToolCallId: emptyLookup,
  };
  indexCache.set(parts, index);
  return index;
}

export function findCloudPartPresentation(
  presentation: CloudMessagePresentation,
  part: MessagePartState
): CloudPartPresentation | undefined {
  const index = getCloudPartLookupIndex(presentation.parts);
  if (part.type === 'tool-call') {
    if (typeof part.toolCallId !== 'string') return undefined;
    return (
      index.prefix.byToolCallId.get(part.toolCallId) ?? index.tailByToolCallId.get(part.toolCallId)
    );
  }
  if (!('id' in part) || typeof part.id !== 'string') return undefined;
  return index.prefix.byId.get(part.id) ?? index.tailById.get(part.id);
}
