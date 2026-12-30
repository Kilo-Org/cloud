import {
  type NativePresenceConnection,
  type NativePresenceState,
  type NativeSessionSummary,
} from '@kilocode/cloud-agent-sdk';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type NativeInventory,
  type NativeRemoteClient,
  useNativeInventory,
} from './use-native-inventory';

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

type Page = Awaited<ReturnType<NativeRemoteClient['listSessions']>>;
type Instance = NativePresenceState['instances'][number];

const mounted: TestRenderer.ReactTestRenderer[] = [];

function instance(sessions: string[] = [], id = 'inst-1', online = true): Instance {
  return {
    instanceID: id,
    tenant: { type: 'organization', id: 'org-1' },
    online,
    advertisement: {
      name: id,
      projectName: 'project',
      kind: 'local',
      sessions,
    },
  };
}

function presence(
  instances: Instance[] = [],
  connection: NativePresenceState['connection'] = 'connected'
): NativePresenceState {
  return { connection, instances };
}

function summary(sessionID: string): NativeSessionSummary {
  return {
    sessionID,
    tenant: { type: 'organization', id: 'org-1' },
    createdAt: 1,
    live: true,
  };
}

function fixture(options: { immediateConnected?: boolean } = {}) {
  const listeners: ((state: NativePresenceState) => void)[] = [];
  const connection = {
    command: vi.fn<NativePresenceConnection['command']>(),
    close: vi.fn<() => void>(),
  };
  const listSessions = vi.fn<NativeRemoteClient['listSessions']>(() =>
    Promise.resolve({ items: [], cursor: null })
  );
  const connectPresence = vi.fn<NativeRemoteClient['connectPresence']>(listener => {
    listeners.push(listener);
    if (options.immediateConnected) {
      listener(presence());
    }
    return connection;
  });
  const connectSession = vi.fn<NativeRemoteClient['connectSession']>();
  const client: NativeRemoteClient = { listSessions, connectPresence, connectSession };
  return { client, listSessions, connection, listeners };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function settle(milliseconds = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
    await flushMicrotasks();
  });
}

async function mount(options: { immediateConnected?: boolean } = {}) {
  const fixtureState = fixture(options);
  const published: { current?: NativeInventory } = {};
  function Harness() {
    published.current = useNativeInventory(fixtureState.client);
    return null;
  }
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    holder.current = TestRenderer.create(createElement(Harness));
    await flushMicrotasks();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Inventory did not mount');
  }
  const activeRenderer = renderer;
  mounted.push(activeRenderer);
  function unmount() {
    const index = mounted.indexOf(activeRenderer);
    if (index !== -1) {
      mounted.splice(index, 1);
    }
    act(() => {
      activeRenderer.unmount();
    });
  }
  function value() {
    if (!published.current) {
      throw new Error('Inventory hook did not render');
    }
    return published.current;
  }
  return { ...fixtureState, renderer: activeRenderer, unmount, value };
}

