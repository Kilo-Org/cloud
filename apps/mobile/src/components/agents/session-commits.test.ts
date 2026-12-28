import {
  type AssistantMessage,
  type SessionCommit,
  type SessionStatusIndicator,
  type StoredMessage,
  type UserMessage,
} from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import {
  commitsByMessageAnchor,
  isCommitSummaryRepresented,
  parseCommitMessage,
} from './session-commits';

function userMessage(id: string, sessionID = 'ses-1'): StoredMessage {
  const info: UserMessage = {
    id,
    sessionID,
    role: 'user',
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'kilo', modelID: 'model' },
  };
  return { info, parts: [] };
}

function assistantMessage(
  id: string,
  parentID: string,
  options: { sessionID?: string; completed?: boolean } = {}
): StoredMessage {
  const info: AssistantMessage = {
    id,
    sessionID: options.sessionID ?? 'ses-1',
    role: 'assistant',
    time: options.completed === false ? { created: 2 } : { created: 2, completed: 3 },
    parentID,
    modelID: 'model',
    providerID: 'kilo',
    mode: 'code',
    agent: 'build',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  };
  return { info, parts: [] };
}

function commit(overrides: Partial<SessionCommit> = {}): SessionCommit {
  return {
    commitHash: 'a'.repeat(40),
    commitMessage: 'Fix session commits',
    userMessageId: 'user-1',
    messageId: 'assistant-1',
    committedAt: '2026-09-01T10:00:00.000Z',
    pushStatus: 'pushed',
    ...overrides,
  };
}

describe('commitsByMessageAnchor', () => {
  it('anchors to the direct assistant message only when that message exists', () => {
    const user = userMessage('user-1');
    const assistant = assistantMessage('assistant-1', user.info.id);
    const item = commit();

    expect([...commitsByMessageAnchor([user], [item])]).toEqual([]);
    expect([...commitsByMessageAnchor([user, assistant], [item])]).toEqual([
      ['assistant-1', [item]],
    ]);
  });

  it('withholds commits whose assistant or user anchor is missing', () => {
    const user = userMessage('user-1');
    const orphan = commit({ messageId: 'missing-assistant', userMessageId: 'user-1' });
    const missingUser = commit({
      messageId: 'user-2',
      userMessageId: 'user-2',
    });

    expect([...commitsByMessageAnchor([user], [orphan, missingUser])]).toEqual([]);
  });

  it('waits for an incomplete assistant turn before using the user-turn fallback', () => {
    const user = userMessage('user-1');
    const running = assistantMessage('assistant-1', user.info.id, { completed: false });
    const item = commit({ messageId: user.info.id, userMessageId: user.info.id });

    // The turn is still streaming, so the commit must not anchor early.
    expect([...commitsByMessageAnchor([user, running], [item])]).toEqual([]);

    const completed = assistantMessage('assistant-1', user.info.id);
    expect([...commitsByMessageAnchor([user, completed], [item])]).toEqual([
      ['assistant-1', [item]],
    ]);
  });

  it('anchors the user-turn fallback to the last completed assistant message', () => {
    const user = userMessage('user-1');
    const first = assistantMessage('assistant-1', user.info.id);
    const last = assistantMessage('assistant-2', user.info.id);
    const item = commit({ messageId: user.info.id, userMessageId: user.info.id });

    expect([...commitsByMessageAnchor([user, first, last], [item])]).toEqual([
      ['assistant-2', [item]],
    ]);
  });

  it('falls back to the user message when its turn has no assistant reply', () => {
    const user = userMessage('user-1');
    const item = commit({ messageId: user.info.id, userMessageId: user.info.id });

    expect([...commitsByMessageAnchor([user], [item])]).toEqual([['user-1', [item]]]);
  });

  it('deduplicates by repository and hash while keeping same-hash commits in different repositories', () => {
    const assistant = assistantMessage('assistant-1', 'user-1');
    const first = commit({ repository: 'acme/one' });
    const duplicate = { ...first };
    const otherRepository = commit({ repository: 'acme/two' });

    const anchors = commitsByMessageAnchor([assistant], [first, duplicate, otherRepository]);
    expect(anchors.get('assistant-1')).toEqual([first, otherRepository]);
  });

  it('orders by committedAt, then timestamp, then commit hash', () => {
    const assistant = assistantMessage('assistant-1', 'user-1');
    const late = commit({
      commitHash: 'c'.repeat(40),
      committedAt: '2026-09-01T10:00:03.000Z',
    });
    const timestampFallback = commit({
      commitHash: 'd'.repeat(40),
      committedAt: '',
      timestamp: '2026-09-01T10:00:01.000Z',
    });
    const sameTimeB = commit({
      commitHash: 'b'.repeat(40),
      committedAt: '2026-09-01T10:00:02.000Z',
    });
    const sameTimeA = commit({
      commitHash: 'a'.repeat(40),
      committedAt: '2026-09-01T10:00:02.000Z',
    });

    expect(
      commitsByMessageAnchor([assistant], [late, timestampFallback, sameTimeB, sameTimeA]).get(
        'assistant-1'
      )
    ).toEqual([timestampFallback, sameTimeA, sameTimeB, late]);
  });

  it('returns a fresh empty map without reading messages when there are no commits', () => {
    const unreadable: StoredMessage = { info: userMessage('unreadable').info, parts: [] };
    Object.defineProperty(unreadable, 'info', {
      get() {
        throw new Error('messages should not be scanned for an empty commit list');
      },
    });

    const first = commitsByMessageAnchor([unreadable], []);
    const second = commitsByMessageAnchor([unreadable], []);
    expect(first).toEqual(new Map());
    expect(second).toEqual(new Map());
    expect(first).not.toBe(second);
  });
});

describe('isCommitSummaryRepresented', () => {
  const item = commit();

  it('reports an info indicator whose commit hash is anchored inline', () => {
    const indicator: SessionStatusIndicator = {
      type: 'info',
      message: 'Committed',
      timestamp: 1,
      commitHash: item.commitHash,
    };
    expect(isCommitSummaryRepresented(indicator, new Map([['assistant-1', [item]]]))).toBe(true);
  });

  it('ignores non-info indicators, other hashes, and absent hashes', () => {
    const anchors = new Map([['assistant-1', [item]]]);
    expect(
      isCommitSummaryRepresented(
        { type: 'progress', message: 'Committing', timestamp: 1, commitHash: item.commitHash },
        anchors
      )
    ).toBe(false);
    expect(
      isCommitSummaryRepresented(
        { type: 'info', message: 'Other', timestamp: 1, commitHash: 'f'.repeat(40) },
        anchors
      )
    ).toBe(false);
    expect(
      isCommitSummaryRepresented({ type: 'info', message: 'Other', timestamp: 1 }, anchors)
    ).toBe(false);
    expect(isCommitSummaryRepresented(null, anchors)).toBe(false);
  });
});

describe('parseCommitMessage', () => {
  it('keeps the subject and normalizes body paragraphs', () => {
    expect(
      parseCommitMessage(
        'Render session commits\r\n\r\nFirst line\r\nsecond line\r\n\r\nSecond paragraph'
      )
    ).toEqual({
      subject: 'Render session commits',
      body: 'First line second line\n\nSecond paragraph',
    });
  });

  it('returns an empty subject and body for an empty message', () => {
    expect(parseCommitMessage('')).toEqual({ subject: '', body: '' });
  });
});
