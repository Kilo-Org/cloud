/* eslint-disable max-lines -- Incremental conversation item cache and mapper stay together */
import type { Part, StoredMessage } from '@kilocode/cloud-agent-sdk';
import type {
  ConversationItemList,
  GroupedConversationItem,
} from '@/src/shared/agent-conversation';
import { getToolImage, getToolImagesRevision } from '@/src/shared/agent-tool-images';

/** CLI snapshot-init progress injected as a synthetic text part.
 *  Extension-owned mirror of `apps/mobile/src/components/agents/part-types.ts:15`. */
export const isSnapshotProgressPart = (part: Part): boolean =>
  part.type === 'text' && part.synthetic === true && part.text.includes('Initializing snapshot');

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

interface CachedMessage {
  info: StoredMessage['info'];
  items: GroupedConversationItem[];
  parts: StoredMessage['parts'];
  toolImagesRevision: number | undefined;
}

interface CachedPart {
  item: GroupedConversationItem | undefined;
  role: StoredMessage['info']['role'] | undefined;
  toolImagesRevision: number | undefined;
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
  readonly item: GroupedConversationItem | undefined;
}

const mapPart = (message: StoredMessage, part: Part, toolImagesRevision: number): MappedPart => {
  const cachedPart = partCache.get(part);
  if (
    cachedPart !== undefined &&
    (part.type !== 'text' || cachedPart.role === message.info.role) &&
    (cachedPart.toolImagesRevision === undefined ||
      cachedPart.toolImagesRevision === toolImagesRevision)
  ) {
    return {
      completedTool: cachedPart.toolImagesRevision !== undefined,
      item: cachedPart.item,
    };
  }

  const item = toConversationItem(message, part);
  const completedTool = isCompletedToolPart(part);
  partCache.set(part, {
    item,
    role: part.type === 'text' ? message.info.role : undefined,
    toolImagesRevision: completedTool ? toolImagesRevision : undefined,
  });
  return { completedTool, item };
};

const toItemSegment = (item: GroupedConversationItem | undefined): ItemSegment =>
  item === undefined ? EMPTY_ITEM_SEGMENT : [item];

const mapMessageItems = (
  message: StoredMessage,
  toolImagesRevision: number
): GroupedConversationItem[] => {
  const messageItems: GroupedConversationItem[] = [];
  let hasCompletedTool = false;

  for (const part of message.parts) {
    const mapped = mapPart(message, part, toolImagesRevision);
    if (mapped.item !== undefined) {
      messageItems.push(mapped.item);
    }
    if (mapped.completedTool) {
      hasCompletedTool = true;
    }
  }

  messageCache.set(message, {
    info: message.info,
    items: messageItems,
    parts: message.parts,
    toolImagesRevision: hasCompletedTool ? toolImagesRevision : undefined,
  });
  return messageItems;
};

const getMessageItems = (
  message: StoredMessage,
  toolImagesRevision: number
): GroupedConversationItem[] => {
  const cachedMessage = messageCache.get(message);
  return cachedMessage !== undefined &&
    cachedMessage.info === message.info &&
    cachedMessage.parts === message.parts &&
    (cachedMessage.toolImagesRevision === undefined ||
      cachedMessage.toolImagesRevision === toolImagesRevision)
    ? cachedMessage.items
    : mapMessageItems(message, toolImagesRevision);
};

interface CachedStaticPrefix {
  expiresAt: number;
  items: readonly GroupedConversationItem[];
  toolImagesRevision: number | undefined;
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
  toolImagesRevision: number,
  now: number
): CachedStaticPrefix => {
  const cached = getBoundedCacheEntry(staticPrefixCache, messages, now);
  if (
    cached !== undefined &&
    (cached.toolImagesRevision === undefined || cached.toolImagesRevision === toolImagesRevision)
  ) {
    return cached;
  }
  if (cached !== undefined) {
    staticPrefixCache.delete(messages);
  }

  const items: GroupedConversationItem[] = [];
  let hasCompletedTool = false;
  for (const message of messages) {
    const messageItems = getMessageItems(message, toolImagesRevision);
    if (messageCache.get(message)?.toolImagesRevision !== undefined) {
      hasCompletedTool = true;
    }
    for (const item of messageItems) {
      items.push(item);
    }
  }

  const entry: CachedStaticPrefix = {
    expiresAt: now + AGENT_CONVERSATION_CACHE_TTL_MS,
    items,
    toolImagesRevision: hasCompletedTool ? toolImagesRevision : undefined,
  };
  setBoundedCacheEntry(staticPrefixCache, messages, entry);
  return entry;
};

