/* eslint-disable max-lines -- Incremental conversation item cache and mapper stay together */
import { isSnapshotProgressPart } from '@kilocode/cloud-agent-sdk/part-utils';
import type { Part, StoredMessage } from '@kilocode/cloud-agent-sdk';
import type {
  ConversationItemList,
  GroupedConversationItem,
} from '@/src/shared/agent-conversation';
import {
  getToolImage,
  getToolImageChangesSince,
  getToolImagesCursor,
  getToolImagesRevision,
} from '@/src/shared/agent-tool-images';

/** True while this assistant message is still producing output. */
export const isMessageStreaming = (message: StoredMessage): boolean =>
  message.info.role === 'assistant' &&
  message.info.time.completed === undefined &&
  !message.info.error;

/** True when every part is the hidden synthetic snapshot progress, so the
 *  message shows no live output while it streams. */
export const isSnapshotOnlyMessage = (message: StoredMessage): boolean =>
  message.parts.length > 0 && message.parts.every(part => isSnapshotProgressPart(part));

/**
 * True when the agent is running but the newest message shows no live
 * assistant output — the gap between sending a prompt and the first
 * assistant token. A streaming message with only the hidden synthetic
 * snapshot progress also shows no live output. The indicator fills the gap.
 */
export const shouldShowWorkingIndicator = (
  isStreaming: boolean,
  messages: StoredMessage[]
): boolean => {
  if (!isStreaming) {
    return false;
  }
  const last = messages.at(-1);
  if (last === undefined) {
    return true;
  }
  return !isMessageStreaming(last) || isSnapshotOnlyMessage(last);
};

const buildToolExchange = (
  part: Extract<Part, { type: 'tool' }>
): Extract<GroupedConversationItem, { readonly type: 'tool-exchange' }> => {
  const toolCall = {
    arguments: part.state.input,
    id: part.id,
    name: part.tool,
    source: 'agent' as const,
    ...('title' in part.state && part.state.title !== undefined ? { title: part.state.title } : {}),
    type: 'tool-call' as const,
  };

  if (part.state.status === 'pending' || part.state.status === 'running') {
    return { toolCall, type: 'tool-exchange' };
  }

  if (part.state.status === 'error') {
    return {
      result: {
        error: part.state.error,
        id: `${part.id}-result`,
        ok: false,
        toolCallId: part.id,
        type: 'tool-result',
      },
      toolCall,
      type: 'tool-exchange',
    };
  }

  const imageDataUrl = getToolImage(part.id);
  return {
    result: {
      id: `${part.id}-result`,
      ok: true,
      toolCallId: part.id,
      type: 'tool-result',
      value: part.state.output,
      ...(imageDataUrl === undefined ? {} : { imageDataUrl }),
    },
    toolCall,
    type: 'tool-exchange',
  };
};

const toConversationItem = (
  message: StoredMessage,
  part: Part
): GroupedConversationItem | undefined => {
  if (part.type === 'text') {
    if (isSnapshotProgressPart(part) || part.text.trim() === '') {
      return undefined;
    }
    return {
      event: { id: part.id, role: message.info.role, text: part.text, type: 'message' },
      type: 'event',
    };
  }

  if (part.type === 'reasoning') {
    if (part.text.trim() === '') {
      return undefined;
    }
    return {
      event: { id: part.id, text: part.text, type: 'thinking' },
      type: 'event',
    };
  }

  if (part.type === 'tool') {
    return buildToolExchange(part);
  }

  return undefined;
};

interface ImageState {
  readonly cursor: number;
  readonly revision: number;
}

const readImageState = (): ImageState => ({
  cursor: getToolImagesCursor(),
  revision: getToolImagesRevision(),
});

interface ImageValidatedEntry {
  imageCursor: number;
  imageDeps: ReadonlySet<string>;
  imageRevision: number;
}

type ImageInvalidation =
  | { readonly kind: 'none' }
  | { readonly changedPartIds: ReadonlySet<string> | undefined; readonly kind: 'affected' };

const NONE_INVALIDATION: ImageInvalidation = { kind: 'none' };

const intersectsChangedPartIds = (
  dependencies: ReadonlySet<string>,
  changedPartIds: ReadonlySet<string>
): boolean => {
  if (dependencies.size === 0 || changedPartIds.size === 0) {
    return false;
  }
  for (const partId of changedPartIds) {
    if (dependencies.has(partId)) {
      return true;
    }
  }
  return false;
};

