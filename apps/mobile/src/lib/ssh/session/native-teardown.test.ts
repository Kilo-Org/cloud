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

function fakeSsh() {
  const order: string[] = [];
  const registry = new Map<string, SessionInfo>();
  return {
    order,
    registry,
    ssh: {
      closeShell: () => undefined,
      closeSftp: () => Promise.resolve(),
      stopForwardById: () => Promise.resolve(),
      listForwards: () => Promise.resolve([]),
      disconnect: (sessionId: string) => {
        order.push(sessionId);
        registry.delete(sessionId);
        return Promise.resolve();
      },
      listSessions: () => Promise.resolve([...registry.values()]),
    } as unknown as Parameters<typeof disconnectNativeSessions>[2],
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
      expect(order).toHaveLength(3);
      expect(new Set(order)).toEqual(new Set(['target-a', 'target-b', 'hop']));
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
    expect(order).toHaveLength(4);
    expect(new Set(order)).toEqual(new Set(['a', 'b', 'c', 'self']));
  });
});
