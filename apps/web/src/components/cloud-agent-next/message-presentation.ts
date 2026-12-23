import type {
  PreparationAttempt,
  SessionCommit,
  SessionStatusIndicator,
} from '@kilocode/cloud-agent-sdk';
import type { Part, StoredMessage, ToolPart } from './types';
import { isAssistantMessage, isCompactionPart, shouldRenderReasoningPart } from './types';

type MessageGroupTraits = {
  id: string;
  assistant: boolean;
  sessionID: string;
  parentID: string;
  hasError: boolean;
  hasCompactionPart: boolean;
};

function readMessageGroupTraits(message: StoredMessage): MessageGroupTraits {
  const info = message.info;
  if (!isAssistantMessage(info)) {
    return {
      id: info.id,
      assistant: false,
      sessionID: info.sessionID,
      parentID: '',
      hasError: false,
      hasCompactionPart: false,
    };
  }
  return {
    id: info.id,
    assistant: true,
    sessionID: info.sessionID,
    parentID: info.parentID,
    hasError: info.error != null,
    hasCompactionPart: message.parts.some(isCompactionPart),
  };
}

function canGroupMessagePair(
  previous: MessageGroupTraits,
  current: MessageGroupTraits,
  hasMessageId: (id: string) => boolean,
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]>
): boolean {
  return (
    previous.assistant &&
    current.assistant &&
    !previous.hasCompactionPart &&
    !current.hasCompactionPart &&
    previous.sessionID === current.sessionID &&
    // A native turn can answer a Kilo-written prompt that the live feed never shows.
    // Only a prompt present in the transcript starts a new turn.
    (previous.parentID === current.parentID || !hasMessageId(current.parentID)) &&
    !previous.hasError &&
    !current.hasError &&
    !commitsAfterMessage.has(previous.id) &&
    !preparationByMessageId.get(previous.id)?.length &&
    !preparationByMessageId.get(current.id)?.length
  );
}

export function groupConversationMessages(
  messages: readonly StoredMessage[],
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]> = new Map()
): StoredMessage[][] {
  const groups: StoredMessage[][] = [];
  const messageIds = new Set(messages.map(message => message.info.id));
  const traits = messages.map(readMessageGroupTraits);
  const hasMessageId = (id: string) => messageIds.has(id);

  for (const [index, message] of messages.entries()) {
    const previousGroup = groups.at(-1);
    const previousTraits = traits[index - 1];
    const currentTraits = traits[index];
    if (
      previousGroup &&
      previousTraits &&
      currentTraits &&
      canGroupMessagePair(
        previousTraits,
        currentTraits,
        hasMessageId,
        preparationByMessageId,
        commitsAfterMessage
      )
    ) {
      previousGroup.push(message);
    } else {
      groups.push([message]);
    }
  }

  return groups;
}

type CrossParentEntry = { index: number; parentId: string };

export type ConversationMessageGrouper = ((
  messages: readonly StoredMessage[],
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
  commitsAfterMessage?: ReadonlyMap<string, readonly SessionCommit[]>
) => StoredMessage[][]) & { reset(): void };

