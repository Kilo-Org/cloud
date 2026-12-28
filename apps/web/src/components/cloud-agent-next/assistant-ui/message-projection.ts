import type { ThreadMessageLike } from '@assistant-ui/react';
import type {
  MessageDeliveryState,
  PreparationAttempt,
  SessionCommit,
} from '@kilocode/cloud-agent-sdk';
import { isAssistantInterruptError } from '../message-error';
import {
  canGroupConversationMessages,
  getVisibleAssistantParts,
  groupConversationMessages,
} from '../message-presentation';
import {
  isAssistantMessage,
  isCompactionPart,
  isMessageStreaming,
  isPartStreaming,
  type Part,
  type StoredMessage,
} from '../types';
import {
  groupAssistantParts,
  groupConsecutiveAssistantMessages,
  summarizeAgentWork,
} from '../shared-transcript-presentation';
import { getToolActivity } from '../toolCardUtils';
import { reconcileGroupIdentities, type TranscriptGroupIdentity } from './group-identity';
import type {
  CloudMessagePresentation,
  CloudProjectedMessage,
  CloudProjectionInput,
} from './presentation-types';

const noPreparations: ReadonlyMap<string, readonly PreparationAttempt[]> = new Map();
const noCommits: ReadonlyMap<string, readonly SessionCommit[]> = new Map();
const noPending: ReadonlyMap<string, MessageDeliveryState> = new Map();
const noSending: ReadonlySet<string> = new Set();
const emptyPreparations: readonly PreparationAttempt[] = [];
const emptyCommits: readonly SessionCommit[] = [];
type ContentPart = Exclude<ThreadMessageLike['content'], string>[number];

type CachedMessageGroup = {
  sources: StoredMessage[];
  itemIds: readonly string[];
  identityId: string;
  row: CloudProjectedMessage;
  startIndex: number;
  endIndex: number;
};

function projectPart(part: Part, streaming: boolean): ContentPart {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return {
        type: part.type,
        id: part.id,
        text: part.text,
        status: { type: streaming && isPartStreaming(part) ? 'running' : 'complete' },
      };
    case 'tool':
      return {
        type: 'tool-call',
        toolCallId: part.callID,
        toolName: part.tool,
        // The SDK allows non-JSON values in input. The original typed input and
        // structured output stay in presentation.parts instead of a lossy JSON cast.
        argsText:
          part.state.status === 'pending' ? part.state.raw : JSON.stringify(part.state.input),
        ...(part.state.status === 'completed'
          ? {
              result: {
                output: part.state.output,
                metadata: part.state.metadata,
                attachments: part.state.attachments,
              },
            }
          : part.state.status === 'error'
            ? { result: { error: part.state.error, metadata: part.state.metadata }, isError: true }
            : {}),
      };
    default:
      // Files include stripped URLs and Cloud-specific rendering rules. Data
      // parts preserve these records without upstream URL sanitization or uploads.
      return { type: 'data', id: part.id, name: 'cloud-part', data: part };
  }
}

function messageStatus(
  last: StoredMessage,
  streaming: boolean,
  error: Extract<StoredMessage['info'], { role: 'assistant' }>['error']
): ThreadMessageLike['status'] {
  if (last.info.role !== 'assistant') return undefined;
  if (error) {
    return {
      type: 'incomplete',
      reason: isAssistantInterruptError(error) ? 'cancelled' : 'error',
    };
  }
  return streaming ? { type: 'running' } : { type: 'complete', reason: 'stop' };
}

function sameSources(left: readonly StoredMessage[], right: readonly StoredMessage[]): boolean {
  return left.length === right.length && left.every((message, index) => message === right[index]);
}

function sameLookup<T>(left: ReadonlyMap<string, T>, right: ReadonlyMap<string, T>): boolean {
  return left === right || (left.size === 0 && right.size === 0);
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left === right || (left.size === 0 && right.size === 0);
}

