import { type SessionCommit, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { parseTimestamp } from '@kilocode/app-shared/utils';

type ParsedCommitMessage = {
  subject: string;
  body: string;
};

type AssistantTurn = {
  id: string;
  incomplete: boolean;
};

function resolveCommitAnchor(
  commit: SessionCommit,
  messagesById: ReadonlyMap<string, StoredMessage>,
  assistantTurns: ReadonlyMap<string, ReadonlyMap<string, readonly AssistantTurn[]>>
): string | undefined {
  const direct = messagesById.get(commit.messageId)?.info;
  if (direct?.role === 'assistant') {
    return direct.id;
  }
  if (commit.messageId !== commit.userMessageId) {
    return undefined;
  }
  const userInfo = messagesById.get(commit.userMessageId)?.info;
  if (userInfo?.role !== 'user') {
    return undefined;
  }
  const turn = assistantTurns.get(userInfo.sessionID)?.get(userInfo.id);
  if (turn?.some(message => message.incomplete)) {
    return undefined;
  }
  return turn?.at(-1)?.id ?? userInfo.id;
}

/**
 * Splits a commit message into its subject line and normalized body paragraphs,
 * matching the web commit card's presentation.
 */
export function parseCommitMessage(message: string): ParsedCommitMessage {
  const [subject = '', ...bodyLines] = message.replaceAll('\r\n', '\n').split('\n');
  const body = bodyLines
    .join('\n')
    .replace(/^\n+/, '')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.split('\n').filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n\n');
  return { subject, body };
}

export function isCommitNotPushed(commit: Pick<SessionCommit, 'pushStatus'>): boolean {
  return commit.pushStatus === 'failed' || commit.pushStatus === 'not_attempted';
}

/**
 * Anchors auto-commit records to transcript messages. A commit with a direct
 * assistant message anchor sits after that row; a user-anchored commit waits
 * for the whole turn to complete and lands after its last assistant reply.
 * Anchors that are not loaded, and turns still running, are omitted.
 */
export function commitsByMessageAnchor(
  messages: readonly StoredMessage[],
  commits: readonly SessionCommit[]
): ReadonlyMap<string, readonly SessionCommit[]> {
  const byAnchor = new Map<string, SessionCommit[]>();
  if (commits.length === 0) {
    return byAnchor;
  }

  const messagesById = new Map<string, StoredMessage>();
  const assistantTurns = new Map<string, Map<string, AssistantTurn[]>>();
  for (const message of messages) {
    const info = message.info;
    messagesById.set(info.id, message);
    if (info.role === 'assistant') {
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
  }

  const parsedTime = (commit: SessionCommit): number => {
    const value = parseTimestamp(commit.committedAt).getTime();
    return Number.isFinite(value) ? value : 0;
  };
  const ordered = commits
    .map(commit => ({ commit, time: parsedTime(commit) }))
    // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; this sorts a fresh array
    .sort((a, b) => a.time - b.time || a.commit.commitHash.localeCompare(b.commit.commitHash))
    .map(entry => entry.commit);

  const seen = new Set<string>();
  for (const commit of ordered) {
    if (!seen.has(commit.commitHash)) {
      seen.add(commit.commitHash);
      const anchor = resolveCommitAnchor(commit, messagesById, assistantTurns);
      if (anchor) {
        const anchored = byAnchor.get(anchor) ?? [];
        anchored.push(commit);
        byAnchor.set(anchor, anchored);
      }
    }
  }
  return byAnchor;
}