function publish(
  listener: ((state: NativePresenceState) => void) | undefined,
  state: NativePresenceState
) {
  if (!listener) {
    throw new Error('Presence did not connect');
  }
  act(() => {
    listener(state);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
  vi.useRealTimers();
});

describe('native inventory refresh coalescing', () => {
  it('keeps a single mount fetch when presence connects immediately', async () => {
    const { listSessions } = await mount({ immediateConnected: true });
    await settle(500);
    expect(listSessions).toHaveBeenCalledOnce();
  });

  it('issues no fetches for redundant connected publishes after the first refresh', async () => {
    const { listSessions, listeners } = await mount();
    await settle();
    expect(listSessions).toHaveBeenCalledOnce();

    publish(listeners[0], presence());
    publish(listeners[0], presence([instance(['s-1'])]));
    await settle(300);
    expect(listSessions).toHaveBeenCalledTimes(2);

    publish(listeners[0], presence([instance(['s-1'])]));
    publish(listeners[0], presence([instance(['s-1'])]));
    publish(listeners[0], presence([instance(['s-1'], 'inst-1', true)]));
    await settle(500);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('coalesces a burst of meaningful presence changes into one trailing fetch', async () => {
    const { listSessions, listeners } = await mount();
    await settle();

    publish(listeners[0], presence([instance([])]));
    publish(listeners[0], presence([instance(['s-1'])]));
    publish(listeners[0], presence([instance(['s-1', 's-2'])]));

    await settle(249);
    expect(listSessions).toHaveBeenCalledOnce();
    await settle(1);
    expect(listSessions).toHaveBeenCalledTimes(2);
    await settle(500);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight fetch between concurrent manual loads', async () => {
    const { listSessions, value } = await mount();
    await settle();
    const deferred = Promise.withResolvers<Page>();
    listSessions.mockClear();
    listSessions.mockReturnValueOnce(deferred.promise);

    let first: Promise<void> | undefined = undefined;
    let second: Promise<void> | undefined = undefined;
    act(() => {
      first = value().load();
      second = value().load();
    });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(value().loading).toBe(true);
    expect(first).toBe(second);

    deferred.resolve({ items: [summary('s-1')], cursor: 'c-1' });
    await act(async () => {
      await Promise.all([first, second]);
    });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(value().loading).toBe(false);
    expect(value().sessions.map(item => item.sessionID)).toEqual(['s-1']);
    expect(value().cursor).toBe('c-1');
  });

  it('chains a different-cursor load after the in-flight fetch without merging pages', async () => {
    const { listSessions, value } = await mount();
    await settle();
    const first = Promise.withResolvers<Page>();
    const second = Promise.withResolvers<Page>();
    listSessions.mockClear();
    listSessions.mockImplementation(cursor => (cursor === 'next' ? second.promise : first.promise));

    let initial: Promise<void> | undefined = undefined;
    let more: Promise<void> | undefined = undefined;
    act(() => {
      initial = value().load();
      more = value().load('next');
    });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(listSessions).toHaveBeenLastCalledWith(undefined, undefined);

    first.resolve({ items: [summary('s-1')], cursor: 'next' });
    await settle();
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenLastCalledWith('next', undefined);

    second.resolve({ items: [summary('s-2')], cursor: 'c-2' });
    await act(async () => {
      await Promise.all([initial, more]);
    });
    expect(value().sessions.map(item => item.sessionID)).toEqual(['s-1', 's-2']);
    expect(value().cursor).toBe('c-2');
  });

  it('queues at most one trailing refresh for changes arriving during a fetch', async () => {
    const { listSessions, listeners } = await mount();
    await settle();
    const pending: ReturnType<typeof Promise.withResolvers<Page>>[] = [];
    listSessions.mockClear();
    listSessions.mockImplementation(() => {
      const deferred = Promise.withResolvers<Page>();
      pending.push(deferred);
      return deferred.promise;
    });

    publish(listeners[0], presence([instance(['s-1'])]));
    await settle(250);
    expect(pending).toHaveLength(1);

    publish(listeners[0], presence([instance(['s-2'])]));
    publish(listeners[0], presence([instance(['s-3'])]));
    await settle(250);
    expect(pending).toHaveLength(1);

    pending[0]?.resolve({ items: [summary('s-1')], cursor: null });
    await settle();
    expect(pending).toHaveLength(2);

    pending[1]?.resolve({ items: [summary('s-3')], cursor: null });
    await settle();
    expect(pending).toHaveLength(2);
  });

  it('skips a presence refresh already covered by a load started after the change', async () => {
    const { listSessions, listeners, value } = await mount();
    await settle();
    const pending: ReturnType<typeof Promise.withResolvers<Page>>[] = [];
    listSessions.mockClear();
    listSessions.mockImplementation(() => {
      const deferred = Promise.withResolvers<Page>();
      pending.push(deferred);
      return deferred.promise;
    });

    publish(listeners[0], presence([instance(['s-1'])]));
    let refresh: Promise<void> | undefined = undefined;
    act(() => {
      refresh = value().load();
    });
    expect(pending).toHaveLength(1);

    await settle(300);
    expect(pending).toHaveLength(1);

    pending[0]?.resolve({ items: [summary('s-1')], cursor: null });
    await settle();
    await act(async () => {
      await refresh;
    });
    expect(pending).toHaveLength(1);
  });

  it('does not let a cursor pagination load suppress a pending presence refresh', async () => {
    const { listSessions, listeners, value } = await mount();
    await settle();
    listSessions.mockClear();
    listSessions.mockResolvedValueOnce({ items: [summary('s-1')], cursor: 'next' });
    await act(async () => {
      await value().load();
    });
    expect(value().cursor).toBe('next');

    const pending: ReturnType<typeof Promise.withResolvers<Page>>[] = [];
    listSessions.mockImplementation(() => {
      const deferred = Promise.withResolvers<Page>();
      pending.push(deferred);
      return deferred.promise;
    });

    publish(listeners[0], presence([instance(['s-1', 's-2'])]));
    let more: Promise<void> | undefined = undefined;
    act(() => {
      more = value().load('next');
    });
    expect(pending).toHaveLength(1);
    expect(listSessions).toHaveBeenLastCalledWith('next', undefined);

    pending[0]?.resolve({ items: [summary('s-2')], cursor: null });
    await act(async () => {
      await more;
    });

    await settle(250);
    expect(pending).toHaveLength(2);
    expect(listSessions).toHaveBeenLastCalledWith(undefined, undefined);

    pending[1]?.resolve({ items: [summary('s-1'), summary('s-2')], cursor: null });
    await settle();
    expect(value().sessions.map(item => item.sessionID)).toEqual(['s-1', 's-2']);
  });

  it('refreshes after a disconnect and reconnect even with the same instances', async () => {
    const { listSessions, listeners } = await mount();
    await settle();

    publish(listeners[0], presence([instance(['s-1'])]));
    await settle(250);
    expect(listSessions).toHaveBeenCalledTimes(2);

    publish(listeners[0], presence([], 'disconnected'));
    await settle(300);
    expect(listSessions).toHaveBeenCalledTimes(2);

    publish(listeners[0], presence([instance(['s-1'])]));
    await settle(250);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it('refreshes the first page after create when an earlier load is still in flight', async () => {
    const { listSessions, connection, value } = await mount();
    await settle();
    const pending: ReturnType<typeof Promise.withResolvers<Page>>[] = [];
    listSessions.mockClear();
    listSessions.mockImplementation(() => {
      const deferred = Promise.withResolvers<Page>();
      pending.push(deferred);
      return deferred.promise;
    });
    connection.command.mockResolvedValue({
      commandID: 'create-command',
      instanceID: 'inst-1',
      status: 'replied',
      body: { status: 'succeeded', result: { sessionID: 's-created' } },
    });

    let initial: Promise<void> | undefined = undefined;
    act(() => {
      initial = value().load();
    });
    expect(pending).toHaveLength(1);

    const created = await act(() => value().create(instance(), '/project'));
    expect(created?.sessionID).toBe('s-created');
    expect(pending).toHaveLength(1);

    pending[0]?.resolve({ items: [summary('s-1')], cursor: null });
    await settle();
    expect(pending).toHaveLength(2);

    pending[1]?.resolve({ items: [summary('s-1'), summary('s-created')], cursor: null });
    await settle();
    await act(async () => {
      await initial;
    });
    expect(value().sessions.map(item => item.sessionID)).toEqual(['s-1', 's-created']);
  });

  it('drops a queued cursor load superseded by a first-page refresh', async () => {
    const { listSessions, value } = await mount();
    await settle();
    const pending: ReturnType<typeof Promise.withResolvers<Page>>[] = [];
    listSessions.mockClear();
    listSessions.mockImplementation(() => {
      const deferred = Promise.withResolvers<Page>();
      pending.push(deferred);
      return deferred.promise;
    });

    let initial: Promise<void> | undefined = undefined;
    let stale: Promise<void> | undefined = undefined;
    act(() => {
      initial = value().load();
      stale = value().load('stale-cursor');
    });
    expect(pending).toHaveLength(1);
    expect(listSessions).toHaveBeenLastCalledWith(undefined, undefined);

    pending[0]?.resolve({ items: [summary('s-1')], cursor: 'fresh-cursor' });
    await settle();
    await act(async () => {
      await Promise.all([initial, stale]);
    });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(value().cursor).toBe('fresh-cursor');
    expect(value().sessions.map(item => item.sessionID)).toEqual(['s-1']);
  });

  it('updates presence immediately but cancels pending refreshes on unmount', async () => {
    const { listSessions, connection, listeners, unmount, value } = await mount();
    await settle();

    publish(listeners[0], presence([instance(['s-1'])]));
    expect(value().presence.instances.map(item => item.instanceID)).toEqual(['inst-1']);

    unmount();
    await settle(500);
    expect(listSessions).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it('surfaces a failure once for a shared in-flight refresh', async () => {
    const { listSessions, value } = await mount();
    await settle();
    const deferred = Promise.withResolvers<Page>();
    listSessions.mockClear();
    listSessions.mockReturnValueOnce(deferred.promise);

    let first: Promise<void> | undefined = undefined;
    let second: Promise<void> | undefined = undefined;
    act(() => {
      first = value().load();
      second = value().load();
    });
    expect(listSessions).toHaveBeenCalledOnce();

    deferred.reject(new Error('list failed'));
    await act(async () => {
      await Promise.all([first, second]);
    });
    expect(listSessions).toHaveBeenCalledOnce();
    expect(value().loading).toBe(false);
    expect(value().error).toBe('list failed');
  });
});
