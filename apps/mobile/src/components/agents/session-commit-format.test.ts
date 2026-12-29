import { describe, expect, it, vi } from 'vitest';

import { type SessionCommit, type StoredMessage } from '@kilocode/cloud-agent-sdk';

import {
  commitBody,
  commitItemKey,
  commitKey,
  commitPushHintKey,
  commitPushStatusKey,
  commitsByMessageAnchor,
  commitSubject,
  formatCommitTimestamp,
  isCommitSummaryRepresented,
  shortCommitHash,
} from './session-commit-format';

const dateTimeState = vi.hoisted(() => ({
  options: [] as Intl.DateTimeFormatOptions[],
  locales: [] as (string | undefined)[],
}));

vi.mock('@/lib/intl-cache', () => ({
  dateTimeFormat: (locale: string | undefined, options: Intl.DateTimeFormatOptions) => {
    dateTimeState.locales.push(locale);
    dateTimeState.options.push(options);
    return { format: (date: Date) => date.toISOString() };
  },
}));

function commit(overrides: Partial<SessionCommit> = {}): SessionCommit {
  return {
    repository: 'kilo/repo',
    commitHash: 'a'.repeat(40),
    commitMessage: 'Subject\n\nBody',
    userMessageId: 'user-1',
    messageId: 'assistant-1',
    committedAt: '2026-09-01T10:00:00.000Z',
    pushStatus: 'pushed',
    ...overrides,
  };
}

function message(id: string, role: 'user' | 'assistant', parentID = 'user-1'): StoredMessage {
  return {
    info: {
      id,
      sessionID: 'ses-1',
      role,
      time: { created: 1, ...(role === 'assistant' ? { completed: 2 } : {}) },
      ...(role === 'assistant'
        ? { parentID, modelID: 'model', providerID: 'provider' }
        : { agent: 'agent', model: { providerID: 'provider', modelID: 'model' } }),
    },
    parts: [],
  } as unknown as StoredMessage;
}

describe('session commit formatting', () => {
  it('builds stable commit identity keys and transcript item keys', () => {
    const first = commit();
    const duplicate = commit();
    const otherRepository = commit({ repository: 'other/repo' });
    const otherHash = commit({ commitHash: 'b'.repeat(40) });

    expect(commitKey(first)).toBe(JSON.stringify(['kilo/repo', 'a'.repeat(40)]));
    expect(commitKey(first)).toBe(commitKey(duplicate));
    expect(commitKey(first)).not.toBe(commitKey(otherRepository));
    expect(commitKey(first)).not.toBe(commitKey(otherHash));
    expect(commitItemKey(first)).toBe(`commit:${commitKey(first)}`);
    expect(shortCommitHash(first.commitHash)).toBe('aaaaaaa');
  });

  it('splits a CRLF subject and normalizes a multi-paragraph CRLF body', () => {
    const raw = 'Subject line\r\n\r\nFirst line\r\nsecond line\r\n\r\n\r\nThird paragraph';

    expect(commitSubject(raw)).toBe('Subject line');
    expect(commitSubject('')).toBe('');
    expect(commitBody(raw)).toBe('First line second line\n\nThird paragraph');
    expect(commitBody('Subject only')).toBe('');
  });

  it('maps every push status to copy and hints only failed or not attempted pushes', () => {
    expect(commitPushStatusKey('pushed')).toBe('agentChat.commit.remotePush.pushed');
    expect(commitPushStatusKey('failed')).toBe('agentChat.commit.remotePush.failed');
    expect(commitPushStatusKey('not_attempted')).toBe('agentChat.commit.remotePush.not_attempted');
    expect(commitPushStatusKey('unknown')).toBe('agentChat.commit.remotePush.unknown');

    expect(commitPushHintKey({ pushStatus: 'pushed' })).toBeUndefined();
    expect(commitPushHintKey({ pushStatus: 'unknown' })).toBeUndefined();
    expect(commitPushHintKey({ pushStatus: 'failed' })).toBe('agentChat.commit.remotePush.failed');
    expect(commitPushHintKey({ pushStatus: 'not_attempted' })).toBe(
      'agentChat.commit.remotePush.not_attempted'
    );
  });

  it('formats commit timestamps with the locale and cached date formatter', () => {
    dateTimeState.options.length = 0;
    dateTimeState.locales.length = 0;

    expect(formatCommitTimestamp(commit({ committedAt: '2026-09-01T10:00:00.000Z' }), 'en')).toBe(
      '2026-09-01T10:00:00.000Z'
    );
    expect(dateTimeState.locales).toEqual(['en']);
    expect(dateTimeState.options[0]).toEqual({
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });

    expect(
      formatCommitTimestamp(
        commit({
          committedAt: 'not-a-date',
          timestamp: '2026-09-02T11:30:00.000Z',
        }),
        'de'
      )
    ).toBe('2026-09-02T11:30:00.000Z');
    expect(formatCommitTimestamp(commit({ committedAt: 'bad', timestamp: 'bad' }), 'en')).toBe('');
  });
});

