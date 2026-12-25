import { describe, expect, it } from 'vitest';

import {
  applyActiveSessionTitle,
  applySessionStatusUpdated,
  type CachedActiveSession,
  mergeHeartbeatForActiveSessions,
  removeActiveSessionsForConnection,
} from '@/lib/active-sessions-live';

function makeCached(over: Partial<CachedActiveSession> = {}): CachedActiveSession {
  return {
    id: 'a',
    status: 'running',
    title: 'session',
    connectionId: 'c1',
    ...over,
  };
}

describe('mergeHeartbeatForActiveSessions fast path guards', () => {
  it('collapses duplicate cached rows for a payload id', () => {
    const current = [makeCached({ id: 'a' }), makeCached({ id: 'a' })];
    const result = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: 'running', title: 'session' }],
    });
    expect(result).not.toBe(current);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe('a');
  });

  it('drops cached rows for a payload id owned by another connection', () => {
    const current = [
      makeCached({ id: 'a', connectionId: 'c2' }),
      makeCached({ id: 'a', connectionId: 'c1' }),
    ];
    const result = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: 'running', title: 'session' }],
    });
    expect(result).not.toBe(current);
    expect(result).toHaveLength(1);
    expect(result[0]?.connectionId).toBe('c1');
  });
});

describe('no-op helpers preserve the cached array reference', () => {
  it('applySessionStatusUpdated returns current for unknown ids and unchanged status', () => {
    const current = [makeCached({ id: 'a', status: 'running' })];

    const unknown = applySessionStatusUpdated(current, { sessionId: 'other', status: 'idle' });
    const unchanged = applySessionStatusUpdated(current, { sessionId: 'a', status: 'running' });
    expect(unknown).toBe(current);
    expect(unchanged).toBe(current);
  });

  it('applyActiveSessionTitle returns current for unknown ids and unchanged titles', () => {
    const current = [makeCached({ id: 'a', title: 'session' })];

    expect(applyActiveSessionTitle(current, 'other', 'renamed')).toBe(current);
    expect(applyActiveSessionTitle(current, 'a', 'session')).toBe(current);
  });

  it('removeActiveSessionsForConnection returns current when no rows match', () => {
    const current = [makeCached({ id: 'a', connectionId: 'c1' })];
    expect(removeActiveSessionsForConnection(current, 'c2')).toBe(current);
  });
});
