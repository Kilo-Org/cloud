import { type SessionCommit, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { commitsByMessageAnchor, isCommitNotPushed, parseCommitMessage } from './session-commits';

function userMessage(id: string): StoredMessage {
  return {
    info: {
      id,
      sessionID: 'ses-1',
      role: 'user',
      time: { created: 1 },
      agent: 'code',
      model: { providerID: 'test', modelID: 'test' },
    },
    parts: [],
  };
}

function assistantMessage(
  id: string,
  options: { parentID?: string; completed?: boolean } = {}
): StoredMessage {
  return {
    info: {
      id,
      sessionID: 'ses-1',
      role: 'assistant',
      time: options.completed === false ? { created: 1 } : { created: 1, completed: 2 },
      parentID: options.parentID ?? 'm0',
      modelID: 'test',
      providerID: 'test',
      mode: 'code',
      agent: 'code',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [],
  };
}

function commit(overrides: Partial<SessionCommit> = {}): SessionCommit {
  return {
    commitHash: 'a'.repeat(40),
    commitMessage: 'Actual commit',
    messageId: 'assistant-2',
    userMessageId: 'user-1',
    committedAt: '2026-09-01T10:00:00Z',
    pushStatus: 'unknown',
    ...overrides,
  };
}

describe('parseCommitMessage', () => {
  it('splits the subject from normalized body paragraphs', () => {
    expect(parseCommitMessage('Fix card\n\nFirst line\nsecond line\n\nSecond paragraph')).toEqual({
      subject: 'Fix card',
      body: 'First line second line\n\nSecond paragraph',
    });
  });

  it('normalizes CRLF and drops blank leading body lines', () => {
    expect(parseCommitMessage('Subject\r\n\r\n\r\nBody line\r\n')).toEqual({
      subject: 'Subject',
      body: 'Body line',
    });
  });

  it('returns an empty body when the message has no body', () => {
    expect(parseCommitMessage('Subject only')).toEqual({ subject: 'Subject only', body: '' });
  });
});

describe('isCommitNotPushed', () => {
  it('treats failed and not attempted pushes as not pushed', () => {
    expect(isCommitNotPushed({ pushStatus: 'failed' })).toBe(true);
    expect(isCommitNotPushed({ pushStatus: 'not_attempted' })).toBe(true);
    expect(isCommitNotPushed({ pushStatus: 'pushed' })).toBe(false);
    expect(isCommitNotPushed({ pushStatus: 'unknown' })).toBe(false);
  });
});

describe('commitsByMessageAnchor', () => {
  const user = userMessage('user-1');

  it('waits for a known assistant anchor instead of moving the commit to an older answer', () => {
    const first = assistantMessage('assistant-1');
    const record = commit();
    expect([...commitsByMessageAnchor([user, first], [record])]).toEqual([]);
    const anchor = assistantMessage(record.messageId);
    expect([...commitsByMessageAnchor([user, first, anchor], [record])]).toEqual([
      [anchor.info.id, [record]],
    ]);
  });

  it('places the commit only once across completed and dynamic transcript chunks', () => {
    const record = commit();
    const completed = [user, assistantMessage('assistant-1')];
    const dynamic = [assistantMessage(record.messageId)];
    expect([...commitsByMessageAnchor(completed, [record])]).toEqual([]);
    expect([...commitsByMessageAnchor(dynamic, [record])]).toEqual([[record.messageId, [record]]]);
    expect([...commitsByMessageAnchor([...completed, ...dynamic], [record])]).toEqual([
      [record.messageId, [record]],
    ]);
  });

  it('uses user-turn fallback only for an explicit user anchor after its turn completes', () => {
    const userAnchored = commit({ messageId: user.info.id });
    const first = assistantMessage('assistant-1', { parentID: user.info.id });
    const running = assistantMessage('assistant-2', { parentID: user.info.id, completed: false });
    expect([...commitsByMessageAnchor([user, first, running], [userAnchored])]).toEqual([]);
    expect([...commitsByMessageAnchor([user, first], [userAnchored])]).toEqual([
      [first.info.id, [userAnchored]],
    ]);
  });

  it('deduplicates commits by hash and orders them by committed time', () => {
    const later = commit({
      commitHash: 'b'.repeat(40),
      committedAt: '2026-09-02T10:00:00Z',
    });
    const earlier = commit({
      commitHash: 'a'.repeat(40),
      committedAt: '2026-09-01T10:00:00Z',
    });
    const anchors = commitsByMessageAnchor(
      [assistantMessage('assistant-2')],
      Object.freeze([later, earlier, { ...later }])
    );
    expect(anchors.get('assistant-2')).toEqual([earlier, later]);
  });

  it('omits commits whose anchor message is not loaded', () => {
    expect([...commitsByMessageAnchor([user], [commit({ messageId: 'missing' })])]).toEqual([]);
  });

  it('returns a fresh empty map without reading messages when there are no commits', () => {
    const unreadable: StoredMessage = { info: user.info, parts: [] };
    Object.defineProperty(unreadable, 'info', {
      get() {
        throw new Error('messages should not be scanned for an empty commit list');
      },
    });
    const messages = Object.freeze([unreadable]);
    const first = commitsByMessageAnchor(messages, []);
    const second = commitsByMessageAnchor(messages, []);
    expect(first).toEqual(new Map());
    expect(second).toEqual(new Map());
    expect(first).not.toBe(second);
  });
});