describe('commitsByMessageAnchor', () => {
  it('anchors directly to an assistant message and skips unloaded orphans', () => {
    const anchored = commit({ commitHash: 'a'.repeat(40), messageId: 'assistant-1' });
    const orphan = commit({ commitHash: 'b'.repeat(40), messageId: 'missing-assistant' });

    const result = commitsByMessageAnchor(
      [message('user-1', 'user'), message('assistant-1', 'assistant')],
      [anchored, orphan]
    );

    expect([...result]).toEqual([['assistant-1', [anchored]]]);
  });

  it('deduplicates repeated deliveries by repository and hash', () => {
    const first = commit();
    const duplicate = commit();
    const result = commitsByMessageAnchor(
      [message('assistant-1', 'assistant')],
      [first, duplicate]
    );

    expect(result.get('assistant-1')).toEqual([first]);
  });

  it('orders commits by timestamp then hash', () => {
    const late = commit({
      commitHash: 'b'.repeat(40),
      committedAt: '2026-09-02T10:00:00.000Z',
    });
    const earlyB = commit({
      commitHash: 'f'.repeat(40),
      committedAt: '2026-09-01T10:00:00.000Z',
    });
    const earlyA = commit({
      commitHash: '1'.repeat(40),
      committedAt: '2026-09-01T10:00:00.000Z',
    });

    const result = commitsByMessageAnchor(
      [message('assistant-1', 'assistant')],
      [late, earlyB, earlyA]
    );

    expect(result.get('assistant-1')).toEqual([earlyA, earlyB, late]);
  });

  it('waits for a user turn to complete, then anchors to its last assistant reply', () => {
    const userAnchored = commit({ messageId: 'user-1', userMessageId: 'user-1' });
    const running = message('assistant-running', 'assistant', 'user-1');
    (running.info as { time: { created: number; completed?: number } }).time = { created: 3 };

    expect([
      ...commitsByMessageAnchor([message('user-1', 'user'), running], [userAnchored]),
    ]).toEqual([]);

    const first = message('assistant-1', 'assistant', 'user-1');
    const last = message('assistant-2', 'assistant', 'user-1');
    expect([
      ...commitsByMessageAnchor([message('user-1', 'user'), first, last], [userAnchored]),
    ]).toEqual([['assistant-2', [userAnchored]]]);
  });

  it('anchors to the user message when the completed turn has no assistant reply', () => {
    const userAnchored = commit({ messageId: 'user-1', userMessageId: 'user-1' });
    const result = commitsByMessageAnchor([message('user-1', 'user')], [userAnchored]);

    expect([...result]).toEqual([['user-1', [userAnchored]]]);
  });

  it('does not anchor a non-assistant direct id unless it is also the user message id', () => {
    const wrong = commit({ messageId: 'user-1', userMessageId: 'user-2' });
    const result = commitsByMessageAnchor(
      [message('user-1', 'user'), message('user-2', 'user')],
      [wrong]
    );

    expect([...result]).toEqual([]);
  });
});

describe('isCommitSummaryRepresented', () => {
  const commitItem = { type: 'commit' as const, commit: commit() };
  const indicator = {
    type: 'info' as const,
    message: 'Committed',
    timestamp: 1,
    commitHash: commit().commitHash,
  };

  it('is true only for an info indicator whose hash is anchored in the transcript', () => {
    expect(isCommitSummaryRepresented(null, [commitItem])).toBe(false);
    expect(isCommitSummaryRepresented(indicator, [commitItem])).toBe(true);
    expect(isCommitSummaryRepresented({ ...indicator, type: 'error' }, [commitItem])).toBe(false);
    expect(isCommitSummaryRepresented({ ...indicator, commitHash: undefined }, [commitItem])).toBe(
      false
    );
    expect(
      isCommitSummaryRepresented({ ...indicator, commitHash: 'f'.repeat(40) }, [commitItem])
    ).toBe(false);
  });
});