const getImageInvalidation = (entry: ImageValidatedEntry, state: ImageState): ImageInvalidation => {
  if (entry.imageRevision === state.revision || entry.imageDeps.size === 0) {
    return NONE_INVALIDATION;
  }
  const changes = getToolImageChangesSince(entry.imageCursor);
  if (changes.stale) {
    return { changedPartIds: undefined, kind: 'affected' };
  }
  if (!intersectsChangedPartIds(entry.imageDeps, changes.changedPartIds)) {
    return NONE_INVALIDATION;
  }
  return { changedPartIds: changes.changedPartIds, kind: 'affected' };
};

const markImageEntryValidated = (entry: ImageValidatedEntry, state: ImageState): void => {
  entry.imageCursor = state.cursor;
  entry.imageRevision = state.revision;
};

interface CachedMessage extends ImageValidatedEntry {
  info: StoredMessage['info'];
  items: GroupedConversationItem[];
  parts: StoredMessage['parts'];
}

interface CachedPart {
  imageCursor: number | undefined;
  imageRevision: number | undefined;
  item: GroupedConversationItem | undefined;
  role: StoredMessage['info']['role'] | undefined;
}

let messageCache = new WeakMap<StoredMessage, CachedMessage>();
let partCache = new WeakMap<Part, CachedPart>();

export const AGENT_CONVERSATION_CACHE_MAX_ENTRIES = 64;
export const AGENT_CONVERSATION_CACHE_TTL_MS = 60_000;

type ItemSegment = readonly GroupedConversationItem[];
type ItemSegments = readonly ItemSegment[];
const EMPTY_ITEM_SEGMENT: ItemSegment = [];
const EMPTY_MESSAGES: readonly StoredMessage[] = [];
const EMPTY_CONVERSATION_ITEM_LIST: ConversationItemList = {
  // eslint-disable-next-line unicorn/no-useless-undefined -- out-of-range access returns undefined
  at: () => undefined,
  length: 0,
};

const createConversationItemList = (rawSegments: ItemSegments): ConversationItemList => {
  const segments: ItemSegment[] = [];
  const ends: number[] = [];
  let total = 0;

  for (const segment of rawSegments) {
    if (segment.length > 0) {
      total += segment.length;
      segments.push(segment);
      ends.push(total);
    }
  }

  if (total === 0) {
    return EMPTY_CONVERSATION_ITEM_LIST;
  }

  return {
    at(index: number): GroupedConversationItem | undefined {
      if (!Number.isInteger(index)) {
        return undefined;
      }
      const normalized = index < 0 ? total + index : index;
      if (normalized < 0 || normalized >= total) {
        return undefined;
      }

      let low = 0;
      let high = ends.length - 1;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const end = ends[mid];
        if (end !== undefined && end > normalized) {
          high = mid;
        } else {
          low = mid + 1;
        }
      }

      const segment = segments[low];
      if (segment === undefined) {
        return undefined;
      }
      const start = low === 0 ? 0 : (ends[low - 1] ?? 0);
      return segment[normalized - start];
    },
    length: total,
  };
};

const isCompletedToolPart = (part: Part): boolean =>
  part.type === 'tool' &&
  part.state.status !== 'pending' &&
  part.state.status !== 'running' &&
  part.state.status !== 'error';

interface MappedPart {
  readonly completedTool: boolean;
  readonly imagePartId: string | undefined;
  readonly item: GroupedConversationItem | undefined;
}

type PartImageContext =
  | { readonly changedPartIds: ReadonlySet<string> | undefined; readonly kind: 'changed' }
  | { readonly kind: 'validate' };

const VALIDATE_PART_IMAGE_CONTEXT: PartImageContext = { kind: 'validate' };

const cachePart = (message: StoredMessage, part: Part, state: ImageState): MappedPart => {
  const item = toConversationItem(message, part);
  const completedTool = isCompletedToolPart(part);
  const imagePartId = completedTool ? part.id : undefined;
  partCache.set(part, {
    imageCursor: completedTool ? state.cursor : undefined,
    imageRevision: completedTool ? state.revision : undefined,
    item,
    role: part.type === 'text' ? message.info.role : undefined,
  });
  return { completedTool, imagePartId, item };
};