export function createConversationMessageGrouper(): ConversationMessageGrouper {
  let traitsCache = new WeakMap<StoredMessage, MessageGroupTraits>();
  let previousMessages: readonly StoredMessage[] = [];
  let previousGroups: StoredMessage[][] = [];
  let previousGroupStarts: number[] = [];
  const previousMessageIdCounts = new Map<string, number>();
  let previousCommitKeys = new Set<string>();
  let previousPreparationKeys = new Set<string>();
  let crossParentEntries: CrossParentEntry[] = [];
  const crossParentEarliest = new Map<string, number>();

  const traitsFor = (message: StoredMessage): MessageGroupTraits => {
    const cached = traitsCache.get(message);
    if (cached) return cached;
    const traits = readMessageGroupTraits(message);
    traitsCache.set(message, traits);
    return traits;
  };

  const groupImpl = (
    messages: readonly StoredMessage[],
    preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
    commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]> = new Map()
  ): StoredMessage[][] => {
    const previous = previousMessages;
    const maxPrefix = Math.min(previous.length, messages.length);
    let prefixLen = 0;
    while (prefixLen < maxPrefix && previous[prefixLen] === messages[prefixLen]) prefixLen++;

    // Pairs at or after the changed tail derive from changed messages.
    while (crossParentEntries.length > 0) {
      const entry = crossParentEntries.at(-1);
      if (!entry || entry.index < prefixLen) break;
      crossParentEntries.pop();
      if (crossParentEarliest.get(entry.parentId) === entry.index) {
        crossParentEarliest.delete(entry.parentId);
      }
    }

    const countDelta = new Map<string, number>();
    for (let index = prefixLen; index < previous.length; index++) {
      const message = previous[index];
      if (!message) continue;
      const id = traitsFor(message).id;
      countDelta.set(id, (countDelta.get(id) ?? 0) - 1);
    }
    for (let index = prefixLen; index < messages.length; index++) {
      const message = messages[index];
      if (!message) continue;
      const id = traitsFor(message).id;
      countDelta.set(id, (countDelta.get(id) ?? 0) + 1);
    }

    const changedMessageIds = new Set<string>();
    for (const [id, delta] of countDelta) {
      if (delta === 0) continue;
      const oldCount = previousMessageIdCounts.get(id) ?? 0;
      const newCount = oldCount + delta;
      if (oldCount > 0 !== newCount > 0) changedMessageIds.add(id);
      if (newCount > 0) previousMessageIdCounts.set(id, newCount);
      else previousMessageIdCounts.delete(id);
    }

    for (let index = Math.max(prefixLen, 1); index < messages.length; index++) {
      const previousMessage = messages[index - 1];
      const currentMessage = messages[index];
      if (!previousMessage || !currentMessage) continue;
      const previousTraits = traitsFor(previousMessage);
      const currentTraits = traitsFor(currentMessage);
      if (
        previousTraits.assistant &&
        currentTraits.assistant &&
        previousTraits.parentID !== currentTraits.parentID
      ) {
        const parentId = currentTraits.parentID;
        crossParentEntries.push({ index, parentId });
        if (!crossParentEarliest.has(parentId)) crossParentEarliest.set(parentId, index);
      }
    }

    let invalidFrom = prefixLen;
    for (const id of changedMessageIds) {
      const earliest = crossParentEarliest.get(id);
      if (earliest !== undefined && earliest < invalidFrom) invalidFrom = earliest;
    }

    const commitKeys = new Set(commitsAfterMessage.keys());
    const preparationKeys = new Set<string>();
    for (const [id, attempts] of preparationByMessageId) {
      if (attempts.length > 0) preparationKeys.add(id);
    }

    const changedCommitKeys = new Set<string>();
    for (const id of commitKeys) {
      if (!previousCommitKeys.has(id)) changedCommitKeys.add(id);
    }
    for (const id of previousCommitKeys) {
      if (!commitKeys.has(id)) changedCommitKeys.add(id);
    }
    const changedPreparationKeys = new Set<string>();
    for (const id of preparationKeys) {
      if (!previousPreparationKeys.has(id)) changedPreparationKeys.add(id);
    }
    for (const id of previousPreparationKeys) {
      if (!preparationKeys.has(id)) changedPreparationKeys.add(id);
    }

    if ((changedCommitKeys.size > 0 || changedPreparationKeys.size > 0) && invalidFrom > 0) {
      for (let index = 0; index < prefixLen; index++) {
        const message = messages[index];
        if (!message) continue;
        const id = traitsFor(message).id;
        if (changedPreparationKeys.has(id)) {
          const affected = index === 0 ? 1 : index;
          if (affected < invalidFrom) invalidFrom = affected;
        }
        if (changedCommitKeys.has(id)) {
          const affected = index + 1;
          if (affected < invalidFrom) invalidFrom = affected;
        }
      }
    }

    const result: StoredMessage[][] = [];
    const resultStarts: number[] = [];
    let lastGroupOwned = true;

    let lo = 0;
    let hi = previousGroupStarts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const start = previousGroupStarts[mid];
      if (start !== undefined && start < invalidFrom) lo = mid + 1;
      else hi = mid;
    }
    const lastCandidate = lo - 1;
    const lastCandidateStart = previousGroupStarts[lastCandidate];
    const lastCandidateGroup = previousGroups[lastCandidate];
    if (lastCandidateStart !== undefined && lastCandidateGroup) {
      const start = lastCandidateStart;
      const candidate = lastCandidateGroup;
      const fits = start + candidate.length <= invalidFrom;
      const wholeGroups = fits ? lo : lastCandidate;
      for (let index = 0; index < wholeGroups; index++) {
        const group = previousGroups[index];
        const groupStart = previousGroupStarts[index];
        if (!group || groupStart === undefined) continue;
        result.push(group);
        resultStarts.push(groupStart);
      }
      if (fits) {
        lastGroupOwned = false;
      } else {
        const sliced = candidate.slice(0, invalidFrom - start);
        result.push(sliced);
        resultStarts.push(start);
        lastGroupOwned = true;
      }
    }

    const hasMessageId = (id: string) => (previousMessageIdCounts.get(id) ?? 0) > 0;
    for (let index = invalidFrom; index < messages.length; index++) {
      const message = messages[index];
      if (!message) continue;
      const currentTraits = traitsFor(message);
      const lastGroup = result.at(-1);
      const previousMessage = index > 0 ? messages[index - 1] : undefined;
      if (
        lastGroup &&
        previousMessage &&
        canGroupMessagePair(
          traitsFor(previousMessage),
          currentTraits,
          hasMessageId,
          preparationByMessageId,
          commitsAfterMessage
        )
      ) {
        if (lastGroupOwned) {
          lastGroup.push(message);
        } else {
          result[result.length - 1] = [...lastGroup, message];
          lastGroupOwned = true;
        }
      } else {
        result.push([message]);
        resultStarts.push(index);
        lastGroupOwned = true;
      }
    }

    previousMessages = messages.slice();
    previousGroups = result;
    previousGroupStarts = resultStarts;
    previousCommitKeys = commitKeys;
    previousPreparationKeys = preparationKeys;
    return result;
  };

  return Object.assign(groupImpl, {
    reset: () => {
      traitsCache = new WeakMap();
      previousMessages = [];
      previousGroups = [];
      previousGroupStarts = [];
      previousMessageIdCounts.clear();
      previousCommitKeys = new Set();
      previousPreparationKeys = new Set();
      crossParentEntries = [];
      crossParentEarliest.clear();
    },
  });
}

