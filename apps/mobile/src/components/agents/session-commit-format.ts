import {
  type SessionCommit,
  type SessionStatusIndicator,
  type StoredMessage,
} from '@kilocode/cloud-agent-sdk';
import { parseTimestamp } from '@kilocode/app-shared/utils';

import { dateTimeFormat } from '@/lib/intl-cache';

import { type SessionTranscriptItem } from './session-transcript-types';

const PUSH_STATUS_KEYS = {
  pushed: 'agentChat.commit.remotePush.pushed',
  failed: 'agentChat.commit.remotePush.failed',
  not_attempted: 'agentChat.commit.remotePush.not_attempted',
  unknown: 'agentChat.commit.remotePush.unknown',
} as const satisfies Record<SessionCommit['pushStatus'], string>;

/** Stable identity for one delivered commit: repository plus full commit hash. */
export function commitKey(commit: SessionCommit): string {
  return JSON.stringify([commit.repository, commit.commitHash]);
}

export function commitItemKey(commit: SessionCommit): string {
  return `commit:${commitKey(commit)}`;
}

export function shortCommitHash(commitHash: string): string {
  return commitHash.slice(0, 7);
}

export function commitSubject(commitMessage: string): string {
  return commitMessage.replaceAll('\r\n', '\n').split('\n', 1)[0] ?? '';
}

export function commitBody(commitMessage: string): string {
  const [, ...bodyLines] = commitMessage.replaceAll('\r\n', '\n').split('\n');
  return bodyLines
    .join('\n')
    .replace(/^\n+/, '')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.split('\n').filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n\n');
}

export function commitPushStatusKey(status: SessionCommit['pushStatus']): string {
  return PUSH_STATUS_KEYS[status];
}

/** The subtle row hint appears only when the push did not succeed. */
export function commitPushHintKey(commit: Pick<SessionCommit, 'pushStatus'>): string | undefined {
  if (commit.pushStatus === 'failed' || commit.pushStatus === 'not_attempted') {
    return commitPushStatusKey(commit.pushStatus);
  }
  return undefined;
}

function parseCommitTimestamp(commit: SessionCommit): number {
  const candidates = [commit.committedAt, commit.timestamp].filter(
    (value): value is string => value !== undefined && value.length > 0
  );
  for (const value of candidates) {
    const parsed = parseTimestamp(value).getTime();
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

export function formatCommitTimestamp(commit: SessionCommit, locale: string): string {
  const epochMs = parseCommitTimestamp(commit);
  if (epochMs === 0) {
    return '';
  }
  return dateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(epochMs));
}

function anchorForCommit(
  commit: SessionCommit,
  messagesById: ReadonlyMap<string, StoredMessage>,
  assistantTurns: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly { id: string; incomplete: boolean }[]>
  >
): string | undefined {
  const directInfo = messagesById.get(commit.messageId)?.info;
  if (directInfo?.role === 'assistant') {
    return directInfo.id;
  }
  if (commit.messageId !== commit.userMessageId) {
    return undefined;
  }
  const userInfo = messagesById.get(commit.userMessageId)?.info;
  if (userInfo?.role !== 'user') {
    return undefined;
  }
  const turn = assistantTurns.get(userInfo.sessionID)?.get(userInfo.id);
  if (turn?.some(message => message.incomplete) === true) {
    return undefined;
  }
  return turn?.at(-1)?.id ?? userInfo.id;
}

/**
 * Anchors delivered commits to the transcript message that produced them.
 * Mirrors the web rules: assistant messages anchor directly; a commit whose
 * message and user message ids match waits for that user turn's assistant
 * replies to finish, then anchors to the turn's last assistant reply (or the
 * user message when the turn has none). Orphan commits are dropped.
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
    .map(commit => ({ commit, time: parseCommitTimestamp(commit) }))
    .sort((a, b) => a.time - b.time || a.commit.commitHash.localeCompare(b.commit.commitHash))
    .map(entry => entry.commit);

  const seen = new Set<string>();
  for (const commit of ordered) {
    const identity = commitKey(commit);
    if (!seen.has(identity)) {
      seen.add(identity);
      const anchor = anchorForCommit(commit, messagesById, assistantTurns);
      if (anchor !== undefined) {
        const anchored = byAnchor.get(anchor) ?? [];
        anchored.push(commit);
        byAnchor.set(anchor, anchored);
      }
    }
  }
  return byAnchor;
}

/** Whether a footer commit summary repeats a commit already rendered in the transcript. */
export function isCommitSummaryRepresented(
  indicator: SessionStatusIndicator | null,
  items: readonly SessionTranscriptItem[]
): boolean {
  if (indicator?.type !== 'info' || indicator.commitHash === undefined) {
    return false;
  }
  return items.some(
    item => item.type === 'commit' && item.commit.commitHash === indicator.commitHash
  );
}
