import { describe, expect, it } from 'bun:test';
import type { WrapperKiloClient } from '../kilo-api.js';
import { readSessionSnapshot } from './session-snapshot.js';
import { kiloActivityReads } from './kilo-message-activity.js';
import type { ActivitySnapshotMessage } from './harness-activity.js';

type SnapshotClient = Parameters<typeof readSessionSnapshot>[0]['client'];

function fixture() {
  const readDirectories: string[] = [];
  const messageReads: string[] = [];
  const client = {
    listSessionMetadata: async () => [
      { id: 'root', directory: '/one' },
      { id: 'child', directory: '/two', parentID: 'root' },
    ],
    getSessionStatuses: async (directory: string) => {
      readDirectories.push(directory);
      return directory === '/two' ? { child: { type: 'busy' } } : {};
    },
    getQuestions: async () => [],
    getPermissions: async () => [],
    getSuggestions: async () => [],
    getRecentSessionMessages: async () => [
      {
        info: { id: 'msg', sessionID: 'child', role: 'assistant', time: { created: 1 } },
        parts: [],
      },
    ],
    getSessionMessage: async (_sessionId: string, _directory: string, messageId: string) => {
      messageReads.push(messageId);
      return {
        info: { id: messageId, sessionID: 'child', role: 'assistant', time: { created: 1 } },
        parts: [
          {
            id: 'tool',
            messageID: messageId,
            sessionID: 'child',
            type: 'tool',
            callID: 'call',
            tool: 'bash',
            state: { status: 'running' },
          },
        ],
      };
    },
  } as unknown as WrapperKiloClient;
  return {
    client: { ...client, ...kiloActivityReads(client) },
    readDirectories,
    messageReads,
  };
}