export function commitsByMessageAnchor(
  messages: readonly StoredMessage[],
  commits: readonly SessionCommit[]
): ReadonlyMap<string, readonly SessionCommit[]> {
  const byAnchor = new Map<string, SessionCommit[]>();
  if (commits.length === 0) return byAnchor;

  const messagesById = new Map<string, StoredMessage>();
  const assistantTurns = new Map<string, Map<string, { id: string; incomplete: boolean }[]>>();
  for (const message of messages) {
    const info = message.info;
    messagesById.set(info.id, message);
    if (info.role !== 'assistant') continue;
    let byParent = assistantTurns.get(info.sessionID);
    if (!byParent) {
      byParent = new Map();
      assistantTurns.set(info.sessionID, byParent);
    }
    let turn = byParent.get(info.parentID);
    if (!turn) {
      turn = [];
      byParent.set(info.parentID, turn);
    }
    turn.push({ id: info.id, incomplete: info.time.completed === undefined });
  }

  const parsedTime = (commit: SessionCommit) => {
    const value = Date.parse(commit.committedAt ?? commit.timestamp ?? '');
    return Number.isFinite(value) ? value : 0;
  };
  const ordered = commits
    .map(commit => ({ commit, time: parsedTime(commit) }))
    .sort((a, b) => a.time - b.time || a.commit.commitHash.localeCompare(b.commit.commitHash))
    .map(entry => entry.commit);

  const seen = new Set<string>();
  for (const commit of ordered) {
    if (seen.has(commit.commitHash)) continue;
    seen.add(commit.commitHash);
    const direct = messagesById.get(commit.messageId);
    const directInfo = direct?.info;
    let anchor = directInfo?.role === 'assistant' ? directInfo.id : undefined;
    if (!anchor && commit.messageId === commit.userMessageId) {
      const user = messagesById.get(commit.userMessageId);
      const userInfo = user?.info;
      if (userInfo?.role !== 'user') continue;
      const turn = assistantTurns.get(userInfo.sessionID)?.get(userInfo.id);
      if (turn?.some(message => message.incomplete)) continue;
      anchor = turn?.at(-1)?.id ?? userInfo.id;
    }
    if (!anchor) continue;
    const anchored = byAnchor.get(anchor) ?? [];
    anchored.push(commit);
    byAnchor.set(anchor, anchored);
  }
  return byAnchor;
}

export function isCommitSummaryRepresented(
  indicator: SessionStatusIndicator | null,
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]>
): boolean {
  return (
    indicator?.type === 'info' &&
    indicator.commitHash !== undefined &&
    [...commitsAfterMessage.values()].some(commits =>
      commits.some(commit => commit.commitHash === indicator.commitHash)
    )
  );
}

export function shouldRenderToolPart(part: ToolPart): boolean {
  if (part.tool === 'plan_enter' || part.tool === 'plan_exit' || part.tool === 'todoread') {
    return false;
  }
  return part.tool !== 'todowrite' || part.state.status === 'completed';
}

export function getVisibleAssistantParts(parts: Part[]): Part[] {
  return parts.filter(part => {
    switch (part.type) {
      case 'step-start':
      case 'step-finish':
      case 'patch':
        return false;
      case 'reasoning':
        return shouldRenderReasoningPart(part);
      case 'text':
        return part.text.trim() !== '';
      case 'tool':
        return shouldRenderToolPart(part);
      default:
        return true;
    }
  });
}