function unresolvedParentId(
  info: StoredMessage['info'],
  messageIds: ReadonlySet<string>
): string | undefined {
  if (!isAssistantMessage(info)) return undefined;
  const parentId = info.parentID;
  return parentId && !messageIds.has(parentId) ? parentId : undefined;
}

function adjustUnresolvedParent(
  counts: Map<string, number>,
  parentId: string | undefined,
  delta: number
): void {
  if (!parentId) return;
  const next = (counts.get(parentId) ?? 0) + delta;
  if (next > 0) {
    counts.set(parentId, next);
  } else {
    counts.delete(parentId);
  }
}

/** One projector per transcript. Cache rows, never canonical SDK state. */
export function createCloudMessageProjector(options?: {
  groupingMode?: CloudProjectionInput['groupingMode'];
}) {
  const defaultGroupingMode = options?.groupingMode;
  let previousGroups: CachedMessageGroup[] = [];
  let previousRows = new Map<string, CloudProjectedMessage>();
  let previousMessages: StoredMessage[] = [];
  let previousMessageIds = new Set<string>();
  let previousUnresolvedParentIds = new Map<string, number>();
  let previousHasDuplicateIds = false;
  let previousHadExplicitGroups = false;
  let previousGroupingMode: CloudProjectionInput['groupingMode'];
  let previousPresentationMode: NonNullable<CloudProjectionInput['presentationMode']> = 'live';
  let previousIsStreaming = false;
  let previousPreparations: ReadonlyMap<string, readonly PreparationAttempt[]> = noPreparations;
  let previousCommits: ReadonlyMap<string, readonly SessionCommit[]> = noCommits;
  let previousPending: ReadonlyMap<string, MessageDeliveryState> = noPending;
  let previousSending: ReadonlySet<string> = noSending;
  let hasPrevious = false;
  const partsCache = new WeakMap<Part, { streaming: boolean; content: ContentPart }>();

  return (input: CloudProjectionInput): readonly CloudProjectedMessage[] => {
    const groupingMode = input.groupingMode ?? defaultGroupingMode;
    const presentationMode = input.presentationMode ?? 'live';
    const segmentMode = presentationMode === 'historical' ? 'shared' : 'live';
    const modeChanged = hasPrevious && presentationMode !== previousPresentationMode;
    const preparations = input.preparationByMessageId ?? noPreparations;
    const commits = input.commitsAfterMessage ?? noCommits;
    const pending = input.pendingMessages ?? noPending;
    const sending = input.sendingMessageIds ?? noSending;

    const projectGroup = (
      sources: StoredMessage[],
      id: string,
      cached: CloudProjectedMessage | undefined
    ): CloudProjectedMessage => {
      const first = sources[0];
      const last = sources.at(-1);
      if (!first || !last) {
        throw new Error('Cannot project an empty message group');
      }
      const streaming = input.isStreaming && isMessageStreaming(last);
      const error = isAssistantMessage(last.info) ? last.info.error : undefined;
      const deliveryState = pending.get(first.info.id);
      const isSending = sending.has(first.info.id);
      const anchoredPreparations = preparations.get(first.info.id) ?? emptyPreparations;
      const anchoredCommits = commits.get(last.info.id) ?? emptyCommits;
      const old = cached?.presentation;
      if (
        cached &&
        old &&
        sameSources(old.sources, sources) &&
        old.isStreaming === streaming &&
        old.error === error &&
        !modeChanged &&
        old.deliveryState === deliveryState &&
        old.isSending === isSending &&
        old.preparations === anchoredPreparations &&
        old.commits === anchoredCommits
      ) {
        return cached;
      }

      const parts = sources.flatMap(source =>
        source.parts.map(part => ({
          id: part.id,
          messageId: source.info.id,
          source: part,
          ...(part.type === 'tool' ? { toolCallId: part.callID } : {}),
        }))
      );
      const sourceParts = parts.map(part => part.source);
      const visible =
        first.info.role === 'assistant' ? getVisibleAssistantParts(sourceParts) : sourceParts;
      const visiblePartIndices = new Map(visible.map((part, index) => [part, index]));
      const segments = groupAssistantParts(visible, segmentMode);
      const segmentIds = reconcileGroupIdentities(
        segments.map(segment => segment.parts.map(part => part.id)),
        (modeChanged ? [] : old?.segments)?.map(segment => ({
          id: segment.id,
          itemIds: segment.parts.map(part => part.id),
        })) ?? []
      );
      const presentation: CloudMessagePresentation = {
        id: first.info.id,
        messageIds: sources.map(source => source.info.id),
        sources,
        parts,
        visibleParts: visible,
        segments: segments.map((segment, index) => {
          const id = segmentIds[index]?.id ?? '';
          const partIndices = segment.parts.map(part => {
            const index = visiblePartIndices.get(part);
            if (index === undefined) {
              throw new Error(`Visible part ${part.id} missing from projected message`);
            }
            return index;
          });
          if (segment.type === 'chat') return { ...segment, id, partIndices };
          const activePart =
            segmentMode === 'live' && streaming
              ? segment.parts.findLast(isPartStreaming)
              : undefined;
          const working = activePart !== undefined;
          const summary = working ? summarizeAgentWork(segment.parts, true) : segment.summary;
          return {
            ...segment,
            id,
            partIndices,
            scrollAnchorIds: segment.parts.map(part => part.id),
            working,
            summary,
            activity: activePart
              ? activePart.type === 'tool'
                ? getToolActivity(activePart)
                : 'Thinking'
              : undefined,
          };
        }),
        displayTimestamp: last.info.time.created,
        isStreaming: streaming,
        ...(error !== undefined ? { error } : {}),
        deliveryState,
        isSending,
        preparations: anchoredPreparations,
        commits: anchoredCommits,
      };
      const content = visible.map(part => {
        const partStreaming = streaming && isPartStreaming(part);
        const cachedPart = partsCache.get(part);
        if (cachedPart?.streaming === partStreaming) return cachedPart.content;
        const content = projectPart(part, partStreaming);
        partsCache.set(part, { streaming: partStreaming, content });
        return content;
      });
      return {
        presentation,
        message: {
          id,
          role: first.info.role,
          createdAt: new Date(last.info.time.created),
          content,
          status: messageStatus(last, streaming, error),
          metadata: { custom: { cloud: presentation } },
        },
      };
    };

    const fullProjection = (): readonly CloudProjectedMessage[] => {
      const snapshot = [...input.messages];
      const groups = input.messageGroups
        ? input.messageGroups.map(group => [...group])
        : groupingMode === 'consecutive-assistant'
          ? groupConsecutiveAssistantMessages([...input.messages])
          : groupConversationMessages([...input.messages], preparations, commits);
      const previousIdentities: TranscriptGroupIdentity[] = previousGroups.map(group => ({
        id: group.identityId,
        itemIds: group.itemIds,
      }));
      const identities = reconcileGroupIdentities(
        groups.map(sources => sources.map(source => source.info.id)),
        previousIdentities
      );
      const rows: CloudProjectedMessage[] = [];
      const nextGroups: CachedMessageGroup[] = [];
      const nextRows = new Map<string, CloudProjectedMessage>();
      const nextMessageIds = new Set<string>();
      const nextUnresolvedParentIds = new Map<string, number>();
      let hasDuplicateIds = false;

      for (const message of snapshot) {
        const id = message.info.id;
        if (nextMessageIds.has(id)) hasDuplicateIds = true;
        nextMessageIds.add(id);
      }
      for (const message of snapshot) {
        adjustUnresolvedParent(
          nextUnresolvedParentIds,
          unresolvedParentId(message.info, nextMessageIds),
          1
        );
      }

      let messageIndex = 0;
      for (const [index, sources] of groups.entries()) {
        const first = sources[0];
        const last = sources.at(-1);
        if (!first || !last) continue;
        const identity = identities[index];
        const id = identity?.id ?? first.info.id;
        const row = projectGroup(sources, id, previousRows.get(id));
        rows.push(row);
        nextRows.set(id, row);
        nextGroups.push({
          sources,
          itemIds: identity?.itemIds ?? sources.map(source => source.info.id),
          identityId: id,
          row,
          startIndex: messageIndex,
          endIndex: messageIndex + sources.length,
        });
        messageIndex += sources.length;
      }

      previousGroups = nextGroups;
      previousRows = nextRows;
      previousMessages = snapshot;
      previousMessageIds = nextMessageIds;
      previousUnresolvedParentIds = nextUnresolvedParentIds;
      previousHasDuplicateIds = hasDuplicateIds;
      previousHadExplicitGroups = input.messageGroups !== undefined;
      previousGroupingMode = groupingMode;
      previousPresentationMode = presentationMode;
      previousIsStreaming = input.isStreaming;
      previousPreparations = preparations;
      previousCommits = commits;
      previousPending = pending;
      previousSending = sending;
      hasPrevious = true;
      return rows;
    };

    if (
      !hasPrevious ||
      previousHadExplicitGroups ||
      input.messageGroups !== undefined ||
      groupingMode !== previousGroupingMode ||
      presentationMode !== previousPresentationMode ||
      !sameLookup(preparations, previousPreparations) ||
      !sameLookup(commits, previousCommits) ||
      input.isStreaming !== previousIsStreaming ||
      !sameLookup(pending, previousPending) ||
      !sameSet(sending, previousSending) ||
      previousHasDuplicateIds
    ) {
      return fullProjection();
    }

    const messages = input.messages;
    const oldLength = previousMessages.length;
    const newLength = messages.length;
    if (newLength < oldLength) return fullProjection();

    let firstDiff = 0;
    while (firstDiff < oldLength && messages[firstDiff] === previousMessages[firstDiff]) {
      firstDiff++;
    }

    if (firstDiff === oldLength && newLength === oldLength) {
      return previousGroups.map(group => group.row);
    }

    if (firstDiff < oldLength) {
      for (let index = firstDiff; index < oldLength; index++) {
        if (messages[index]?.info.id !== previousMessages[index]?.info.id) {
          return fullProjection();
        }
      }
    }

    const addedIds: string[] = [];
    const addedIdSet = new Set<string>();
    for (let index = oldLength; index < newLength; index++) {
      const message = messages[index];
      if (!message) continue;
      const id = message.info.id;
      if (
        previousMessageIds.has(id) ||
        previousRows.has(id) ||
        previousUnresolvedParentIds.has(id) ||
        addedIdSet.has(id)
      ) {
        return fullProjection();
      }
      addedIds.push(id);
      addedIdSet.add(id);
    }

    let startGroupIndex: number;
    let startIndex: number;
    if (firstDiff < oldLength) {
      let low = 0;
      let high = previousGroups.length - 1;
      let groupIndex = 0;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const group = previousGroups[middle];
        if (!group) break;
        if (firstDiff < group.startIndex) {
          high = middle - 1;
        } else if (firstDiff >= group.endIndex) {
          low = middle + 1;
        } else {
          groupIndex = middle;
          break;
        }
      }
      const group = previousGroups[groupIndex];
      if (!group) return fullProjection();
      if (firstDiff === group.startIndex && groupIndex > 0) {
        startGroupIndex = groupIndex - 1;
        startIndex = previousGroups[startGroupIndex]?.startIndex ?? group.startIndex;
      } else {
        startGroupIndex = groupIndex;
        startIndex = group.startIndex;
      }
    } else if (oldLength === 0) {
      startGroupIndex = 0;
      startIndex = 0;
    } else {
      const lastGroup = previousGroups.at(-1);
      if (!lastGroup) return fullProjection();
      startGroupIndex = previousGroups.length - 1;
      startIndex = lastGroup.startIndex;
    }

    for (const id of addedIds) previousMessageIds.add(id);

    const canGroupTail = (previousMessage: StoredMessage, message: StoredMessage) =>
      groupingMode === 'consecutive-assistant'
        ? isAssistantMessage(previousMessage.info) &&
          isAssistantMessage(message.info) &&
          !previousMessage.parts.some(isCompactionPart) &&
          !message.parts.some(isCompactionPart)
        : canGroupConversationMessages(
            previousMessage,
            message,
            previousMessageIds,
            preparations,
            commits
          );
    const tailGroups: StoredMessage[][] = [];
    for (let index = startIndex; index < newLength; index++) {
      const message = messages[index];
      if (!message) continue;
      const previousGroup = tailGroups.at(-1);
      const previousMessage = previousGroup?.at(-1);
      if (previousGroup && previousMessage && canGroupTail(previousMessage, message)) {
        previousGroup.push(message);
      } else {
        tailGroups.push([message]);
      }
    }

    const previousTailIdentities: TranscriptGroupIdentity[] = previousGroups
      .slice(startGroupIndex)
      .map(group => ({ id: group.identityId, itemIds: group.itemIds }));
    const tailIdentities = reconcileGroupIdentities(
      tailGroups.map(sources => sources.map(source => source.info.id)),
      previousTailIdentities
    );

    const nextGroups = previousGroups.slice(0, startGroupIndex);
    const nextRows = new Map<string, CloudProjectedMessage>();
    for (const group of nextGroups) nextRows.set(group.identityId, group.row);
    const tailIds = new Set<string>();
    for (const [index, sources] of tailGroups.entries()) {
      const first = sources[0];
      if (!first) continue;
      const id = tailIdentities[index]?.id ?? first.info.id;
      if (nextRows.has(id) || tailIds.has(id)) {
        for (const addedId of addedIds) previousMessageIds.delete(addedId);
        return fullProjection();
      }
      tailIds.add(id);
    }
    const rows: CloudProjectedMessage[] = nextGroups.map(group => group.row);
    let messageIndex = startIndex;
    for (const [index, sources] of tailGroups.entries()) {
      const first = sources[0];
      const last = sources.at(-1);
      if (!first || !last) continue;
      const identity = tailIdentities[index];
      const id = identity?.id ?? first.info.id;
      const row = projectGroup(sources, id, previousRows.get(id));
      rows.push(row);
      nextRows.set(id, row);
      nextGroups.push({
        sources,
        itemIds: identity?.itemIds ?? sources.map(source => source.info.id),
        identityId: id,
        row,
        startIndex: messageIndex,
        endIndex: messageIndex + sources.length,
      });
      messageIndex += sources.length;
    }

    for (let index = firstDiff; index < oldLength; index++) {
      const oldMessage = previousMessages[index];
      const newMessage = messages[index];
      if (!oldMessage || !newMessage || oldMessage === newMessage) continue;
      adjustUnresolvedParent(
        previousUnresolvedParentIds,
        unresolvedParentId(oldMessage.info, previousMessageIds),
        -1
      );
      adjustUnresolvedParent(
        previousUnresolvedParentIds,
        unresolvedParentId(newMessage.info, previousMessageIds),
        1
      );
    }
    for (let index = oldLength; index < newLength; index++) {
      const message = messages[index];
      if (!message) continue;
      adjustUnresolvedParent(
        previousUnresolvedParentIds,
        unresolvedParentId(message.info, previousMessageIds),
        1
      );
    }

    for (let index = firstDiff; index < oldLength; index++) {
      const message = messages[index];
      if (message) previousMessages[index] = message;
    }
    for (let index = oldLength; index < newLength; index++) {
      const message = messages[index];
      if (message) previousMessages.push(message);
    }

    previousGroups = nextGroups;
    previousRows = nextRows;
    previousPreparations = preparations;
    previousCommits = commits;
    previousPending = pending;
    previousSending = sending;
    return rows;
  };
}
