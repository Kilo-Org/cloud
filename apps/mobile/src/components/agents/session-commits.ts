import {
  type SessionCommit,
  type SessionStatusIndicator,
  type StoredMessage,
} from '@kilocode/cloud-agent-sdk';
import { parseTimestamp } from '@kilocode/app-shared/utils';

/**
 * The stable transcript key for one commit. Includes the repository when
 * present because the same commit hash can exist in two repositories.
 */
export function getSessionCommitItemKey(commit: SessionCommit): string {
  return commit.repository !== undefined && commit.repository.length > 0
    ? `commit:${commit.repository}:${commit.commitHash}`
    : `commit:${commit.commitHash}`;
}

/**
 * Splits a commit message into its subject line and normalized body
 * paragraphs. Paragraphs join wrapped lines with a space and keep blank-line
 * breaks between paragraphs, matching the web details view.
 */
export function parseCommitMessage(commitMessage: string) {
  const [subject = '', ...bodyLines] = commitMessage.replaceAll('\r\n', '\n').split('\n');
  const body = bodyLines
    .join('\n')
    .replace(/^\n+/, '')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.split('\n').filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n\n');
  return { subject, body };
}

/** Whether a commit's push outcome is a state the details sheet calls out. */
export function isCommitNotPushed(commit: SessionCommit): boolean {
  return commit.pushStatus === 'failed' || commit.pushStatus === 'not_attempted';
}

function commitIdentityKey(commit: SessionCommit): string {
  return commit.repository !== undefined && commit.repository.length > 0
    ? `${commit.repository}\u0000${commit.commitHash}`
    : commit.commitHash;
}

function parsedCommitTime(commit: SessionCommit): number {
  const committedAt = parseTimestamp(commit.committedAt).getTime();
  if (Number.isFinite(committedAt)) {
    return committedAt;
  }
  const timestamp = parseTimestamp(commit.timestamp).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function resolveCommitAnchor(
  commit: SessionCommit,
  messagesById: ReadonlyMap<string, StoredMessage>,
  assistantTurns: ReadonlyMap<string, Map<string, { id: string; incomplete: boolean }[]>>
): string | undefined {
  const direct = messagesById.get(commit.messageId);
  const directInfo = direct?.info;
  if (directInfo?.role === 'assistant') {
    return directInfo.id;
  }
  if (commit.messageId !== commit.userMessageId) {
    return undefined;
  }
  const user = messagesById.get(commit.userMessageId);
  const userInfo = user?.info;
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
 * Anchors commits to message rows the transcript already displays. A commit's
 * direct assistant message id wins; a commit explicitly anchored to its user
 * message falls back to the turn's last assistant message (or the user message
 * when the turn has no assistant reply) only after every assistant message in
 * that turn has completed. Orphaned commits and commits for still-streaming
 * turns are withheld so a commit cannot jump to an older row or appear before
 * its reply has finished.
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
  const assistantTurns = new Map<string, Map<string, { id: string; incomplete: boolean }[]>>();
  for (const message of messages) {
    const info = message.info;
    messagesById.set(info.id, message);
    if (info.role === 'assistant') {
      let byParent = assistantTurns.get(info.sessionID);
      if (byParent === undefined) {
        byParent = new Map();
        assistantTurns.set(info.sessionID, byParent);
      }
      let turn = byParent.get(info.parentID);
      if (turn === undefined) {
        turn = [];
        byParent.set(info.parentID, turn);
      }
      turn.push({ id: info.id, incomplete: info.time.completed === undefined });
    }
  }

  const ordered = commits
    .map(commit => ({ commit, time: parsedCommitTime(commit) }))
    .sort((a, b) => a.time - b.time || a.commit.commitHash.localeCompare(b.commit.commitHash))
    .map(entry => entry.commit);

  const seen = new Set<string>();
  for (const commit of ordered) {
    const identity = commitIdentityKey(commit);
    if (!seen.has(identity)) {
      seen.add(identity);
      const anchor = resolveCommitAnchor(commit, messagesById, assistantTurns);
      if (anchor !== undefined) {
        const anchored = byAnchor.get(anchor) ?? [];
        anchored.push(commit);
        byAnchor.set(anchor, anchored);
      }
    }
  }
  return byAnchor;
}

/**
 * Whether a footer status indicator only repeats a commit row already rendered
 * inline in the transcript.
 */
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