interface CachedIncrementalMessage {
  committedHasCompletedTool: boolean;
  committedSegments: ItemSegments;
  expiresAt: number;
  id: string;
  parts: readonly Part[];
  role: StoredMessage['info']['role'];
  tailHasCompletedTool: boolean;
  tailPart: Part | undefined;
  tailSegment: ItemSegment;
  toolImagesRevision: number | undefined;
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

const buildIncrementalMessage = (
  message: StoredMessage,
  toolImagesRevision: number,
  now: number
): IncrementalMessageResult => {
  const { info, parts } = message;
  const tailIndex = parts.length - 1;
  const committedSegments: ItemSegment[] = [];
  let committedHasCompletedTool = false;

  for (let index = 0; index < tailIndex; index += 1) {
    const part = parts[index];
    if (part !== undefined) {
      const mapped = mapPart(message, part, toolImagesRevision);
      if (mapped.item !== undefined) {
        committedSegments.push([mapped.item]);
      }
      if (mapped.completedTool) {
        committedHasCompletedTool = true;
      }
    }
  }

  const tailPart = parts[tailIndex];
  let tailSegment: ItemSegment = EMPTY_ITEM_SEGMENT;
  let tailHasCompletedTool = false;
  if (tailPart !== undefined) {
    const mapped = mapPart(message, tailPart, toolImagesRevision);
    tailSegment = toItemSegment(mapped.item);
    tailHasCompletedTool = mapped.completedTool;
  }

  const hasCompletedTool = committedHasCompletedTool || tailHasCompletedTool;
  const entry: CachedIncrementalMessage = {
    committedHasCompletedTool,
    committedSegments,
    expiresAt: now + AGENT_CONVERSATION_CACHE_TTL_MS,
    id: info.id,
    parts,
    role: info.role,
    tailHasCompletedTool,
    tailPart,
    tailSegment,
    toolImagesRevision: hasCompletedTool ? toolImagesRevision : undefined,
  };
  return { entry, span: { committed: committedSegments, tail: tailSegment } };
};

// eslint-disable-next-line max-params -- message, cached entry, image revision and clock stay positional on the streaming hot path.
const reuseIncrementalMessage = (
  message: StoredMessage,
  cached: CachedIncrementalMessage,
  toolImagesRevision: number,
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

  let { committedSegments, committedHasCompletedTool } = cached;
  let nextPartIndex = verifiedPrefixLength;
  let appendedSegments: ItemSegment[] | null = null;
  const appendCommitted = (segment: ItemSegment): void => {
    if (segment.length === 0) {
      return;
    }
    if (appendedSegments === null) {
      appendedSegments = [...committedSegments, segment];
    } else {
      appendedSegments.push(segment);
    }
  };

  const previousTailIndex = previousLength - 1;
  const hasReusableTail = previousLength > 0 && parts[previousTailIndex] === cached.tailPart;

  if (nextLength > previousLength && hasReusableTail) {
    appendCommitted(cached.tailSegment);
    committedHasCompletedTool ||= cached.tailHasCompletedTool;
    nextPartIndex = previousLength;
  }

  const nextTailIndex = nextLength - 1;
  for (let index = nextPartIndex; index < nextTailIndex; index += 1) {
    const part = parts[index];
    if (part !== undefined) {
      const mapped = mapPart(message, part, toolImagesRevision);
      appendCommitted(toItemSegment(mapped.item));
      if (mapped.completedTool) {
        committedHasCompletedTool = true;
      }
    }
  }
  if (appendedSegments !== null) {
    committedSegments = appendedSegments;
  }

  const reusesTail = nextLength === previousLength && hasReusableTail;
  const nextTailPart = parts[nextTailIndex];
  const tailPart = reusesTail ? cached.tailPart : nextTailPart;
  let tailSegment = reusesTail ? cached.tailSegment : EMPTY_ITEM_SEGMENT;
  let tailHasCompletedTool = reusesTail ? cached.tailHasCompletedTool : false;
  if (!reusesTail && nextTailPart !== undefined) {
    const mapped = mapPart(message, nextTailPart, toolImagesRevision);
    tailSegment = toItemSegment(mapped.item);
    tailHasCompletedTool = mapped.completedTool;
  }

  const hasCompletedTool = committedHasCompletedTool || tailHasCompletedTool;
  const entry: CachedIncrementalMessage = {
    committedHasCompletedTool,
    committedSegments,
    expiresAt: now + AGENT_CONVERSATION_CACHE_TTL_MS,
    id: info.id,
    parts,
    role,
    tailHasCompletedTool,
    tailPart,
    tailSegment,
    toolImagesRevision: hasCompletedTool ? toolImagesRevision : undefined,
  };
  return { entry, span: { committed: committedSegments, tail: tailSegment } };
};

const mapTailMessage = (
  message: StoredMessage,
  toolImagesRevision: number,
  now: number
): MessageSegmentSpan => {
  const key = getIncrementalMessageKey(message);
  const cached = getBoundedCacheEntry(incrementalMessageCache, key, now);
  if (cached !== undefined) {
    if (
      cached.toolImagesRevision === undefined ||
      cached.toolImagesRevision === toolImagesRevision
    ) {
      const reused = reuseIncrementalMessage(message, cached, toolImagesRevision, now);
      if (reused !== undefined) {
        setBoundedCacheEntry(incrementalMessageCache, key, reused.entry);
        return reused.span;
      }
    }
    incrementalMessageCache.delete(key);
  }

  const built = buildIncrementalMessage(message, toolImagesRevision, now);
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
  const toolImagesRevision = getToolImagesRevision();

  if (tailMessages.length === 0) {
    if (messages.length === 0) {
      return EMPTY_CONVERSATION_ITEM_LIST;
    }
    const prefix = getStaticPrefix(messages, toolImagesRevision, now);
    return createConversationItemList([prefix.items]);
  }

  const segments: ItemSegment[] = [];
  const prefix = getStaticPrefix(messages, toolImagesRevision, now);
  if (prefix.items.length > 0) {
    segments.push(prefix.items);
  }
  for (const message of tailMessages) {
    const span = mapTailMessage(message, toolImagesRevision, now);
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
  const toolImagesRevision = getToolImagesRevision();

  for (const message of messages) {
    const messageItems = getMessageItems(message, toolImagesRevision);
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
