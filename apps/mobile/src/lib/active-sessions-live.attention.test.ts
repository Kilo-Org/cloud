import { describe, expect, it } from 'vitest';

import {
  applySessionStatusUpdated,
  type CachedActiveSession,
  effectiveStatus,
  isAttentionStatus,
  mergeHeartbeatForActiveSessions,
  mergeSnapshotForActiveSessions,
} from '@/lib/active-sessions-live';

function makeCached(over: Partial<CachedActiveSession> = {}): CachedActiveSession {
  return {
    id: 'a1',
    status: 'running',
    title: 'test',
    connectionId: 'c1',
    ...over,
  };
}

describe('isAttentionStatus / effectiveStatus', () => {
  it('treats question and permission as attention', () => {
    expect(isAttentionStatus('question')).toBe(true);
    expect(isAttentionStatus('permission')).toBe(true);
    expect(isAttentionStatus('busy')).toBe(false);
    expect(isAttentionStatus('idle')).toBe(false);
    expect(isAttentionStatus(null)).toBe(false);
  });

  it('prefers stored attention over live idle/busy', () => {
    expect(effectiveStatus('busy', 'question')).toBe('question');
    expect(effectiveStatus('idle', 'permission')).toBe('permission');
  });

  it('yields to live when stored is not attention', () => {
    expect(effectiveStatus('busy', 'idle')).toBe('busy');
    expect(effectiveStatus('idle', null)).toBe('idle');
    expect(effectiveStatus('busy', undefined)).toBe('busy');
  });
});

describe('sticky attention on snapshot / heartbeat merge', () => {
  it('does not clear held attention when the snapshot reports busy', () => {
    const current = [makeCached({ id: 'a', status: 'question', connectionId: 'c1' })];
    const snapshot = [{ id: 'a', status: 'busy', title: 'A', connectionId: 'c1' }];
    expect(mergeSnapshotForActiveSessions(current, snapshot)[0]?.status).toBe('question');
  });

  it('does not clear held permission when the snapshot reports idle', () => {
    const current = [makeCached({ id: 'a', status: 'permission', connectionId: 'c1' })];
    const snapshot = [{ id: 'a', status: 'idle', title: 'A', connectionId: 'c1' }];
    expect(mergeSnapshotForActiveSessions(current, snapshot)[0]?.status).toBe('permission');
  });

  it('takes the snapshot status when the cache is not in attention', () => {
    const current = [makeCached({ id: 'a', status: 'idle', connectionId: 'c1' })];
    const snapshot = [{ id: 'a', status: 'busy', title: 'A', connectionId: 'c1' }];
    expect(mergeSnapshotForActiveSessions(current, snapshot)[0]?.status).toBe('busy');
  });

  it('keeps held attention across repeated non-attention heartbeats (no flicker)', () => {
    const current = [makeCached({ id: 'a', status: 'question', connectionId: 'c1', title: 'A' })];
    let next = current;
    for (const heartbeatStatus of ['busy', 'idle', 'busy'] as const) {
      next = mergeHeartbeatForActiveSessions(next, {
        connectionId: 'c1',
        sessions: [{ id: 'a', status: heartbeatStatus, title: 'A' }],
      });
      expect(next[0]?.status).toBe('question');
    }
  });

  it('does not overwrite non-attention rows with sticky logic', () => {
    const current = [makeCached({ id: 'a', status: 'idle', connectionId: 'c1' })];
    const result = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: 'busy', title: 'A' }],
    });
    expect(result[0]?.status).toBe('busy');
  });
});