// eslint-disable-next-line max-params -- message, part, image state and invalidation context stay positional on the mapping hot path.
const mapPart = (
  message: StoredMessage,
  part: Part,
  state: ImageState,
  context: PartImageContext
): MappedPart => {
  const cachedPart = partCache.get(part);
  if (cachedPart !== undefined && (part.type !== 'text' || cachedPart.role === message.info.role)) {
    if (cachedPart.imageRevision === undefined) {
      return { completedTool: false, imagePartId: undefined, item: cachedPart.item };
    }
    let affected = false;
    if (context.kind === 'changed') {
      affected = context.changedPartIds === undefined || context.changedPartIds.has(part.id);
    } else if (cachedPart.imageRevision !== state.revision) {
      const changes = getToolImageChangesSince(cachedPart.imageCursor ?? 0);
      affected = changes.stale || changes.changedPartIds.has(part.id);
    }
    if (!affected) {
      cachedPart.imageCursor = state.cursor;
      cachedPart.imageRevision = state.revision;
      return { completedTool: true, imagePartId: part.id, item: cachedPart.item };
    }
  }

  return cachePart(message, part, state);
};

const toItemSegment = (item: GroupedConversationItem | undefined): ItemSegment =>
  item === undefined ? EMPTY_ITEM_SEGMENT : [item];

const mapMessageItems = (
  message: StoredMessage,
  state: ImageState,
  context: PartImageContext
): GroupedConversationItem[] => {
  const messageItems: GroupedConversationItem[] = [];
  const imageDeps = new Set<string>();

  for (const part of message.parts) {
    const mapped = mapPart(message, part, state, context);
    if (mapped.item !== undefined) {
      messageItems.push(mapped.item);
    }
    if (mapped.imagePartId !== undefined) {
      imageDeps.add(mapped.imagePartId);
    }
  }

  messageCache.set(message, {
    imageCursor: state.cursor,
    imageDeps,
    imageRevision: state.revision,
    info: message.info,
    items: messageItems,
    parts: message.parts,
  });
  return messageItems;
};

const getMessageItems = (message: StoredMessage, state: ImageState): GroupedConversationItem[] => {
  const cachedMessage = messageCache.get(message);
  if (
    cachedMessage !== undefined &&
    cachedMessage.info === message.info &&
    cachedMessage.parts === message.parts
  ) {
    const invalidation = getImageInvalidation(cachedMessage, state);
    if (invalidation.kind === 'none') {
      markImageEntryValidated(cachedMessage, state);
      return cachedMessage.items;
    }
    return mapMessageItems(message, state, {
      changedPartIds: invalidation.changedPartIds,
      kind: 'changed',
    });
  }
  return mapMessageItems(message, state, VALIDATE_PART_IMAGE_CONTEXT);
};

interface CachedStaticPrefix extends ImageValidatedEntry {
  expiresAt: number;
  items: readonly GroupedConversationItem[];
}

const staticPrefixCache = new Map<readonly StoredMessage[], CachedStaticPrefix>();

const sweepExpiredCacheEntries = <Key, Value extends { expiresAt: number }>(
  cache: Map<Key, Value>,
  now: number
): void => {
  for (const [key, value] of cache) {
    if (value.expiresAt <= now) {
      cache.delete(key);
    }
  }
};

const getBoundedCacheEntry = <Key, Value extends { expiresAt: number }>(
  cache: Map<Key, Value>,
  key: Key,
  now: number
): Value | undefined => {
  sweepExpiredCacheEntries(cache, now);
  return cache.get(key);
};

const setBoundedCacheEntry = <Key, Value>(cache: Map<Key, Value>, key: Key, value: Value): void => {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > AGENT_CONVERSATION_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done === true) {
      break;
    }
    cache.delete(oldest.value);
  }
};

const getStaticPrefix = (
  messages: readonly StoredMessage[],
  state: ImageState,
  now: number
): CachedStaticPrefix => {
  const cached = getBoundedCacheEntry(staticPrefixCache, messages, now);
  if (cached !== undefined) {
    const invalidation = getImageInvalidation(cached, state);
    if (invalidation.kind === 'none') {
      markImageEntryValidated(cached, state);
      return cached;
    }
    staticPrefixCache.delete(messages);
  }

  const items: GroupedConversationItem[] = [];
  const imageDeps = new Set<string>();
  for (const message of messages) {
    const messageItems = getMessageItems(message, state);
    const cachedMessage = messageCache.get(message);
    if (cachedMessage !== undefined) {
      for (const partId of cachedMessage.imageDeps) {
        imageDeps.add(partId);
      }
    }
    for (const item of messageItems) {
      items.push(item);
    }
  }

  const entry: CachedStaticPrefix = {
    expiresAt: now + AGENT_CONVERSATION_CACHE_TTL_MS,
    imageCursor: state.cursor,
    imageDeps,
    imageRevision: state.revision,
    items,
  };
  setBoundedCacheEntry(staticPrefixCache, messages, entry);
  return entry;
};

