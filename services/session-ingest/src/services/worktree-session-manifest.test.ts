import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  appendWorktreeSessionManifestEntry,
  readWorktreeSessionManifest,
  removeWorktreeSessionManifestSessions,
  sessionManifestContainsSession,
} from './worktree-session-manifest';

const first = {
  sessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'agent_legacy_session',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const second = {
  sessionId: 'ses_22222222222222222222222222',
  cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222' as const,
  createdAt: '2026-01-02T00:00:00.000Z',
};

describe('worktree session manifest', () => {
  it('preserves legacy IDs and reports an unreadable manifest as empty', () => {
    expect(readWorktreeSessionManifest([first, second])).toEqual({
      entries: [first, second],
      valid: true,
    });
    expect(readWorktreeSessionManifest(null)).toEqual({ entries: [], valid: false });
    expect(readWorktreeSessionManifest([{ ...first, cloudAgentSessionId: '' }])).toEqual({
      entries: [],
      valid: false,
    });
  });

  it('appends in creation order and never rewrites an existing entry', () => {
    const one = appendWorktreeSessionManifestEntry([], first);
    const two = appendWorktreeSessionManifestEntry(one, second);
    const replay = appendWorktreeSessionManifestEntry(two, {
      ...first,
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    expect(two).toEqual([first, second]);
    expect(replay).toEqual([first, second]);
  });

  it('encodes arbitrary ids into a bound JSONB containment probe', () => {
    const dialect = new PgDialect();
    for (const field of ['sessionId', 'cloudAgentSessionId'] as const) {
      const value = `ses_${field}'"\\}]`;
      const query = dialect.sqlToQuery(sessionManifestContainsSession(field, value));
      expect(query.sql).toContain('@>');
      expect(query.sql).toContain('::jsonb');
      expect(query.sql).not.toContain('jsonb_array_elements');
      expect(query.sql).not.toContain(value);
      expect(query.params).toEqual([JSON.stringify([{ [field]: value }])]);
    }
  });

  it('treats lone surrogates and NUL as matches-nothing rather than a failing jsonb cast', () => {
    const dialect = new PgDialect();
    for (const value of ['ses_\ud800', 'ses_\udc00', 'ses_\0']) {
      const query = dialect.sqlToQuery(sessionManifestContainsSession('sessionId', value));
      expect(query.sql).not.toContain('::jsonb');
      expect(query.params).toEqual([]);
    }
  });

  it('removes only the named sessions and keeps the remaining order', () => {
    const third = {
      ...second,
      sessionId: 'ses_33333333333333333333333333',
      createdAt: '2026-01-03T00:00:00.000Z',
    };
    expect(
      removeWorktreeSessionManifestSessions([first, second, third], [second.sessionId])
    ).toEqual([first, third]);
    expect(
      removeWorktreeSessionManifestSessions([first], ['ses_99999999999999999999999999'])
    ).toEqual([first]);
  });
});
