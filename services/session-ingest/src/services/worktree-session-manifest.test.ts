import { describe, expect, it } from 'vitest';
import {
  appendWorktreeSessionManifestEntry,
  readWorktreeSessionManifest,
  removeWorktreeSessionManifestSessions,
} from './worktree-session-manifest';

const first = {
  sessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const second = {
  sessionId: 'ses_22222222222222222222222222',
  cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222' as const,
  createdAt: '2026-01-02T00:00:00.000Z',
};

describe('worktree session manifest', () => {
  it('reads a stored manifest and reports an unreadable value as empty', () => {
    expect(readWorktreeSessionManifest([first, second])).toEqual({
      entries: [first, second],
      valid: true,
    });
    expect(readWorktreeSessionManifest(null)).toEqual({ entries: [], valid: false });
    expect(readWorktreeSessionManifest([{ sessionId: 1 }])).toEqual({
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