describe('session activity snapshots', () => {
  it('covers discovered directories, owned directories, observed execution directories and known old in-flight messages', async () => {
    const f = fixture();
    const snapshot = await readSessionSnapshot({
      client: f.client,
      directory: '/owned',
      observedDirectories: ['/feed-only'],
      knownSessions: [{ id: 'child', directory: '/two', messageIds: ['older'] }],
      signal: AbortSignal.timeout(1000),
    });
    expect(f.readDirectories.sort()).toEqual(['/feed-only', '/one', '/owned', '/two']);
    expect(f.messageReads.sort()).toEqual(['msg', 'older']);
    expect(snapshot.find(session => session.id === 'child')).toMatchObject({
      status: 'busy',
      parentID: 'root',
      directory: '/two',
    });
    expect(snapshot.find(session => session.id === 'child')?.messages).toHaveLength(2);
    expect(snapshot.find(session => session.id === 'root')?.status).toBe('idle');
  });

  it('rejects the entire snapshot if one directory fails', async () => {
    const f = fixture();
    f.client.getQuestions = async directory => {
      if (directory === '/two') throw new Error('unavailable');
      return [];
    };
    const error = await readSessionSnapshot({
      client: f.client,
      directory: '/one',
      observedDirectories: [],
      knownSessions: [],
      signal: AbortSignal.timeout(1000),
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: 'unavailable' });
  });

  it('hydrates pending request tool identity even when an idle status hides ongoing work', async () => {
    const f = fixture();
    f.client.getSessionStatuses = async () => ({});
    f.client.getQuestions = async directory =>
      directory === '/two'
        ? [
            {
              id: 'q1',
              sessionID: 'child',
              questions: [],
              tool: { messageID: 'blocked', callID: 'call' },
            },
          ]
        : [];
    const snapshot = await readSessionSnapshot({
      client: f.client,
      directory: '/one',
      observedDirectories: [],
      knownSessions: [],
      signal: AbortSignal.timeout(1000),
    });
    expect(f.messageReads.sort()).toEqual(['blocked', 'msg']);
    expect(snapshot.find(session => session.id === 'child')?.interactions).toEqual([
      { id: 'q1', blocking: true, callID: 'call' },
    ]);
  });

  it('re-reads known in-flight and pending request messages already present in the recent list', async () => {
    const f = fixture();
    f.client.getSessionStatuses = async directory =>
      (directory === '/two' ? { child: { type: 'busy' } } : {}) as Awaited<
        ReturnType<WrapperKiloClient['getSessionStatuses']>
      >;
    // The recent-list projection lags the per-message read: both entries exist
    // but carry no live tool state.
    const recent: ActivitySnapshotMessage[] = [
      { sessionId: 'child', id: 'inflight', role: 'assistant', time: { created: 1 }, parts: [] },
      {
        sessionId: 'child',
        id: 'pending-tool',
        role: 'assistant',
        time: { created: 1 },
        parts: [],
      },
    ];
    f.client.getRecentActivity = async () => recent;
    f.client.getQuestions = async directory =>
      directory === '/two'
        ? [
            {
              id: 'q1',
              sessionID: 'child',
              questions: [],
              tool: { messageID: 'pending-tool', callID: 'call' },
            },
          ]
        : [];
    const snapshot = await readSessionSnapshot({
      client: f.client,
      directory: '/one',
      observedDirectories: [],
      knownSessions: [{ id: 'child', directory: '/two', messageIds: ['inflight'] }],
      signal: AbortSignal.timeout(1000),
    });
    expect(f.messageReads.sort()).toEqual(['inflight', 'pending-tool']);
    const messages = snapshot.find(session => session.id === 'child')?.messages ?? [];
    expect(messages.map(message => message.id).sort()).toEqual(['inflight', 'pending-tool']);
    for (const message of messages) {
      expect(message.parts).toContainEqual(
        expect.objectContaining({
          kind: 'tool',
          tool: expect.objectContaining({ status: 'running' }),
        })
      );
    }
  });

  it('carries the message of a retry status', async () => {
    const f = fixture();
    const retry = { type: 'retry', attempt: 3, message: 'Too Many Requests', next: 5_000 };
    f.client.getSessionStatuses = async (
      directory?: string
    ): Promise<Record<string, typeof retry>> => (directory === '/two' ? { child: retry } : {});
    const snapshot = await readSessionSnapshot({
      client: f.client,
      directory: '/one',
      observedDirectories: [],
      knownSessions: [],
      signal: AbortSignal.timeout(1000),
    });
    expect(snapshot.find(session => session.id === 'child')).toMatchObject({
      status: 'retry',
      retry: { message: 'Too Many Requests' },
    });
  });

  it('never merges contradictory execution directories for the same session', async () => {
    const f = fixture();
    f.client.getSessionStatuses = async () => ({ child: { type: 'busy' } });
    const error = await readSessionSnapshot({
      client: f.client,
      directory: '/one',
      observedDirectories: [],
      knownSessions: [],
      signal: AbortSignal.timeout(1000),
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: 'Activity snapshot received mismatched execution directory',
    });
  });

  it('reads missing session details and recent activity concurrently across sessions', async () => {
    const ids = ['s0', 's1', 's2', 's3', 's4', 's5'];
    let detailReadsActive = 0;
    let detailReadsMax = 0;
    let recentReadsActive = 0;
    let recentReadsMax = 0;
    const client = {
      listSessionMetadata: async () => [],
      getSessionStatuses: async () =>
        Object.fromEntries(ids.map(id => [id, { type: 'busy' as const }])),
      getQuestions: async () => [],
      getPermissions: async () => [],
      getSuggestions: async () => [],
      getSessionDetails: async (id: string, directory: string) => {
        detailReadsActive += 1;
        detailReadsMax = Math.max(detailReadsMax, detailReadsActive);
        await Promise.resolve();
        detailReadsActive -= 1;
        return { id, directory };
      },
      getRecentActivity: async () => {
        recentReadsActive += 1;
        recentReadsMax = Math.max(recentReadsMax, recentReadsActive);
        await Promise.resolve();
        recentReadsActive -= 1;
        return [];
      },
      getMessageActivity: async () => {
        throw new Error('unexpected message hydration');
      },
    } as unknown as SnapshotClient;
    const snapshot = await readSessionSnapshot({
      client,
      directory: '/work',
      observedDirectories: [],
      knownSessions: [],
      signal: AbortSignal.timeout(1000),
    });
    expect(snapshot.map(session => session.id).sort()).toEqual(ids);
    expect(detailReadsMax).toBe(ids.length);
    expect(recentReadsMax).toBe(ids.length);
  });

  it('hydrates all required messages concurrently while keeping message order deterministic', async () => {
    const knownMessageIds = ['k0', 'k1', 'k2', 'k3', 'k4'];
    let readsActive = 0;
    let readsMax = 0;
    const delays = new Map([
      ['k0', 3],
      ['k1', 2],
      ['k2', 1],
      ['k3', 1],
      ['k4', 1],
      ['recent-1', 1],
    ]);
    const client = {
      listSessionMetadata: async () => [{ id: 'child', directory: '/work' }],
      getSessionStatuses: async () => ({ child: { type: 'busy' as const } }),
      getQuestions: async () => [],
      getPermissions: async () => [],
      getSuggestions: async () => [],
      getSessionDetails: async (id: string, directory: string) => ({ id, directory }),
      getRecentActivity: async () => [
        {
          sessionId: 'child',
          id: 'recent-1',
          role: 'assistant' as const,
          time: { created: 1 },
          parts: [],
        },
        {
          sessionId: 'child',
          id: 'recent-2',
          role: 'assistant' as const,
          time: { created: 2, completed: 3 },
          parts: [],
        },
      ],
      getMessageActivity: async (_id: string, _directory: string, messageId: string) => {
        readsActive += 1;
        readsMax = Math.max(readsMax, readsActive);
        const ticks = delays.get(messageId) ?? 1;
        for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
        readsActive -= 1;
        return {
          sessionId: 'child',
          id: messageId,
          role: 'assistant' as const,
          time: { created: 1, completed: 2 },
          parts: [],
        };
      },
    } as unknown as SnapshotClient;
    const snapshot = await readSessionSnapshot({
      client,
      directory: '/work',
      observedDirectories: [],
      knownSessions: [{ id: 'child', directory: '/work', messageIds: knownMessageIds }],
      signal: AbortSignal.timeout(1000),
    });
    expect(readsMax).toBe(knownMessageIds.length + 1);
    expect(
      snapshot.find(session => session.id === 'child')?.messages.map(message => message.id)
    ).toEqual(['recent-1', 'recent-2', ...knownMessageIds]);
  });
});
