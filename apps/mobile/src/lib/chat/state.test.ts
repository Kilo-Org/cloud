import { afterEach, describe, expect, it, vi } from 'vitest';

import { type Part } from '@kilocode/cloud-agent-sdk';

import { answerParts } from './answer-parts';
import {
  change,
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
  vi.unstubAllGlobals();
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

function installFrames() {
  const frames = new Map<number, () => void>();
  let next = 1;
  const cancel = vi.fn((id: number) => {
    frames.delete(id);
  });
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => {
    const id = next;
    next += 1;
    frames.set(id, frame);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', cancel);
  return {
    pending: () => frames.size,
    cancel,
    runFrame: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const run of callbacks) {
        run();
      }
    },
  };
}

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
