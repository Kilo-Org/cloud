import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  change,
  forgetState,
  moveState,
  notifyChatsChanged,
  snapshotOf,
  watch,
  watchChats,
} from './state';

const tick = () =>
  new Promise<void>(resolve => {
    queueMicrotask(() => {
      resolve();
    });
  });

const cleanups: (() => void)[] = [];
const sessionIds: string[] = [];

function trackSession(sessionId: string): string {
  sessionIds.push(sessionId);
  return sessionId;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const sessionId of sessionIds.splice(0)) {
    forgetState(sessionId);
  }
});

describe('chat list invalidations', () => {
  it('does not notify list watchers for non-status or opening-to-idle changes', async () => {
    const listWatcher = vi.fn<() => void>();
    cleanups.push(watchChats(listWatcher));
    const sessionId = trackSession('list-filter');

    change(sessionId, { status: 'opening' });
    change(sessionId, { status: 'idle' });
    change(sessionId, { status: 'idle' });
    change(sessionId, { model: 'kilo/other' });
    change(sessionId, { status: 'opening' });
    change(sessionId, { status: 'idle' });

    await tick();
    expect(listWatcher).not.toHaveBeenCalled();
  });

  it('notifies list watchers when a chat moves onto another session', async () => {
    const listWatcher = vi.fn<() => void>();
    cleanups.push(watchChats(listWatcher));
    const from = trackSession('list-move-from');
    const to = trackSession('list-move-to');

    change(from, { status: 'idle' });
    change(to, { status: 'idle', model: 'kilo/other' });
    await tick();
    expect(listWatcher).not.toHaveBeenCalled();

    moveState(from, to);
    expect(listWatcher).not.toHaveBeenCalled();

    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(1);
  });

  it('notifies list watchers when a chat starts and stops working', async () => {
    const listWatcher = vi.fn<() => void>();
    cleanups.push(watchChats(listWatcher));
    const sessionId = trackSession('list-working');

    change(sessionId, { status: 'idle' });
    await tick();
    expect(listWatcher).not.toHaveBeenCalled();

    change(sessionId, { status: 'working' });
    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(1);

    change(sessionId, { status: 'working' });
    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(1);

    change(sessionId, { status: 'idle' });
    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(2);
    expect(listWatcher).toHaveBeenLastCalledWith([sessionId]);
  });

  it('carries affected session identities through coalesced notifications', async () => {
    const listWatcher = vi.fn<(changed: readonly string[]) => void>();
    cleanups.push(watchChats(listWatcher));
    const first = trackSession('list-affected-first');
    const second = trackSession('list-affected-second');

    change(first, { status: 'working' });
    change(second, { status: 'working' });
    notifyChatsChanged([first, second]);
    await tick();

    expect(listWatcher).toHaveBeenCalledTimes(1);
    const changed = listWatcher.mock.calls[0]?.[0];
    expect(changed).toHaveLength(2);
    expect(changed).toEqual(expect.arrayContaining([first, second]));
  });

  it('carries both identities when a chat moves onto another session', async () => {
    const listWatcher = vi.fn<(changed: readonly string[]) => void>();
    cleanups.push(watchChats(listWatcher));
    const from = trackSession('list-affected-from');
    const to = trackSession('list-affected-to');

    moveState(from, to);
    await tick();

    expect(listWatcher).toHaveBeenCalledWith([from, to]);
  });

  it('coalesces list notifications in one synchronous turn into one microtask', async () => {
    const listWatcher = vi.fn<() => void>();
    cleanups.push(watchChats(listWatcher));
    const sessionId = trackSession('list-coalesce');

    change(sessionId, { status: 'idle' });
    await tick();
    listWatcher.mockClear();

    change(sessionId, { status: 'working' });
    change(sessionId, { status: 'idle' });
    change(sessionId, { status: 'working' });
    notifyChatsChanged();

    expect(listWatcher).not.toHaveBeenCalled();

    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(1);
  });

  it('notifies list watchers when a new chat is announced', async () => {
    const listWatcher = vi.fn<() => void>();
    cleanups.push(watchChats(listWatcher));

    notifyChatsChanged();
    expect(listWatcher).not.toHaveBeenCalled();

    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(1);
  });

  it('keeps a per-session watcher receiving updates across chained moves', () => {
    const watcher = vi.fn<() => void>();
    const from = trackSession('watch-move-from');
    const middle = trackSession('watch-move-middle');
    const to = trackSession('watch-move-to');
    cleanups.push(watch(from, watcher));

    change(from, { status: 'working' });
    expect(watcher).toHaveBeenCalledTimes(1);

    moveState(from, middle);
    moveState(middle, to);
    change(to, { status: 'idle' });

    expect(watcher).toHaveBeenCalledTimes(4);
    expect(snapshotOf(from).sessionId).toBe(to);
    expect(snapshotOf(from).status).toBe('idle');
  });

  it('only notifies the watchers that resolve to the changed chat', () => {
    const moved = vi.fn<() => void>();
    const unrelated = vi.fn<() => void>();
    const from = trackSession('index-move-from');
    const to = trackSession('index-move-to');
    const other = trackSession('index-unrelated');
    cleanups.push(watch(from, moved));
    cleanups.push(watch(other, unrelated));

    moveState(from, to);
    change(to, { status: 'working' });

    expect(moved).toHaveBeenCalledTimes(2);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('keeps per-session watchers synchronous for every change', async () => {
    const sessionWatcher = vi.fn<() => void>();
    const sessionId = trackSession('list-session');
    cleanups.push(watch(sessionId, sessionWatcher));

    change(sessionId, { model: 'kilo/other' });
    expect(sessionWatcher).toHaveBeenCalledTimes(1);

    change(sessionId, { status: 'idle' });
    expect(sessionWatcher).toHaveBeenCalledTimes(2);

    change(sessionId, { status: 'working' });
    expect(sessionWatcher).toHaveBeenCalledTimes(3);

    await tick();
    expect(sessionWatcher).toHaveBeenCalledTimes(3);
  });
});
