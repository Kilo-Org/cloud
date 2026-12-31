/* eslint-disable max-lines -- one bounded resolver coordinates message, part, catalog, and transcript reuse state. */
import { useEffect, useRef } from 'react';
import { type Part, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { getStepFinishRoutedModel } from '@kilocode/cloud-agent-sdk/part-utils';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { type ResolvedModel, resolveMessageInfoModel } from './message-model-label';
import {
  findMatchingOption,
  KILO_PROVIDER_ID,
  modelDisplayNameFromMatch,
} from './session-model-display';

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_PART_ENTRIES = 2048;
const DEFAULT_MAX_CATALOG_ENTRIES = 10_000;

export type ChildSessionModelResolverOptions = {
  /** Maximum cached message/info summaries. */
  maxEntries?: number;
  /** Maximum cached part summaries. */
  maxPartEntries?: number;
  /** Maximum catalog entries an index may hold before falling back to a scan. */
  maxCatalogEntries?: number;
  /** Lifetime of cached messages, parts, catalog indexes, and transcript state. */
  ttlMs?: number;
  /** Clock seam for deterministic expiration tests. */
  now?: () => number;
};

export type ChildSessionTranscriptResolution = {
  source: StoredMessage | null;
  sourceIndex: number;
  resolved: ResolvedModel | null;
  label: string | null;
};

export type ChildSessionModelResolver = {
  /** Resolve the display label for a child transcript. */
  resolveLabel(
    messages: readonly StoredMessage[],
    modelOptions: readonly SessionModelOption[]
  ): string | null;
  /**
   * Resolve the model source, resolved model, and display label for a child
   * transcript from the shared transcript tracker.
   */
  resolveTranscript(
    messages: readonly StoredMessage[],
    modelOptions: readonly SessionModelOption[]
  ): ChildSessionTranscriptResolution;
  /** Resolve the concrete model for one message, reusing cached summaries. */
  resolveMessageModel(message: StoredMessage): ResolvedModel | null;
  /** Resolve the display name for an already-resolved model. */
  resolveModelLabel(model: ResolvedModel, modelOptions: readonly SessionModelOption[]): string;
  /** Drop all cached transcript, message, part, and catalog state. */
  invalidate(): void;
  /** Release cached state when the owning component unmounts. */
  dispose(): void;
};

type PartSummaryEntry = { value: ResolvedModel | null; expiresAt: number };
type InfoSummaryEntry = { value: ResolvedModel | null; expiresAt: number };
type MessageSummary = {
  message: StoredMessage;
  parts: readonly Part[];
  resolved: ResolvedModel | null;
  lastRouted: ResolvedModel | null;
  lastRoutedPartIndex: number;
  expiresAt: number;
};
type CatalogMatch = { option: SessionModelOption; index: number };
type CatalogState = {
  options: readonly SessionModelOption[];
  length: number;
  index: Map<string, CatalogMatch> | null;
  expiresAt: number;
};
type TranscriptState = {
  messages: readonly StoredMessage[];
  sourceMessage: StoredMessage | null;
  sourceIndex: number;
  sourceResolved: ResolvedModel | null;
  modelOptions: readonly SessionModelOption[];
  label: string | null;
  expiresAt: number;
};
type ModelSourceMatch = {
  message: StoredMessage;
  index: number;
  resolved: ResolvedModel;
};
type ReferenceAlignment = { prefix: number; suffix: number };
type WriteEntryInput<K, V extends { expiresAt: number }> = {
  map: Map<K, V>;
  key: K;
  value: V;
  maxEntries: number;
};
type PartRange = { start: number; end: number };
type AddCatalogOptionInput = {
  index: Map<string, CatalogMatch>;
  option: SessionModelOption;
  optionIndex: number;
  maxCatalogEntries: number;
};
type RoutedScan = { lastRouted: ResolvedModel | null; lastRoutedPartIndex: number };
type AlignedIndexInput = {
  previousIndex: number;
  previousLength: number;
  nextLength: number;
  alignment: ReferenceAlignment;
};
type TranscriptScanInput = {
  messages: readonly StoredMessage[];
  previousMessages: readonly StoredMessage[] | null;
  startInclusive: number;
  endInclusive: number;
  now: number;
};

function readEntry<K, V extends { expiresAt: number }>(
  map: Map<K, V>,
  key: K,
  now: number
): V | undefined {
  const entry = map.get(key);
  if (!entry) {
    return undefined;
  }
  if (now >= entry.expiresAt) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

function writeEntry<K, V extends { expiresAt: number }>({
  map,
  key,
  value,
  maxEntries,
}: WriteEntryInput<K, V>): void {
  if (maxEntries <= 0) {
    return;
  }
  if (map.has(key)) {
    map.delete(key);
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
  map.set(key, value);
}

function alignReferences<T>(previous: readonly T[], next: readonly T[]): ReferenceAlignment {
  const maxOverlap = Math.min(previous.length, next.length);
  let prefix = 0;
  while (prefix < maxOverlap && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < maxOverlap - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return { prefix, suffix };
}

function alignSuffix<T>(previous: readonly T[], next: readonly T[]): number {
  const maxOverlap = Math.min(previous.length, next.length);
  let suffix = 0;
  while (
    suffix < maxOverlap &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return suffix;
}

function messageKey(message: StoredMessage): string {
  return `${message.info.sessionID}\u0000${message.info.id}`;
}

function catalogRefKey(providerID: string, modelID: string): string {
  return `r:${providerID}\u0000${modelID}`;
}

function catalogGatewayKey(modelID: string): string {
  return `g:${modelID}`;
}

function mapAlignedIndex({
  previousIndex,
  previousLength,
  nextLength,
  alignment,
}: AlignedIndexInput): number {
  if (previousIndex < alignment.prefix) {
    return previousIndex;
  }
  const previousSuffixStart = previousLength - alignment.suffix;
  if (previousIndex >= previousSuffixStart) {
    return nextLength - alignment.suffix + (previousIndex - previousSuffixStart);
  }
  return -1;
}

function catalogKeys(option: SessionModelOption): string[] {
  const keys: string[] = [];
  const modelRef = option.modelRef;
  if (modelRef) {
    keys.push(catalogRefKey(modelRef.providerID, modelRef.modelID));
  }
  if (option.showGatewayMetadata) {
    keys.push(catalogGatewayKey(option.id));
  }
  return keys;
}

function addCatalogOption({
  index,
  option,
  optionIndex,
  maxCatalogEntries,
}: AddCatalogOptionInput): boolean {
  for (const key of catalogKeys(option)) {
    if (!index.has(key)) {
      if (index.size >= maxCatalogEntries) {
        return false;
      }
      index.set(key, { option, index: optionIndex });
    }
  }
  return true;
}

function buildCatalogIndex(
  options: readonly SessionModelOption[],
  maxCatalogEntries: number
): Map<string, CatalogMatch> | null {
  if (options.length > maxCatalogEntries) {
    return null;
  }
  const index = new Map<string, CatalogMatch>();
  for (let optionIndex = 0; optionIndex < options.length; optionIndex += 1) {
    const option = options[optionIndex];
    if (option && !addCatalogOption({ index, option, optionIndex, maxCatalogEntries })) {
      return null;
    }
  }
  return index;
}

export function createChildSessionModelResolver(
  options: ChildSessionModelResolverOptions = {}
): ChildSessionModelResolver {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxPartEntries = options.maxPartEntries ?? DEFAULT_MAX_PART_ENTRIES;
  const maxCatalogEntries = options.maxCatalogEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
  const clock = options.now ?? (() => Date.now());

  const messageCache = new Map<StoredMessage, MessageSummary>();
  const infoCache = new Map<StoredMessage['info'], InfoSummaryEntry>();
  const partCache = new Map<Part, PartSummaryEntry>();
  const latestByMessageKey = new Map<string, MessageSummary>();
  let transcript: TranscriptState | null = null;
  let catalog: CatalogState | null = null;
  let cacheExpiresAt = 0;

  function clearEntryCaches(): void {
    messageCache.clear();
    infoCache.clear();
    partCache.clear();
    latestByMessageKey.clear();
    cacheExpiresAt = 0;
  }

  function clearCaches(): void {
    clearEntryCaches();
    transcript = null;
    catalog = null;
  }

  function expireIfNeeded(now: number): void {
    if (transcript !== null && now >= transcript.expiresAt) {
      clearCaches();
      return;
    }
    if (cacheExpiresAt > 0 && now >= cacheExpiresAt) {
      clearEntryCaches();
    }
    if (catalog !== null && now >= catalog.expiresAt) {
      catalog = null;
    }
  }

  function trackCacheExpiry(now: number): void {
    const expiresAt = now + ttlMs;
    if (cacheExpiresAt === 0 || expiresAt < cacheExpiresAt) {
      cacheExpiresAt = expiresAt;
    }
  }

  function buildCatalog(nextOptions: readonly SessionModelOption[], now: number): CatalogState {
    return {
      options: nextOptions,
      length: nextOptions.length,
      index: buildCatalogIndex(nextOptions, maxCatalogEntries),
      expiresAt: now + ttlMs,
    };
  }

  function catalogMatches(
    state: CatalogState | null,
    modelOptions: readonly SessionModelOption[],
    now: number
  ): boolean {
    if (state === null) {
      return false;
    }
    return (
      state.options === modelOptions &&
      state.length === modelOptions.length &&
      now < state.expiresAt
    );
  }

  function ensureCatalog(modelOptions: readonly SessionModelOption[], now: number): CatalogState {
    if (catalogMatches(catalog, modelOptions, now) && catalog !== null) {
      return catalog;
    }
    catalog = buildCatalog(modelOptions, now);
    return catalog;
  }

  function lookupMatch(
    providerID: string,
    modelID: string,
    state: CatalogState
  ): SessionModelOption | undefined {
    if (state.index === null) {
      return findMatchingOption(providerID, modelID, state.options);
    }
    const referenceMatch = state.index.get(catalogRefKey(providerID, modelID));
    const gatewayMatch =
      providerID === KILO_PROVIDER_ID ? state.index.get(catalogGatewayKey(modelID)) : undefined;
    if (!referenceMatch) {
      return gatewayMatch?.option;
    }
    if (!gatewayMatch) {
      return referenceMatch.option;
    }
    return referenceMatch.index <= gatewayMatch.index ? referenceMatch.option : gatewayMatch.option;
  }

  function labelFor(model: ResolvedModel, state: CatalogState): string {
    const match = lookupMatch(model.providerID, model.modelID, state);
    return modelDisplayNameFromMatch(model.modelID, match);
  }

  function getPartRouted(part: Part, now: number): ResolvedModel | null {
    if (part.type !== 'step-finish') {
      return null;
    }
    const cached = readEntry(partCache, part, now);
    if (cached !== undefined) {
      return cached.value;
    }
    const value = getStepFinishRoutedModel(part) ?? null;
    trackCacheExpiry(now);
    writeEntry({
      map: partCache,
      key: part,
      value: { value, expiresAt: now + ttlMs },
      maxEntries: maxPartEntries,
    });
    return value;
  }

  function getInfoModel(message: StoredMessage, now: number): ResolvedModel | null {
    if (message.info.role !== 'assistant') {
      return null;
    }
    const cached = readEntry(infoCache, message.info, now);
    if (cached !== undefined) {
      return cached.value;
    }
    const value = resolveMessageInfoModel(message);
    trackCacheExpiry(now);
    writeEntry({
      map: infoCache,
      key: message.info,
      value: { value, expiresAt: now + ttlMs },
      maxEntries,
    });
    return value;
  }

  function findHint(
    message: StoredMessage,
    explicitHint: MessageSummary | undefined,
    now: number
  ): MessageSummary | undefined {
    if (explicitHint) {
      return explicitHint;
    }
    return readEntry(latestByMessageKey, messageKey(message), now);
  }

  function findLastRouted(
    parts: readonly Part[],
    range: PartRange,
    now: number
  ): { value: ResolvedModel; index: number } | null {
    for (let partIndex = range.end; partIndex >= range.start; partIndex -= 1) {
      const part = parts[partIndex];
      if (part) {
        const routed = getPartRouted(part, now);
        if (routed) {
          return { value: routed, index: partIndex };
        }
      }
    }
    return null;
  }

  function summarizeRouted(
    parts: readonly Part[],
    hint: MessageSummary | undefined,
    now: number
  ): RoutedScan {
    if (hint !== undefined) {
      if (hint.parts === parts) {
        return { lastRouted: hint.lastRouted, lastRoutedPartIndex: hint.lastRoutedPartIndex };
      }
      const alignment = alignReferences(hint.parts, parts);
      if (hint.lastRouted !== null && hint.lastRoutedPartIndex >= 0) {
        const mappedIndex = mapAlignedIndex({
          previousIndex: hint.lastRoutedPartIndex,
          previousLength: hint.parts.length,
          nextLength: parts.length,
          alignment,
        });
        if (mappedIndex >= 0 && parts[mappedIndex] === hint.parts[hint.lastRoutedPartIndex]) {
          const scanStart = Math.max(mappedIndex + 1, alignment.prefix);
          const scanEnd = parts.length - alignment.suffix - 1;
          const found =
            scanEnd >= scanStart
              ? findLastRouted(parts, { start: scanStart, end: scanEnd }, now)
              : null;
          if (found) {
            return { lastRouted: found.value, lastRoutedPartIndex: found.index };
          }
          return { lastRouted: hint.lastRouted, lastRoutedPartIndex: mappedIndex };
        }
      } else if (hint.lastRouted === null) {
        // The previous parts carried no routed model, so the unchanged
        // prefix and suffix still carry none; only changed parts can add one.
        const scanStart = alignment.prefix;
        const scanEnd = parts.length - alignment.suffix - 1;
        const found =
          scanEnd >= scanStart
            ? findLastRouted(parts, { start: scanStart, end: scanEnd }, now)
            : null;
        return {
          lastRouted: found?.value ?? null,
          lastRoutedPartIndex: found?.index ?? -1,
        };
      }
    }
    const found = findLastRouted(parts, { start: 0, end: parts.length - 1 }, now);
    return {
      lastRouted: found?.value ?? null,
      lastRoutedPartIndex: found?.index ?? -1,
    };
  }

  function summarizeMessage(
    message: StoredMessage,
    explicitHint: MessageSummary | undefined,
    now: number
  ): MessageSummary {
    const cached = readEntry(messageCache, message, now);
    if (cached !== undefined) {
      return cached;
    }

    let lastRouted: ResolvedModel | null = null;
    let lastRoutedPartIndex = -1;
    if (message.info.role === 'assistant' && message.parts.length > 0) {
      const scan = summarizeRouted(message.parts, findHint(message, explicitHint, now), now);
      lastRouted = scan.lastRouted;
      lastRoutedPartIndex = scan.lastRoutedPartIndex;
    }

    const resolved = lastRouted ?? getInfoModel(message, now);
    trackCacheExpiry(now);
    const summary: MessageSummary = {
      message,
      parts: message.parts,
      resolved,
      lastRouted,
      lastRoutedPartIndex,
      expiresAt: now + ttlMs,
    };
    writeEntry({
      map: messageCache,
      key: message,
      value: summary,
      maxEntries,
    });
    writeEntry({
      map: latestByMessageKey,
      key: messageKey(message),
      value: summary,
      maxEntries,
    });
    return summary;
  }

  function scanTranscript({
    messages,
    previousMessages,
    startInclusive,
    endInclusive,
    now,
  }: TranscriptScanInput): ModelSourceMatch | null {
    for (let index = endInclusive; index >= startInclusive; index -= 1) {
      const message = messages[index];
      if (message) {
        const previousMessage = previousMessages?.[index];
        const hint =
          previousMessage && previousMessage !== message
            ? readEntry(messageCache, previousMessage, now)
            : undefined;
        const summary = summarizeMessage(message, hint, now);
        if (summary.resolved) {
          return { message, index, resolved: summary.resolved };
        }
      }
    }
    return null;
  }

  function resolveTranscript(
    messages: readonly StoredMessage[],
    modelOptions: readonly SessionModelOption[]
  ): ChildSessionTranscriptResolution {
    const now = clock();
    expireIfNeeded(now);

    if (transcript !== null) {
      const previous = transcript;
      if (previous.messages === messages) {
        if (previous.sourceResolved === null) {
          if (previous.modelOptions !== modelOptions) {
            transcript = { ...previous, modelOptions };
          }
          return { source: null, sourceIndex: -1, resolved: null, label: null };
        }
        if (previous.modelOptions === modelOptions && catalogMatches(catalog, modelOptions, now)) {
          return {
            source: previous.sourceMessage,
            sourceIndex: previous.sourceIndex,
            resolved: previous.sourceResolved,
            label: previous.label,
          };
        }
        const nextCatalog = ensureCatalog(modelOptions, now);
        const label = labelFor(previous.sourceResolved, nextCatalog);
        transcript = {
          ...previous,
          modelOptions,
          label,
        };
        return {
          source: previous.sourceMessage,
          sourceIndex: previous.sourceIndex,
          resolved: previous.sourceResolved,
          label,
        };
      }

      const previousMessages = previous.messages;
      const suffix = alignSuffix(previousMessages, messages);
      let found: ModelSourceMatch | null = null;

      if (previous.sourceMessage !== null && previous.sourceResolved !== null) {
        const previousSuffixStart = previousMessages.length - suffix;
        if (previous.sourceIndex >= previousSuffixStart) {
          const mappedIndex =
            messages.length - suffix + (previous.sourceIndex - previousSuffixStart);
          if (mappedIndex >= 0 && messages[mappedIndex] === previous.sourceMessage) {
            found = {
              message: previous.sourceMessage,
              index: mappedIndex,
              resolved: previous.sourceResolved,
            };
          }
        }
      }

      // Scan backward from the last changed message and stop at the first
      // model source, so a streamed tail update resolves without walking the
      // unchanged prefix.
      found ??= scanTranscript({
        messages,
        previousMessages,
        startInclusive: 0,
        endInclusive: messages.length - suffix - 1,
        now,
      });

      const nextCatalog = found !== null ? ensureCatalog(modelOptions, now) : null;
      const label =
        found !== null && nextCatalog !== null ? labelFor(found.resolved, nextCatalog) : null;
      transcript = {
        messages,
        sourceMessage: found?.message ?? null,
        sourceIndex: found?.index ?? -1,
        sourceResolved: found?.resolved ?? null,
        modelOptions,
        label,
        expiresAt: now + ttlMs,
      };
      return {
        source: found?.message ?? null,
        sourceIndex: found?.index ?? -1,
        resolved: found?.resolved ?? null,
        label,
      };
    }

    const found = scanTranscript({
      messages,
      previousMessages: null,
      startInclusive: 0,
      endInclusive: messages.length - 1,
      now,
    });
    const nextCatalog = found !== null ? ensureCatalog(modelOptions, now) : null;
    const label =
      found !== null && nextCatalog !== null ? labelFor(found.resolved, nextCatalog) : null;
    transcript = {
      messages,
      sourceMessage: found?.message ?? null,
      sourceIndex: found?.index ?? -1,
      sourceResolved: found?.resolved ?? null,
      modelOptions,
      label,
      expiresAt: now + ttlMs,
    };
    return {
      source: found?.message ?? null,
      sourceIndex: found?.index ?? -1,
      resolved: found?.resolved ?? null,
      label,
    };
  }

  function resolveLabel(
    messages: readonly StoredMessage[],
    modelOptions: readonly SessionModelOption[]
  ): string | null {
    return resolveTranscript(messages, modelOptions).label;
  }

  function resolveMessageModel(message: StoredMessage): ResolvedModel | null {
    const now = clock();
    expireIfNeeded(now);
    return summarizeMessage(message, undefined, now).resolved;
  }

  function resolveModelLabel(
    model: ResolvedModel,
    modelOptions: readonly SessionModelOption[]
  ): string {
    const now = clock();
    expireIfNeeded(now);
    const nextCatalog = ensureCatalog(modelOptions, now);
    return labelFor(model, nextCatalog);
  }

  return {
    resolveLabel,
    resolveTranscript,
    resolveMessageModel,
    resolveModelLabel,
    invalidate: clearCaches,
    dispose: clearCaches,
  };
}

/**
 * Keep one bounded resolver per mounted card or sheet. The resolver is
 * invalidated synchronously when the session id changes and disposed when the
 * component unmounts.
 */
export function useChildSessionModelResolver(sessionKey: string | null): ChildSessionModelResolver {
  const resolverRef = useRef<ChildSessionModelResolver | null>(null);
  resolverRef.current ??= createChildSessionModelResolver();
  const resolver = resolverRef.current;
  const sessionRef = useRef(sessionKey);
  if (sessionRef.current !== sessionKey) {
    resolver.invalidate();
    sessionRef.current = sessionKey;
  }
  useEffect(
    () => () => {
      resolver.dispose();
    },
    [resolver]
  );
  return resolver;
}

/**
 * Resolve the display model for a child session from its transcript. The last
 * assistant message with model data wins; returns `null` when no model data
 * exists.
 */
export function getChildSessionModelLabel(
  childMessages: StoredMessage[],
  modelOptions: SessionModelOption[]
): string | null {
  return createChildSessionModelResolver().resolveLabel(childMessages, modelOptions);
}