describe('applySessionStatusUpdated', () => {
  it('applies a transition out of attention', () => {
    const current = [makeCached({ id: 'a', status: 'question' })];
    expect(applySessionStatusUpdated(current, { sessionId: 'a', status: 'idle' })[0]?.status).toBe(
      'idle'
    );
  });

  it('applies a transition into attention', () => {
    const current = [makeCached({ id: 'a', status: 'busy' })];
    expect(
      applySessionStatusUpdated(current, { sessionId: 'a', status: 'permission' })[0]?.status
    ).toBe('permission');
  });

  it('ignores a dated transition older than the cached row', () => {
    const current = [
      makeCached({
        id: 'a',
        status: 'running',
        statusUpdatedAt: '2026-12-03T20:55:30.000Z',
      }),
    ];

    const result = applySessionStatusUpdated(current, {
      sessionId: 'a',
      status: 'question',
      statusUpdatedAt: '2026-12-03T20:55:26.000Z',
    });

    expect(result).toEqual(current);
    expect(result[0]?.status).toBe('running');
  });

  it('applies a dated transition newer than the cached row', () => {
    const current = [
      makeCached({
        id: 'a',
        status: 'running',
        statusUpdatedAt: '2026-12-03T20:55:26.000Z',
      }),
    ];

    const result = applySessionStatusUpdated(current, {
      sessionId: 'a',
      status: 'question',
      statusUpdatedAt: '2026-12-03T20:55:30.000Z',
    });

    expect(result[0]?.status).toBe('question');
    expect(result[0]?.statusUpdatedAt).toBe('2026-12-03T20:55:30.000Z');
  });

  it('applies an undated transition over a dated row as before', () => {
    const current = [
      makeCached({
        id: 'a',
        status: 'running',
        statusUpdatedAt: '2026-12-03T20:55:30.000Z',
      }),
    ];

    expect(applySessionStatusUpdated(current, { sessionId: 'a', status: 'idle' })[0]?.status).toBe(
      'idle'
    );
  });

  it('ignores unknown session ids', () => {
    const current = [makeCached({ id: 'a', status: 'question' })];
    const result = applySessionStatusUpdated(current, { sessionId: 'other', status: 'idle' });
    expect(result).toEqual(current);
    expect(result[0]?.status).toBe('question');
  });

  it('accepts an empty status string to clear attention', () => {
    const current = [makeCached({ id: 'a', status: 'question' })];
    expect(applySessionStatusUpdated(current, { sessionId: 'a', status: '' })[0]?.status).toBe('');
  });

  it('sets a scheduled wake time and clears it when the session leaves scheduled', () => {
    const current = [makeCached({ id: 'a', status: 'idle' })];
    const scheduled = applySessionStatusUpdated(current, {
      sessionId: 'a',
      status: 'scheduled',
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });
    expect(scheduled[0]?.status).toBe('scheduled');
    expect(scheduled[0]?.scheduledAt).toBe('2026-09-24T09:00:00.000Z');

    const noTime = applySessionStatusUpdated(scheduled, { sessionId: 'a', status: 'scheduled' });
    expect(noTime[0]?.status).toBe('scheduled');
    expect(noTime[0]?.scheduledAt).toBeUndefined();

    const busy = applySessionStatusUpdated(scheduled, { sessionId: 'a', status: 'busy' });
    expect(busy[0]?.status).toBe('busy');
    expect(busy[0]?.scheduledAt).toBeUndefined();
  });

  it('takes the transition time so the newest session does not wait for a poll', () => {
    const current = [makeCached({ id: 'a', statusUpdatedAt: '2026-01-01T00:00:00.000Z' })];
    const result = applySessionStatusUpdated(current, {
      sessionId: 'a',
      status: 'question',
      statusUpdatedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(result[0]?.statusUpdatedAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it.each([
    ['idle', 'question'],
    ['busy', 'permission'],
    ['question', 'permission'],
    ['permission', 'idle'],
  ])('drops the previous status time on an undated %s to %s transition', (status, nextStatus) => {
    const current = [makeCached({ id: 'a', status, statusUpdatedAt: '2026-01-01T00:00:00.000Z' })];
    const result = applySessionStatusUpdated(current, { sessionId: 'a', status: nextStatus });
    expect(result[0]?.status).toBe(nextStatus);
    expect(result[0]).not.toHaveProperty('statusUpdatedAt');
  });

  it('keeps the cached time and row for an undated same-status update', () => {
    const current = [
      makeCached({ id: 'a', status: 'question', statusUpdatedAt: '2026-01-01T00:00:00.000Z' }),
    ];
    const result = applySessionStatusUpdated(current, { sessionId: 'a', status: 'question' });
    expect(result[0]).toBe(current[0]);
    expect(result[0]?.statusUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('keeps the same-status time when an undated update clears a scheduled wake time', () => {
    const current = [
      makeCached({
        id: 'a',
        status: 'scheduled',
        scheduledAt: '2026-01-02T00:00:00.000Z',
        statusUpdatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ];
    const result = applySessionStatusUpdated(current, { sessionId: 'a', status: 'scheduled' });
    expect(result[0]?.scheduledAt).toBeUndefined();
    expect(result[0]?.statusUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('statusUpdatedAt through socket merges', () => {
  it('keeps the status-change time through heartbeat and snapshot merges', () => {
    // Socket rows never carry it; an unchanged status retains its known time.
    const statusUpdatedAt = '2026-01-01T00:00:00.000Z';
    const current = [makeCached({ id: 'a', statusUpdatedAt })];
    const afterHeartbeat = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: 'running', title: 'A' }],
    });
    const afterSnapshot = mergeSnapshotForActiveSessions(current, [
      { id: 'a', status: 'running', title: 'A', connectionId: 'c1' },
    ]);
    expect(afterHeartbeat[0]?.statusUpdatedAt).toBe(statusUpdatedAt);
    expect(afterSnapshot[0]?.statusUpdatedAt).toBe(statusUpdatedAt);
  });

  it.each([
    ['idle', 'question'],
    ['busy', 'permission'],
    ['idle', 'busy'],
  ])('drops stale %s time when heartbeat and snapshot resolve to %s', (status, liveStatus) => {
    const current = [makeCached({ id: 'a', status, statusUpdatedAt: '2026-01-01T00:00:00.000Z' })];
    const afterHeartbeat = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: liveStatus, title: 'A' }],
    });
    const afterSnapshot = mergeSnapshotForActiveSessions(current, [
      { id: 'a', status: liveStatus, title: 'A', connectionId: 'c1' },
    ]);
    for (const result of [afterHeartbeat, afterSnapshot]) {
      expect(result[0]?.status).toBe(liveStatus);
      expect(result[0]?.statusUpdatedAt).toBeUndefined();
    }
  });

  it.each([
    ['question', 'busy'],
    ['permission', 'idle'],
  ])('keeps held %s time when heartbeat and snapshot report %s', (status, liveStatus) => {
    const statusUpdatedAt = '2026-01-01T00:00:00.000Z';
    const current = [makeCached({ id: 'a', status, statusUpdatedAt })];
    const afterHeartbeat = mergeHeartbeatForActiveSessions(current, {
      connectionId: 'c1',
      sessions: [{ id: 'a', status: liveStatus, title: 'A' }],
    });
    const afterSnapshot = mergeSnapshotForActiveSessions(current, [
      { id: 'a', status: liveStatus, title: 'A', connectionId: 'c1' },
    ]);
    for (const result of [afterHeartbeat, afterSnapshot]) {
      expect(result[0]?.status).toBe(status);
      expect(result[0]?.statusUpdatedAt).toBe(statusUpdatedAt);
    }
  });
});
