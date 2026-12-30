import { type Part } from '@kilocode/cloud-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  change,
  changeAnswer,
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
  vi.unstubAllGlobals();
});

function installFrames() {
  let nextId = 1;
  const entries: {
    readonly callback: FrameRequestCallback;
    cancelled: boolean;
    ran: boolean;
  }[] = [];
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
    const id = nextId;
    nextId += 1;
    entries.push({ callback: frame, cancelled: false, ran: false });
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    const entry = entries[id - 1];
    if (entry !== undefined) {
      entry.cancelled = true;
    }
  });
  return {
    pending: () => entries.filter(entry => !entry.cancelled && !entry.ran).length,
    mark: () => entries.length - 1,
    flush: () => {
      const due = entries.filter(entry => !entry.cancelled && !entry.ran);
      for (const entry of due) {
        entry.ran = true;
      }
      for (const entry of due) {
        entry.callback(0);
      }
    },
    invoke: (index: number) => {
      entries[index]?.callback(0);
    },
  };
}

const answerParts = (sessionId: string, text: string): readonly Part[] => [
  {
    id: `${sessionId}:answering:0`,
    sessionID: sessionId,
    messageID: `${sessionId}:answering`,
    type: 'text',
    text,
  },
];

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

describe('streamed answer coalescing', () => {
  it('publishes the latest answer once per frame and keeps sessions independent', () => {
    const frames = installFrames();
    const first = trackSession('stream-first');
    const second = trackSession('stream-second');
    const firstWatcher = vi.fn<() => void>();
    const secondWatcher = vi.fn<() => void>();
    cleanups.push(watch(first, firstWatcher));
    cleanups.push(watch(second, secondWatcher));

    change(first, { status: 'working' });
    change(second, { status: 'working' });
    firstWatcher.mockClear();
    secondWatcher.mockClear();

    changeAnswer(first, answerParts(first, 'one'));
    changeAnswer(first, answerParts(first, 'one two'));
    changeAnswer(first, answerParts(first, 'one two three'));
    expect(firstWatcher).not.toHaveBeenCalled();
    expect(frames.pending()).toBe(1);

    changeAnswer(second, answerParts(second, 'other'));
    expect(frames.pending()).toBe(2);
    expect(secondWatcher).not.toHaveBeenCalled();

    frames.flush();
    expect(firstWatcher).toHaveBeenCalledTimes(1);
    expect(secondWatcher).toHaveBeenCalledTimes(1);
    expect(snapshotOf(first).answering[0]).toMatchObject({ type: 'text', text: 'one two three' });
    expect(snapshotOf(second).answering[0]).toMatchObject({ type: 'text', text: 'other' });
  });

  it('materializes a pending answer on read without suppressing the frame notification', () => {
    const frames = installFrames();
    const sessionId = trackSession('stream-read');
    const reader = vi.fn<() => void>();
    const otherWatcher = vi.fn<() => void>();
    cleanups.push(watch(sessionId, reader));
    cleanups.push(watch(sessionId, otherWatcher));
    change(sessionId, { status: 'working' });
    reader.mockClear();
    otherWatcher.mockClear();

    changeAnswer(sessionId, answerParts(sessionId, 'arrived'));
    const read = snapshotOf(sessionId);
    expect(read.answering[0]).toMatchObject({ type: 'text', text: 'arrived' });
    expect(snapshotOf(sessionId)).toBe(read);
    expect(frames.pending()).toBe(1);
    expect(otherWatcher).not.toHaveBeenCalled();

    frames.flush();
    expect(otherWatcher).toHaveBeenCalledTimes(1);
    expect(snapshotOf(sessionId)).toBe(read);
  });

  it('merges a pending answer into a synchronous transition and publishes once', () => {
    const frames = installFrames();
    const sessionId = trackSession('stream-transition');
    const watcher = vi.fn<() => void>();
    cleanups.push(watch(sessionId, watcher));
    change(sessionId, { status: 'working' });
    watcher.mockClear();

    changeAnswer(sessionId, answerParts(sessionId, 'partial'));
    const staleFrame = frames.mark();
    change(sessionId, { model: 'kilo/next' });
    expect(watcher).toHaveBeenCalledTimes(1);
    expect(snapshotOf(sessionId).answering[0]).toMatchObject({ type: 'text', text: 'partial' });
    expect(snapshotOf(sessionId).model).toBe('kilo/next');
    expect(frames.pending()).toBe(0);
    expect(snapshotOf(sessionId).status).toBe('working');

    frames.invoke(staleFrame);
    expect(watcher).toHaveBeenCalledTimes(1);

    changeAnswer(sessionId, answerParts(sessionId, 'unfinished'));
    change(sessionId, { status: 'idle', answering: [] });
    expect(watcher).toHaveBeenCalledTimes(2);
    expect(snapshotOf(sessionId)).toMatchObject({ status: 'idle', answering: [] });
  });

  it('retires a pending answer on move so its frame cannot publish to the moved chat', () => {
    const frames = installFrames();
    const from = trackSession('stream-move-from');
    const to = trackSession('stream-move-to');
    const fromWatcher = vi.fn<() => void>();
    const toWatcher = vi.fn<() => void>();
    cleanups.push(watch(from, fromWatcher));
    cleanups.push(watch(to, toWatcher));
    change(from, { status: 'working' });
    fromWatcher.mockClear();

    changeAnswer(from, answerParts(from, 'before move'));
    const staleFrame = frames.mark();
    moveState(from, to);
    fromWatcher.mockClear();
    toWatcher.mockClear();
    expect(frames.pending()).toBe(0);

    frames.invoke(staleFrame);
    expect(fromWatcher).not.toHaveBeenCalled();
    expect(toWatcher).not.toHaveBeenCalled();
    expect(snapshotOf(to).answering).toEqual([]);
  });

  it('never lets a forgotten chat frame overwrite a reopened pending answer', () => {
    const frames = installFrames();
    const sessionId = trackSession('stream-forget');
    const watcher = vi.fn<() => void>();
    cleanups.push(watch(sessionId, watcher));
    change(sessionId, { status: 'working' });
    watcher.mockClear();

    changeAnswer(sessionId, answerParts(sessionId, 'old'));
    const staleFrame = frames.mark();
    forgetState(sessionId);
    expect(frames.pending()).toBe(0);

    change(sessionId, { status: 'working' });
    changeAnswer(sessionId, answerParts(sessionId, 'new'));
    watcher.mockClear();
    frames.invoke(staleFrame);
    expect(watcher).not.toHaveBeenCalled();
    expect(frames.pending()).toBe(1);

    frames.flush();
    expect(watcher).toHaveBeenCalledTimes(1);
    expect(snapshotOf(sessionId).answering[0]).toMatchObject({ type: 'text', text: 'new' });
  });

  it('notifies list watchers for working transitions around a pending answer', async () => {
    const frames = installFrames();
    const listWatcher = vi.fn<() => void>();
    cleanups.push(watchChats(listWatcher));
    const sessionId = trackSession('stream-list');
    change(sessionId, { status: 'idle' });
    await tick();
    listWatcher.mockClear();

    change(sessionId, { status: 'working' });
    changeAnswer(sessionId, answerParts(sessionId, 'working text'));
    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(1);

    change(sessionId, { status: 'idle', answering: [] });
    await tick();
    expect(listWatcher).toHaveBeenCalledTimes(2);
    expect(frames.pending()).toBe(0);
  });

  it('keeps a later watcher registered when an earlier cleanup runs twice', () => {
    const sessionId = trackSession('stream-double-stop');
    const first = vi.fn<() => void>();
    const second = vi.fn<() => void>();
    const stopFirst = watch(sessionId, first);
    stopFirst();
    cleanups.push(watch(sessionId, second));
    stopFirst();

    change(sessionId, { model: 'kilo/next' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('handles a subscriber unsubscribing another during a notification', () => {
    const frames = installFrames();
    const sessionId = trackSession('stream-reentrant');
    const second = vi.fn<() => void>();
    let stopSecond: () => void = () => undefined;
    const first = vi.fn<() => void>(() => {
      stopSecond();
      changeAnswer(sessionId, answerParts(sessionId, 'again'));
    });
    cleanups.push(watch(sessionId, first));
    stopSecond = watch(sessionId, second);

    changeAnswer(sessionId, answerParts(sessionId, 'first'));
    frames.flush();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    frames.flush();
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).not.toHaveBeenCalled();
  });
});
