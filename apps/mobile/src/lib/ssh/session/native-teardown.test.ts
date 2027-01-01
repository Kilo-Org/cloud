import { describe, expect, it, vi } from 'vitest';

import { type SessionInfo } from '../../../../modules/kilo-ssh/src';
import {
  disconnectNativeSessions,
  drainInFlightConnects,
  trackInFlightConnect,
} from './native-teardown';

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

describe('disconnectNativeSessions concurrency and failure handling', () => {
  it('starts independent sessions in the same layer before releasing either', async () => {
    const sessions = [session('target-a'), session('target-b')];
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const registry = new Map(sessions.map(entry => [entry.sessionId, entry]));
    const ssh = {
      closeShell: () => undefined,
      closeSftp: () => Promise.resolve(),
      stopForwardById: () => Promise.resolve(),
      listForwards: () => Promise.resolve([]),
      disconnect: (sessionId: string) => {
        started.push(sessionId);
        const gate = deferred();
        releases.set(sessionId, gate.resolve);
        registry.delete(sessionId);
        return gate.promise;
      },
      listSessions: () => Promise.resolve([...registry.values()]),
    } as unknown as Parameters<typeof disconnectNativeSessions>[2];

    const teardown = disconnectNativeSessions(sessions, [], ssh);
    await flushMicrotasks();

    expect([...started].sort()).toEqual(['target-a', 'target-b']);
    for (const release of releases.values()) {
      release();
    }
    await expect(teardown).resolves.toBe(true);
  });

  it('starts a shared jump hop only after all of its dependents settle', async () => {
    const sessions = [session('target-a', 'hop'), session('target-b', 'hop'), session('hop')];
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const registry = new Map(sessions.map(entry => [entry.sessionId, entry]));
    const ssh = {
      closeShell: () => undefined,
      closeSftp: () => Promise.resolve(),
      stopForwardById: () => Promise.resolve(),
      listForwards: () => Promise.resolve([]),
      disconnect: (sessionId: string) => {
        started.push(sessionId);
        const gate = deferred();
        releases.set(sessionId, gate.resolve);
        registry.delete(sessionId);
        return gate.promise;
      },
      listSessions: () => Promise.resolve([...registry.values()]),
    } as unknown as Parameters<typeof disconnectNativeSessions>[2];

    const teardown = disconnectNativeSessions(sessions, [], ssh);
    await flushMicrotasks();

    expect([...started].sort()).toEqual(['target-a', 'target-b']);
    releases.get('target-a')?.();
    await flushMicrotasks();
    expect(started).not.toContain('hop');
    releases.get('target-b')?.();
    await flushMicrotasks();
    expect(started).toContain('hop');
    releases.get('hop')?.();
    await expect(teardown).resolves.toBe(true);
  });

  it('attempts each unique session once across duplicates, self-references, missing parents, and cycles', async () => {
    const sessions = [
      session('dup'),
      session('dup'),
      session('self', 'self'),
      session('orphan', 'missing'),
      session('a', 'b'),
      session('b', 'a'),
    ];
    const { ssh, order, registry } = fakeSsh();
    for (const entry of sessions) {
      registry.set(entry.sessionId, entry);
    }

    const result = await disconnectNativeSessions(sessions, [], ssh);

    expect(result).toBe(true);
    expect(order).toHaveLength(5);
    expect([...order].sort()).toEqual(['a', 'b', 'dup', 'orphan', 'self']);
  });

  it('continues after synchronous throws and rejections and fails verification', async () => {
    const sessions = [session('target-a', 'hop'), session('target-b', 'hop'), session('hop')];
    const calls: string[] = [];
    const ssh = {
      closeShell: () => undefined,
      closeSftp: () => Promise.resolve(),
      stopForwardById: () => Promise.resolve(),
      listForwards: () => Promise.resolve([]),
      disconnect: (sessionId: string) => {
        calls.push(sessionId);
        if (sessionId === 'target-a') {
          throw new Error('synchronous disconnect failure');
        }
        if (sessionId === 'target-b') {
          return Promise.reject(new Error('asynchronous disconnect failure'));
        }
        return Promise.resolve();
      },
      listSessions: () => Promise.resolve(sessions),
    } as unknown as Parameters<typeof disconnectNativeSessions>[2];

    const result = await disconnectNativeSessions(sessions, [], ssh);

    expect(result).toBe(false);
    expect([...calls].sort()).toEqual(['hop', 'target-a', 'target-b']);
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

function deferred() {
  let resolveDeferred: () => void = () => undefined;
  let rejectDeferred: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolveDeferred = resolve;
    rejectDeferred = reject;
  });
  return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

async function flushMicrotasks(turns = 5): Promise<void> {
  if (turns <= 0) {
    return;
  }
  await Promise.resolve();
  await flushMicrotasks(turns - 1);
}

describe('drainInFlightConnects', () => {
  it('resolves immediately without scheduling timers when no connects are in flight', async () => {
    vi.useFakeTimers();
    try {
      await expect(drainInFlightConnects()).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a stalled connect pending before the default deadline and resolves false at 2000ms', async () => {
    vi.useFakeTimers();
    const stalled = deferred();
    try {
      void trackInFlightConnect(stalled.promise);
      let settled = false;
      const drain = (async () => {
        const result = await drainInFlightConnects();
        settled = true;
        return result;
      })();

      await vi.advanceTimersByTimeAsync(1999);
      expect(settled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(drain).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.resolve();
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('enforces an explicit custom timeout boundary and leaves no timers behind', async () => {
    vi.useFakeTimers();
    const stalled = deferred();
    try {
      void trackInFlightConnect(stalled.promise);
      let settled = false;
      const drain = (async () => {
        const result = await drainInFlightConnects(50);
        settled = true;
        return result;
      })();

      await vi.advanceTimersByTimeAsync(49);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(drain).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.resolve();
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('resolves true promptly and clears the timer when a connect resolves before the deadline', async () => {
    vi.useFakeTimers();
    const connect = deferred();
    try {
      void trackInFlightConnect(connect.promise);
      const drain = drainInFlightConnects();

      connect.resolve();
      await expect(drain).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      connect.resolve();
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('resolves true promptly and clears the timer when a connect rejects before the deadline', async () => {
    vi.useFakeTimers();
    const connect = deferred();
    try {
      void trackInFlightConnect(connect.promise);
      const drain = drainInFlightConnects();

      connect.reject(new Error('connect failed'));
      await expect(drain).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      connect.resolve();
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('shares the original deadline across chained rounds and clears the prior round timer', async () => {
    vi.useFakeTimers();
    const first = deferred();
    const second = deferred();
    try {
      void trackInFlightConnect(first.promise);
      let settled = false;
      const drain = (async () => {
        const result = await drainInFlightConnects();
        settled = true;
        return result;
      })();
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1200);
      void trackInFlightConnect(second.promise);
      first.resolve();
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(799);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(settled).toBe(true);
      await expect(drain).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      first.resolve();
      second.resolve();
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });

  it('resolves false without scheduling a timer when timeoutMs is zero or negative', async () => {
    vi.useFakeTimers();
    const stalled = deferred();
    try {
      void trackInFlightConnect(stalled.promise);

      await expect(drainInFlightConnects(0)).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      await expect(drainInFlightConnects(-10)).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.resolve();
      await flushMicrotasks();
      vi.useRealTimers();
    }
  });
});
