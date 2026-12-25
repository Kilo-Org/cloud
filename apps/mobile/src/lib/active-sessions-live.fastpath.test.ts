import { describe, expect, it } from 'vitest';

import {
  applyActiveSessionTitle,
  applySessionStatusUpdated,
  type CachedActiveSession,
  CLOUD_AGENT_CONNECTION_ID,
  mergeHeartbeatForActiveSessions,
  mergeSnapshotForActiveSessions,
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

  it('retains foreign connection rows when a payload id has conflicting cached rows', () => {
    const foreign = makeCached({ id: 'x', connectionId: 'c2', title: 'X' });
    const current = [
      makeCached({ id: 'a', connectionId: 'c2' }),
      foreign,
      makeCached({ id: 'a', connectionId: 'c1' }),
    ];
    const result = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: 'running', title: 'session' }],
    });
    expect(result).toHaveLength(2);
    expect(result[0]?.connectionId).toBe('c1');
    expect(result[1]).toBe(foreign);
  });

  it('reuses leading unchanged rows when a later payload row changes', () => {
    const a = makeCached({ id: 'a', connectionId: 'c1', title: 'A' });
    const b = makeCached({ id: 'b', connectionId: 'c1', title: 'B' });
    const current = [a, b];
    const result = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [
        { id: 'a', status: 'running', title: 'A' },
        { id: 'b', status: 'busy', title: 'B' },
      ],
    });
    expect(result).not.toBe(current);
    expect(result[0]).toBe(a);
    expect(result[1]).not.toBe(b);
    expect(result[1]?.status).toBe('busy');
  });

  it('reuses leading unchanged rows when a later payload row is new', () => {
    const a = makeCached({ id: 'a', connectionId: 'c1', title: 'A' });
    const result = mergeHeartbeatForActiveSessions([a], {
      connectionId: 'c1',
      sessions: [
        { id: 'a', status: 'running', title: 'A' },
        { id: 'new', status: 'running', title: 'New' },
      ],
    });
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(a);
    expect(result[1]).toMatchObject({ id: 'new', connectionId: 'c1' });
  });
});

describe('mergeSnapshotForActiveSessions fast path', () => {
  it('keeps cloud rows after snapshot rows while reusing unchanged rows', () => {
    const a = makeCached({ id: 'a', connectionId: 'c1', title: 'A' });
    const cloud = makeCached({
      id: 'cloud',
      connectionId: CLOUD_AGENT_CONNECTION_ID,
      title: 'Cloud',
    });
    const b = makeCached({ id: 'b', connectionId: 'c1', title: 'B' });
    const result = mergeSnapshotForActiveSessions(
      [a, cloud, b],
      [
        { id: 'a', status: 'running', title: 'A', connectionId: 'c1' },
        { id: 'b', status: 'running', title: 'B', connectionId: 'c1' },
      ]
    );
    expect(result).toEqual([a, b, cloud]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
    expect(result[2]).toBe(cloud);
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

  it('applySessionStatusUpdated returns current for a delayed event', () => {
    const current = [
      makeCached({
        id: 'a',
        status: 'running',
        statusUpdatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];

    const result = applySessionStatusUpdated(current, {
      sessionId: 'a',
      status: 'needs_input',
      statusUpdatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(result).toBe(current);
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
