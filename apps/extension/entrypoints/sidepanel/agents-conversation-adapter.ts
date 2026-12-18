import type { Part, StoredMessage } from '@kilocode/cloud-agent-sdk';
import type { GroupedConversationItem } from '@/src/shared/agent-conversation';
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

const messageCache = new WeakMap<StoredMessage, CachedMessage>();
const partCache = new WeakMap<Part, CachedPart>();

const isCompletedToolPart = (part: Part): boolean =>
  part.type === 'tool' &&
  part.state.status !== 'pending' &&
  part.state.status !== 'running' &&
  part.state.status !== 'error';

const mapMessageItems = (
  message: StoredMessage,
  toolImagesRevision: number
): GroupedConversationItem[] => {
  const messageItems: GroupedConversationItem[] = [];
  let hasCompletedTool = false;

  for (const part of message.parts) {
    const cachedPart = partCache.get(part);
    if (
      cachedPart !== undefined &&
      (part.type !== 'text' || cachedPart.role === message.info.role) &&
      (cachedPart.toolImagesRevision === undefined ||
        cachedPart.toolImagesRevision === toolImagesRevision)
    ) {
      if (cachedPart.item !== undefined) {
        messageItems.push(cachedPart.item);
      }
      if (cachedPart.toolImagesRevision !== undefined) {
        hasCompletedTool = true;
      }
    } else {
      const item = toConversationItem(message, part);
      const completedTool = isCompletedToolPart(part);
      partCache.set(part, {
        item,
        role: part.type === 'text' ? message.info.role : undefined,
        toolImagesRevision: completedTool ? toolImagesRevision : undefined,
      });
      if (item !== undefined) {
        messageItems.push(item);
      }
      if (completedTool) {
        hasCompletedTool = true;
      }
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
    const cachedMessage = messageCache.get(message);
    const messageItems =
      cachedMessage !== undefined &&
      cachedMessage.info === message.info &&
      cachedMessage.parts === message.parts &&
      (cachedMessage.toolImagesRevision === undefined ||
        cachedMessage.toolImagesRevision === toolImagesRevision)
        ? cachedMessage.items
        : mapMessageItems(message, toolImagesRevision);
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