interface CachedIncrementalMessage extends ImageValidatedEntry {
  committedDeps: Map<string, number[]>;
  committedHasCompletedTool: boolean;
  committedPartIndices: number[];
  committedSegments: ItemSegment[];
  expiresAt: number;
  id: string;
  parts: readonly Part[];
  role: StoredMessage['info']['role'];
  tailHasCompletedTool: boolean;
  tailPart: Part | undefined;
  tailPartId: string | undefined;
  tailSegment: ItemSegment;
}

interface MessageSegmentSpan {
  readonly committed: ItemSegments;
  readonly tail: ItemSegment;
}

interface IncrementalMessageResult {
  readonly entry: CachedIncrementalMessage;
  readonly span: MessageSegmentSpan;
}

const incrementalMessageCache = new Map<string, CachedIncrementalMessage>();

const getIncrementalMessageKey = (message: StoredMessage): string =>
  `${message.info.sessionID}:${message.info.id}`;

const addCommittedDependency = (
  dependencies: Map<string, number[]>,
  partId: string,
  segmentIndex: number
): void => {
  const existing = dependencies.get(partId);
  if (existing === undefined) {
    dependencies.set(partId, [segmentIndex]);
  } else {
    existing.push(segmentIndex);
  }
};

const buildIncrementalMessage = (
  message: StoredMessage,
  state: ImageState,
  now: number
): IncrementalMessageResult => {
  const { info, parts } = message;
  const tailIndex = parts.length - 1;
  const committedSegments: ItemSegment[] = [];
  const committedPartIndices: number[] = [];
  const committedDeps = new Map<string, number[]>();
  let committedHasCompletedTool = false;

  for (let index = 0; index < tailIndex; index += 1) {
    const part = parts[index];
    if (part !== undefined) {
      const mapped = mapPart(message, part, state, VALIDATE_PART_IMAGE_CONTEXT);
      if (mapped.item !== undefined) {
        const segmentIndex = committedSegments.length;
        committedSegments.push([mapped.item]);
        committedPartIndices.push(index);
        if (mapped.imagePartId !== undefined) {
          addCommittedDependency(committedDeps, mapped.imagePartId, segmentIndex);
        }
      }
      if (mapped.completedTool) {
        committedHasCompletedTool = true;
      }
    }
  }

  const tailPart = parts[tailIndex];
  const mappedTail =
    tailPart === undefined
      ? undefined
      : mapPart(message, tailPart, state, VALIDATE_PART_IMAGE_CONTEXT);
  const tailSegment =
    mappedTail === undefined ? EMPTY_ITEM_SEGMENT : toItemSegment(mappedTail.item);
  const tailHasCompletedTool = mappedTail?.completedTool ?? false;
  const tailPartId = mappedTail?.imagePartId;

  const imageDeps = new Set<string>(committedDeps.keys());
  if (tailPartId !== undefined) {
    imageDeps.add(tailPartId);
  }
  const entry: CachedIncrementalMessage = {
    committedDeps,
    committedHasCompletedTool,
    committedPartIndices,
    committedSegments,
    expiresAt: now + AGENT_CONVERSATION_CACHE_TTL_MS,
    id: info.id,
    imageCursor: state.cursor,
    imageDeps,
    imageRevision: state.revision,
    parts,
    role: info.role,
    tailHasCompletedTool,
    tailPart,
    tailPartId,
    tailSegment,
  };
  return { entry, span: { committed: committedSegments, tail: tailSegment } };
};

