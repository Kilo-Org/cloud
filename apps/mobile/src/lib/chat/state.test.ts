import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  change,
  forgetState,
  moveState,
  notifyChatsChanged,
  notifyChatSummaryChanged,
  snapshotOf,
  watch,
  watchChats,
  watchChatSummary,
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

  it('notifies only the summary watcher of the chat that changed', async () => {
    const changed = vi.fn<() => void>();
    const unrelated = vi.fn<() => void>();
    cleanups.push(watchChatSummary(trackSession('summary-changed'), changed));
    cleanups.push(watchChatSummary(trackSession('summary-unrelated'), unrelated));

    change('summary-changed', { status: 'working' });
    await tick();

    expect(changed).toHaveBeenCalledTimes(1);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('does not reread a summary for streamed deltas or unrelated state changes', async () => {
    const watcher = vi.fn<() => void>();
    const sessionId = trackSession('summary-deltas');
    cleanups.push(watchChatSummary(sessionId, watcher));

    change(sessionId, { status: 'idle' });
    change(sessionId, { status: 'working' });
    await tick();
    watcher.mockClear();

    change(sessionId, { asked: 'a question' });
    change(sessionId, { model: 'kilo/other' });
    await tick();
    expect(watcher).not.toHaveBeenCalled();

    change(sessionId, { status: 'idle' });
    await tick();
    expect(watcher).toHaveBeenCalledTimes(1);
    watcher.mockClear();

    change(sessionId, { status: 'working' });
    change(sessionId, { status: 'working' });
    await tick();
    expect(watcher).toHaveBeenCalledTimes(1);
  });

  it('follows a chat across chained moves and coalesces its summary notifications', async () => {
    const watcher = vi.fn<() => void>();
    const from = trackSession('summary-move-from');
    const middle = trackSession('summary-move-middle');
    const to = trackSession('summary-move-to');
    cleanups.push(watchChatSummary(from, watcher));

    moveState(from, middle);
    moveState(middle, to);
    notifyChatSummaryChanged(to);

    expect(watcher).not.toHaveBeenCalled();
    await tick();
    expect(watcher).toHaveBeenCalledTimes(1);
  });

  it('does not notify a summary watcher stopped before its pending flush', async () => {
    const watcher = vi.fn<() => void>();
    const sessionId = trackSession('summary-stopped');
    const stop = watchChatSummary(sessionId, watcher);

    notifyChatSummaryChanged(sessionId);
    stop();
    await tick();

    expect(watcher).not.toHaveBeenCalled();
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
