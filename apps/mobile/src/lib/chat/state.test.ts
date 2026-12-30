import { type Part } from '@kilocode/cloud-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { answerParts } from './answer-parts';
import {
  change,
  changeAnswer,
  forgetState,
  moveState,
  notifyChatsChanged,
  snapshotOf,
  watch,
  watchAnswer,
  watchChats,
  watchSettled,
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
  const cancel = vi.fn((id: number) => {
    const entry = entries[id - 1];
    if (entry !== undefined) {
      entry.cancelled = true;
    }
  });
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const flush = () => {
    const due = entries.filter(entry => !entry.cancelled && !entry.ran);
    for (const entry of due) {
      entry.ran = true;
    }
    for (const entry of due) {
      entry.callback(0);
    }
  };
  return {
    pending: () => entries.filter(entry => !entry.cancelled && !entry.ran).length,
    mark: () => entries.length - 1,
    flush,
    runFrame: flush,
    cancel,
    invoke: (index: number) => {
      entries[index]?.callback(0);
    },
  };
}

const streamParts = (sessionId: string, text: string): readonly Part[] => [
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

function delta(sessionId: string, parts: readonly Part[], text: string): readonly Part[] {
  return answerParts({
    sessionId,
    parts,
    event: { kind: 'delta', text },
    now: 0,
  });
}

describe('coalesced answer subscriptions', () => {
  it('keeps synchronous watchers current for every delta while coalescing live notifications', () => {
    const frames = installFrames();
    const sessionId = trackSession('answer-coalesce');
    change(sessionId, { status: 'working', answering: [] });
    const sync = vi.fn<() => void>();
    const settled = vi.fn<() => void>();
    const answer = vi.fn<() => void>();
    cleanups.push(watch(sessionId, sync));
    cleanups.push(watchSettled(sessionId, settled));
    cleanups.push(watchAnswer(sessionId, answer));

    let parts: readonly Part[] = [];
    for (const text of ['a', 'ab', 'abc']) {
      parts = delta(sessionId, parts, text);
      change(sessionId, { answering: parts });
    }

    expect(sync).toHaveBeenCalledTimes(3);
    expect(settled).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(frames.pending()).toBe(1);
    expect(snapshotOf(sessionId).answering).toEqual(parts);

    frames.runFrame();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
  });

  it('notifies structural and terminal changes immediately and cancels a pending frame', () => {
    const frames = installFrames();
    const sessionId = trackSession('answer-structural');
    change(sessionId, { status: 'working', answering: [] });
    const sync = vi.fn<() => void>();
    const settled = vi.fn<() => void>();
    const answer = vi.fn<() => void>();
    cleanups.push(watch(sessionId, sync));
    cleanups.push(watchSettled(sessionId, settled));
    cleanups.push(watchAnswer(sessionId, answer));

    const text = delta(sessionId, [], 'a');
    change(sessionId, { answering: text });
    expect(frames.pending()).toBe(1);

    const withTool = answerParts({
      sessionId,
      parts: text,
      event: { kind: 'toolCall', call: { id: 'c1', name: 'time', arguments: '{}' } },
      now: 1,
    });
    change(sessionId, { answering: withTool });
    expect(settled).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(frames.cancel).toHaveBeenCalled();
    expect(frames.pending()).toBe(0);

    change(sessionId, { status: 'idle', answering: [] });
    expect(settled).toHaveBeenCalledTimes(2);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(snapshotOf(sessionId).answering).toEqual([]);
    frames.runFrame();
    expect(answer).toHaveBeenCalledTimes(2);
  });

  it('schedules no answer frame for a chat watched only by settled subscribers', () => {
    const frames = installFrames();
    const sessionId = trackSession('answer-settled-only');
    change(sessionId, { status: 'working', answering: [] });
    const settled = vi.fn<() => void>();
    cleanups.push(watchSettled(sessionId, settled));

    change(sessionId, { answering: delta(sessionId, [], 'a') });

    expect(settled).not.toHaveBeenCalled();
    expect(frames.pending()).toBe(0);
  });

  it('cancels a pending frame when the last live subscriber unmounts', () => {
    const frames = installFrames();
    const sessionId = trackSession('answer-unmount');
    change(sessionId, { status: 'working', answering: [] });
    const answer = vi.fn<() => void>();
    const cleanup = watchAnswer(sessionId, answer);
    cleanups.push(cleanup);

    const parts = delta(sessionId, [], 'a');
    change(sessionId, { answering: parts });
    expect(frames.pending()).toBe(1);

    cleanup();
    expect(frames.cancel).toHaveBeenCalled();
    expect(frames.pending()).toBe(0);
    frames.runFrame();
    expect(answer).not.toHaveBeenCalled();
  });

  it('supersedes a pending frame when a session moves', () => {
    const frames = installFrames();
    const from = trackSession('answer-move-from');
    const to = trackSession('answer-move-to');
    change(from, { status: 'working', answering: [] });
    const answer = vi.fn<() => void>();
    cleanups.push(watchAnswer(from, answer));

    change(from, { answering: delta(from, [], 'a') });
    expect(frames.pending()).toBe(1);

    moveState(from, to);
    expect(frames.cancel).toHaveBeenCalled();
    expect(frames.pending()).toBe(0);
    expect(answer).toHaveBeenCalledTimes(1);
    frames.runFrame();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(snapshotOf(from).sessionId).toBe(to);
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

    changeAnswer(first, streamParts(first, 'one'));
    changeAnswer(first, streamParts(first, 'one two'));
    changeAnswer(first, streamParts(first, 'one two three'));
    expect(firstWatcher).not.toHaveBeenCalled();
    expect(frames.pending()).toBe(1);

    changeAnswer(second, streamParts(second, 'other'));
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

    changeAnswer(sessionId, streamParts(sessionId, 'arrived'));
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

    changeAnswer(sessionId, streamParts(sessionId, 'partial'));
    const staleFrame = frames.mark();
    change(sessionId, { model: 'kilo/next' });
    expect(watcher).toHaveBeenCalledTimes(1);
    expect(snapshotOf(sessionId).answering[0]).toMatchObject({ type: 'text', text: 'partial' });
    expect(snapshotOf(sessionId).model).toBe('kilo/next');
    expect(frames.pending()).toBe(0);
    expect(snapshotOf(sessionId).status).toBe('working');

    frames.invoke(staleFrame);
    expect(watcher).toHaveBeenCalledTimes(1);

    changeAnswer(sessionId, streamParts(sessionId, 'unfinished'));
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

    changeAnswer(from, streamParts(from, 'before move'));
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

    changeAnswer(sessionId, streamParts(sessionId, 'old'));
    const staleFrame = frames.mark();
    forgetState(sessionId);
    expect(frames.pending()).toBe(0);

    change(sessionId, { status: 'working' });
    changeAnswer(sessionId, streamParts(sessionId, 'new'));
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
    changeAnswer(sessionId, streamParts(sessionId, 'working text'));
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
      changeAnswer(sessionId, streamParts(sessionId, 'again'));
    });
    cleanups.push(watch(sessionId, first));
    stopSecond = watch(sessionId, second);

    changeAnswer(sessionId, streamParts(sessionId, 'first'));
    frames.flush();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    frames.flush();
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).not.toHaveBeenCalled();
  });
});