// eslint-disable-next-line max-params -- message, cached entry, image state and clock stay positional on the streaming hot path.
const reuseIncrementalMessage = (
  message: StoredMessage,
  cached: CachedIncrementalMessage,
  state: ImageState,
  now: number
): IncrementalMessageResult | undefined => {
  const { info, parts } = message;
  const { role } = info;
  if (role !== cached.role || info.id !== cached.id) {
    return undefined;
  }

  const { parts: previousParts } = cached;
  const previousLength = previousParts.length;
  const nextLength = parts.length;
  if (nextLength < previousLength) {
    return undefined;
  }

  const verifiedPrefixLength = previousLength > 0 ? previousLength - 1 : 0;
  for (let index = 0; index < verifiedPrefixLength; index += 1) {
    if (parts[index] !== previousParts[index]) {
      return undefined;
    }
  }

  const {
    committedDeps: initialCommittedDeps,
    committedHasCompletedTool: initialCommittedHasCompletedTool,
    committedPartIndices: initialCommittedPartIndices,
    committedSegments: initialCommittedSegments,
    tailHasCompletedTool: initialTailHasCompletedTool,
    tailPart: cachedTailPart,
    tailPartId: initialTailPartId,
    tailSegment: initialTailSegment,
  } = cached;
  let committedSegments = initialCommittedSegments;
  let committedPartIndices = initialCommittedPartIndices;
  let committedDeps = initialCommittedDeps;
  let committedHasCompletedTool = initialCommittedHasCompletedTool;
  let tailSegment = initialTailSegment;
  let tailHasCompletedTool = initialTailHasCompletedTool;
  let tailPartId = initialTailPartId;

  const hasReusableTail = previousLength > 0 && parts[previousLength - 1] === cachedTailPart;

  const ensureCommittedArrays = (): void => {
    if (committedSegments === cached.committedSegments) {
      committedSegments = [...committedSegments];
      committedPartIndices = [...committedPartIndices];
    }
  };
  const ensureCommittedDeps = (): void => {
    if (committedDeps === cached.committedDeps) {
      const copied = new Map<string, number[]>();
      for (const [partId, indices] of cached.committedDeps) {
        copied.set(partId, [...indices]);
      }
      committedDeps = copied;
    }
  };

  const invalidation = getImageInvalidation(cached, state);
  if (invalidation.kind === 'affected') {
    const affectedIds = invalidation.changedPartIds ?? cached.imageDeps;
    const remapAffectedPart = (partId: string): void => {
      const committedIndices = cached.committedDeps.get(partId);
      if (committedIndices !== undefined) {
        ensureCommittedArrays();
        for (const segmentIndex of committedIndices) {
          const partIndex = cached.committedPartIndices[segmentIndex] ?? -1;
          const part = parts[partIndex];
          if (part !== undefined) {
            const mapped = cachePart(message, part, state);
            committedSegments[segmentIndex] = toItemSegment(mapped.item);
            if (mapped.completedTool) {
              committedHasCompletedTool = true;
            }
          }
        }
      }
      if (hasReusableTail && tailPartId === partId && cachedTailPart !== undefined) {
        const mapped = cachePart(message, cachedTailPart, state);
        tailSegment = toItemSegment(mapped.item);
        tailHasCompletedTool = mapped.completedTool;
        tailPartId = mapped.imagePartId;
      }
    };
    for (const partId of affectedIds) {
      if (cached.imageDeps.has(partId)) {
        remapAffectedPart(partId);
      }
    }
  }

  if (nextLength > previousLength && hasReusableTail) {
    if (tailSegment.length > 0) {
      ensureCommittedArrays();
      const segmentIndex = committedSegments.length;
      committedSegments.push(tailSegment);
      committedPartIndices.push(previousLength - 1);
      if (tailPartId !== undefined) {
        ensureCommittedDeps();
        addCommittedDependency(committedDeps, tailPartId, segmentIndex);
        committedHasCompletedTool = true;
      } else if (tailHasCompletedTool) {
        committedHasCompletedTool = true;
      }
    } else if (tailHasCompletedTool) {
      committedHasCompletedTool = true;
    }
  }

  const nextTailIndex = nextLength - 1;
  const nextPartIndex =
    nextLength > previousLength && hasReusableTail ? previousLength : verifiedPrefixLength;
  for (let index = nextPartIndex; index < nextTailIndex; index += 1) {
    const part = parts[index];
    if (part !== undefined) {
      const mapped = mapPart(message, part, state, VALIDATE_PART_IMAGE_CONTEXT);
      if (mapped.item !== undefined) {
        ensureCommittedArrays();
        const segmentIndex = committedSegments.length;
        committedSegments.push([mapped.item]);
        committedPartIndices.push(index);
        if (mapped.imagePartId !== undefined) {
          ensureCommittedDeps();
          addCommittedDependency(committedDeps, mapped.imagePartId, segmentIndex);
        }
      }
      if (mapped.completedTool) {
        committedHasCompletedTool = true;
      }
    }
  }

  const reusesTail = nextLength === previousLength && hasReusableTail;
  const nextTailPart = parts[nextTailIndex];
  const tailPart = reusesTail ? cachedTailPart : nextTailPart;
  if (!reusesTail) {
    if (nextTailPart === undefined) {
      tailSegment = EMPTY_ITEM_SEGMENT;
      tailHasCompletedTool = false;
      tailPartId = undefined;
    } else {
      const mapped = mapPart(message, nextTailPart, state, VALIDATE_PART_IMAGE_CONTEXT);
      tailSegment = toItemSegment(mapped.item);
      tailHasCompletedTool = mapped.completedTool;
      tailPartId = mapped.imagePartId;
    }
  }

  const dependenciesChanged =
    committedDeps !== cached.committedDeps || tailPartId !== cached.tailPartId;
  const imageDeps = dependenciesChanged
    ? new Set<string>([...committedDeps.keys(), ...(tailPartId === undefined ? [] : [tailPartId])])
    : cached.imageDeps;
  const entry: CachedIncrementalMessage = {
    committedDeps,
    committedHasCompletedTool,
    committedPartIndices,
    committedSegments,
    expiresAt: now + AGENT_CONVERSATION_CACHE_TTL_MS,
    id: info.id,
    imageCursor: state.cursor,
    imageDeps,
    imageRevision: state.revision,
    parts,
    role,
    tailHasCompletedTool,
    tailPart,
    tailPartId,
    tailSegment,
  };
  return { entry, span: { committed: committedSegments, tail: tailSegment } };
};

