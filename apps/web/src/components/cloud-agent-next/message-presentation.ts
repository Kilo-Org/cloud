import type {
  PreparationAttempt,
  SessionCommit,
  SessionStatusIndicator,
} from '@kilocode/cloud-agent-sdk';
import type { Part, StoredMessage, ToolPart } from './types';
import { isAssistantMessage, isCompactionPart, shouldRenderReasoningPart } from './types';

export function canGroupConversationMessages(
  previous: StoredMessage,
  message: StoredMessage,
  messageIds: ReadonlySet<string>,
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]> = new Map()
): boolean {
  return (
    isAssistantMessage(previous.info) &&
    isAssistantMessage(message.info) &&
    !previous.parts.some(isCompactionPart) &&
    !message.parts.some(isCompactionPart) &&
    previous.info.sessionID === message.info.sessionID &&
    // A native turn can answer a Kilo-written prompt that the live feed never shows.
    // Only a prompt present in the transcript starts a new turn.
    (previous.info.parentID === message.info.parentID || !messageIds.has(message.info.parentID)) &&
    previous.info.error == null &&
    message.info.error == null &&
    !commitsAfterMessage.has(previous.info.id) &&
    !preparationByMessageId.get(previous.info.id)?.length &&
    !preparationByMessageId.get(message.info.id)?.length
  );
}

export function groupConversationMessages(
  messages: StoredMessage[],
  preparationByMessageId: ReadonlyMap<string, readonly PreparationAttempt[]>,
  commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]> = new Map()
): StoredMessage[][] {
  const groups: StoredMessage[][] = [];
  const messageIds = new Set(messages.map(message => message.info.id));

  for (const message of messages) {
    const previousGroup = groups.at(-1);
    const previous = previousGroup?.at(-1);
    if (
      previousGroup &&
      previous &&
      canGroupConversationMessages(
        previous,
        message,
        messageIds,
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

function isNonAsciiWhitespaceCode(code: number): boolean {
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function hasNonWhitespace(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 32) continue;
    if (code > 32 && code < 0xa0) return true;
    if (code >= 0xa0) {
      if (!isNonAsciiWhitespaceCode(code)) return true;
      continue;
    }
    if (code < 9 || code > 13) return true;
  }
  return false;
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
        return hasNonWhitespace(part.text);
      case 'tool':
        return shouldRenderToolPart(part);
      default:
        return true;
    }
  });
}
