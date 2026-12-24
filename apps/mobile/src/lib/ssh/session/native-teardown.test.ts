import { describe, expect, it } from 'vitest';

import { type SessionInfo } from '../../../../modules/kilo-ssh/src';
import { disconnectNativeSessions } from './native-teardown';

const HOST = 'bastion';

const session = (sessionId: string, viaSessionId: string | null = null): SessionInfo => ({
  sessionId,
  appSessionId: `app-${sessionId}`,
  viaSessionId,
  host: HOST,
  port: 22,
  username: 'user',
  shellIds: [],
  sftpIds: [],
  forwardIds: [],
});

function fakeSsh(options: { keepSessions?: boolean; failListSessions?: boolean } = {}) {
  const order: string[] = [];
  const registry = new Map<string, SessionInfo>();
  const ssh = {
    closeShell: () => undefined,
    closeSftp: () => Promise.resolve(),
    stopForwardById: () => Promise.resolve(),
    listForwards: () => Promise.resolve([]),
    disconnect: (sessionId: string) => {
      order.push(sessionId);
      if (!options.keepSessions) {
        registry.delete(sessionId);
      }
      return Promise.resolve();
    },
    listSessions: () =>
      options.failListSessions
        ? Promise.reject(new Error('listSessions failed'))
        : Promise.resolve([...registry.values()]),
  };
  return {
    order,
    registry,
    // SAFETY: the test double implements the methods disconnectNativeSessions calls.
    ssh: ssh as unknown as Parameters<typeof disconnectNativeSessions>[2],
  };
}

describe('disconnectNativeSessions ordering', () => {
  it('disconnects every dependent target before a shared jump hop in any input order', async () => {
    const results = await Promise.all(
      [
        [session('target-a', 'hop'), session('target-b', 'hop'), session('hop')],
        [session('hop'), session('target-b', 'hop'), session('target-a', 'hop')],
        [session('target-b', 'hop'), session('hop'), session('target-a', 'hop')],
      ].map(async sessions => {
        const { ssh, order, registry } = fakeSsh();
        for (const entry of sessions) {
          registry.set(entry.sessionId, entry);
        }

        const result = await disconnectNativeSessions(sessions, [], ssh);
        return { result, order };
      })
    );

    for (const { result, order } of results) {
      expect(result).toBe(true);
      expect([...order].sort()).toEqual(['hop', 'target-a', 'target-b']);
      expect(order.indexOf('target-a')).toBeLessThan(order.indexOf('hop'));
      expect(order.indexOf('target-b')).toBeLessThan(order.indexOf('hop'));
    }
  });

  it('disconnects leaves before intermediate hops and the root hop in a diamond', async () => {
    const sessions = [
      session('root'),
      session('left', 'root'),
      session('leaf-l1', 'left'),
      session('leaf-l2', 'left'),
      session('right', 'root'),
      session('leaf-r', 'right'),
    ];
    const { ssh, order, registry } = fakeSsh();
    for (const entry of sessions) {
      registry.set(entry.sessionId, entry);
    }

    const result = await disconnectNativeSessions(sessions, [], ssh);

    expect(result).toBe(true);
    expect(order).toHaveLength(6);
    expect(order.indexOf('leaf-l1')).toBeLessThan(order.indexOf('left'));
    expect(order.indexOf('leaf-l2')).toBeLessThan(order.indexOf('left'));
    expect(order.indexOf('leaf-r')).toBeLessThan(order.indexOf('right'));
    expect(order.indexOf('left')).toBeLessThan(order.indexOf('root'));
    expect(order.indexOf('right')).toBeLessThan(order.indexOf('root'));
    expect(order.at(-1)).toBe('root');
  });

  it('disconnects every unique session once for cyclic references', async () => {
    const sessions = [
      session('a', 'b'),
      session('b', 'c'),
      session('c', 'a'),
      session('self', 'self'),
    ];
    const { ssh, order, registry } = fakeSsh();
    for (const entry of sessions) {
      registry.set(entry.sessionId, entry);
    }

    const result = await disconnectNativeSessions(sessions, [], ssh);

    expect(result).toBe(true);
    expect([...order].sort()).toEqual(['a', 'b', 'c', 'self']);
  });
});

describe('disconnectNativeSessions post-disconnect verification', () => {
  it('fails closed when a targeted session remains listed after disconnect resolves', async () => {
    const target = session('target');
    const { ssh, registry } = fakeSsh({ keepSessions: true });
    registry.set('target', target);

    const result = await disconnectNativeSessions([target], [], ssh);

    expect(result).toBe(false);
  });

  it('fails closed when listing sessions rejects after disconnect resolves', async () => {
    const target = session('target');
    const { ssh, registry } = fakeSsh({ failListSessions: true });
    registry.set('target', target);

    const result = await disconnectNativeSessions([target], [], ssh);

    expect(result).toBe(false);
  });

  it('succeeds when only unrelated sessions remain listed after disconnect', async () => {
    const target = session('target');
    const unrelated = session('unrelated');
    const { ssh, registry } = fakeSsh();
    registry.set('target', target);
    registry.set('unrelated', unrelated);

    const result = await disconnectNativeSessions([target], [], ssh);

    expect(result).toBe(true);
    expect([...registry.keys()]).toEqual(['unrelated']);
  });
});