const mapTailMessage = (
  message: StoredMessage,
  state: ImageState,
  now: number
): MessageSegmentSpan => {
  const key = getIncrementalMessageKey(message);
  const cached = getBoundedCacheEntry(incrementalMessageCache, key, now);
  if (cached !== undefined) {
    const reused = reuseIncrementalMessage(message, cached, state, now);
    if (reused !== undefined) {
      setBoundedCacheEntry(incrementalMessageCache, key, reused.entry);
      return reused.span;
    }
    incrementalMessageCache.delete(key);
  }

  const built = buildIncrementalMessage(message, state, now);
  setBoundedCacheEntry(incrementalMessageCache, key, built.entry);
  return built.span;
};

/**
 * Map stored agent messages to an immutable indexed conversation item list.
 * Static prefix and streaming tail segments are cached separately so a streamed
 * token update does not flatten history or rescan stable parts.
 */
export const toAgentConversationItemList = (
  messages: readonly StoredMessage[],
  tailMessages: readonly StoredMessage[] = EMPTY_MESSAGES
): ConversationItemList => {
  const now = Date.now();
  const state = readImageState();

  if (tailMessages.length === 0) {
    if (messages.length === 0) {
      return EMPTY_CONVERSATION_ITEM_LIST;
    }
    const prefix = getStaticPrefix(messages, state, now);
    return createConversationItemList([prefix.items]);
  }

  const segments: ItemSegment[] = [];
  const prefix = getStaticPrefix(messages, state, now);
  if (prefix.items.length > 0) {
    segments.push(prefix.items);
  }
  for (const message of tailMessages) {
    const span = mapTailMessage(message, state, now);
    for (const segment of span.committed) {
      if (segment.length > 0) {
        segments.push(segment);
      }
    }
    if (span.tail.length > 0) {
      segments.push(span.tail);
    }
  }
  return createConversationItemList(segments);
};

export const clearAgentConversationCache = (): void => {
  staticPrefixCache.clear();
  incrementalMessageCache.clear();
  messageCache = new WeakMap();
  partCache = new WeakMap();
};

/**
 * Map stored agent messages to the shared conversation items the browser
 * renderer consumes. Parts keep their stored order within each message.
 * Unchanged messages and parts are served from WeakMap caches so streaming
 * frames only convert the parts that changed.
 */
export const toAgentConversationItems = (messages: StoredMessage[]): GroupedConversationItem[] => {
  const items: GroupedConversationItem[] = [];
  const state = readImageState();

  for (const message of messages) {
    const messageItems = getMessageItems(message, state);
    for (const item of messageItems) {
      items.push(item);
    }
  }

  return items;
};

/**
 * Id of the last text part of the last message still streaming. Feeds
 * `ConversationList`'s `streamingMessageId`, which force-expands code blocks
 * while they stream. `undefined` when no assistant message is live.
 */
export const getStreamingTextPartId = (messages: StoredMessage[]): string | undefined => {
  const message = messages.findLast(candidate => isMessageStreaming(candidate));
  return message?.parts.findLast(part => part.type === 'text' && !isSnapshotProgressPart(part))?.id;
};
