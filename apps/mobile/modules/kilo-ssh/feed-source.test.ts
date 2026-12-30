import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFeedSource, FEED_COALESCE_MS, MAX_BUFFERED_BYTES } from './src/terminal/feedSource';

type FeedCall = { bytes: Uint8Array };

const native = vi.hoisted(() => ({
  sourceId: 'feed-source-1',
  feed: vi.fn(),
  close: vi.fn(),
  addListener: vi.fn(),
  createFeedSource: vi.fn(),
  log: [] as string[],
}));

vi.mock('expo', () => ({
  requireNativeModule: () => ({
    createFeedSource: native.createFeedSource,
  }),
}));

const encode = (text: string) => new TextEncoder().encode(text);

function collectFeed(): FeedCall[] {
  const calls: FeedCall[] = [];
  native.feed.mockImplementation((bytes: Uint8Array) => {
    native.log.push('feed');
    calls.push({ bytes: new Uint8Array(bytes) });
  });
  return calls;
}

function concat(calls: FeedCall[]): Uint8Array {
  const total = calls.reduce((sum, call) => sum + call.bytes.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const call of calls) {
    merged.set(call.bytes, offset);
    offset += call.bytes.byteLength;
  }
  return merged;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  native.log = [];
  native.sourceId = 'feed-source-1';
  native.addListener.mockImplementation(() => ({ remove: vi.fn() }));
  native.close.mockImplementation(() => {
    native.log.push('close');
  });
  native.createFeedSource.mockImplementation(() => ({
    sourceId: native.sourceId,
    feed: native.feed,
    close: native.close,
    addListener: native.addListener,
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createFeedSource', () => {
  it('coalesces a burst within one window into a single deferred feed in byte order', () => {
    const calls = collectFeed();
    const source = createFeedSource();

    const frames = ['a', 'bc', 'def', 'ghij'];
    for (const frame of frames) {
      source.feed(encode(frame));
    }

    expect(native.feed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FEED_COALESCE_MS - 1);
    expect(native.feed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(calls.map(call => new TextDecoder().decode(call.bytes))).toEqual(['abcdefghij']);
  });

  it('bounds bridge crossings for a burst of small frames to one per window', () => {
    collectFeed();
    const source = createFeedSource();

    for (let index = 0; index < 200; index += 1) {
      source.feed(encode(`frame-${index};`));
    }
    vi.advanceTimersByTime(FEED_COALESCE_MS);

    expect(native.feed).toHaveBeenCalledTimes(1);
  });

  it('uses a fixed window from the first frame and starts a new window after flush', () => {
    const calls = collectFeed();
    const source = createFeedSource();

    source.feed(encode('one'));
    vi.advanceTimersByTime(FEED_COALESCE_MS / 2);
    source.feed(encode('two'));
    vi.advanceTimersByTime(FEED_COALESCE_MS / 2);
    expect(calls.map(call => new TextDecoder().decode(call.bytes))).toEqual(['onetwo']);

    source.feed(encode('three'));
    expect(native.feed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(FEED_COALESCE_MS);
    expect(calls.map(call => new TextDecoder().decode(call.bytes))).toEqual(['onetwo', 'three']);
  });

  it('ignores empty frames without scheduling a feed', () => {
    collectFeed();
    const source = createFeedSource();

    source.feed(new Uint8Array(0));
    vi.advanceTimersByTime(FEED_COALESCE_MS * 2);

    expect(native.feed).not.toHaveBeenCalled();
  });

  it('copies buffered bytes so caller reuse cannot alter queued output', () => {
    const calls = collectFeed();
    const source = createFeedSource();
    const frame = encode('abc');

    source.feed(frame);
    frame.fill(0);
    vi.advanceTimersByTime(FEED_COALESCE_MS);

    expect(calls.map(call => new TextDecoder().decode(call.bytes))).toEqual(['abc']);
  });

  it('flushes immediately when pending data reaches the byte cap', () => {
    const calls = collectFeed();
    const source = createFeedSource();
    const chunk = new Uint8Array(1024).fill(7);
    const chunkCount = MAX_BUFFERED_BYTES / chunk.byteLength;

    for (let index = 0; index < chunkCount; index += 1) {
      source.feed(chunk);
    }

    expect(native.feed).toHaveBeenCalledTimes(1);
    expect(calls[0]?.bytes.byteLength).toBe(MAX_BUFFERED_BYTES);
    expect(calls[0]?.bytes.every(byte => byte === 7)).toBe(true);

    vi.advanceTimersByTime(FEED_COALESCE_MS);
    expect(native.feed).toHaveBeenCalledTimes(1);
  });

  it('keeps buffered bytes under the cap by flushing pending output before a later chunk', () => {
    const calls = collectFeed();
    const source = createFeedSource();
    const chunk = new Uint8Array(1024).fill(1);
    const pendingChunks = MAX_BUFFERED_BYTES / chunk.byteLength - 1;

    for (let index = 0; index < pendingChunks; index += 1) {
      source.feed(chunk);
    }
    expect(native.feed).not.toHaveBeenCalled();

    const last = new Uint8Array(4096).fill(2);
    source.feed(last);
    expect(native.feed).toHaveBeenCalledTimes(1);
    expect(calls[0]?.bytes.byteLength).toBe(pendingChunks * chunk.byteLength);
    expect(calls[0]?.bytes.every(byte => byte === 1)).toBe(true);

    vi.advanceTimersByTime(FEED_COALESCE_MS);
    expect(native.feed).toHaveBeenCalledTimes(2);
    expect(calls[1]?.bytes.byteLength).toBe(4096);
    expect(calls[1]?.bytes.every(byte => byte === 2)).toBe(true);
    expect(concat(calls).byteLength).toBe(pendingChunks * chunk.byteLength + 4096);
  });

  it('flushes pending bytes and feeds an oversized frame immediately without buffering it', () => {
    const calls = collectFeed();
    const source = createFeedSource();

    source.feed(encode('small'));
    const oversized = new Uint8Array(MAX_BUFFERED_BYTES + 1).fill(9);
    source.feed(oversized);

    expect(native.feed).toHaveBeenCalledTimes(2);
    expect(new TextDecoder().decode(calls[0]?.bytes)).toBe('small');
    expect(calls[1]?.bytes.byteLength).toBe(MAX_BUFFERED_BYTES + 1);

    vi.advanceTimersByTime(FEED_COALESCE_MS);
    expect(native.feed).toHaveBeenCalledTimes(2);
  });

  it('flushes pending bytes before native.close and cancels the pending timer', () => {
    const calls = collectFeed();
    const source = createFeedSource();

    source.feed(encode('bye'));
    source.close(0, null);

    expect(calls.map(call => new TextDecoder().decode(call.bytes))).toEqual(['bye']);
    expect(native.close).toHaveBeenCalledWith(0, null);
    expect(native.log).toEqual(['feed', 'close']);

    vi.advanceTimersByTime(FEED_COALESCE_MS * 2);
    expect(native.feed).toHaveBeenCalledTimes(1);
    expect(native.close).toHaveBeenCalledTimes(1);
  });

  it('keeps feeding after close so a retried connection can reuse the source', () => {
    const calls = collectFeed();
    const source = createFeedSource();

    source.close(0, null);
    source.feed(encode('retry output'));

    expect(native.feed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FEED_COALESCE_MS);
    expect(calls.map(call => new TextDecoder().decode(call.bytes))).toEqual(['retry output']);
  });

  it('preserves sourceId and listener subscriptions', () => {
    collectFeed();
    const source = createFeedSource();
    const input = vi.fn<(bytes: Uint8Array) => void>();
    const resize = vi.fn<(size: unknown) => void>();
    const inputSubscription = { remove: vi.fn() };
    const resizeSubscription = { remove: vi.fn() };
    native.addListener
      .mockImplementationOnce(() => inputSubscription)
      .mockImplementationOnce(() => resizeSubscription);

    expect(source.sourceId).toBe('feed-source-1');

    const unsubscribeInput = source.onInput(input);
    const unsubscribeResize = source.onResize(resize);
    expect(native.addListener).toHaveBeenNthCalledWith(1, 'onInput', input);
    expect(native.addListener).toHaveBeenNthCalledWith(2, 'onResize', resize);

    unsubscribeInput();
    unsubscribeResize();
    expect(inputSubscription.remove).toHaveBeenCalledTimes(1);
    expect(resizeSubscription.remove).toHaveBeenCalledTimes(1);
  });
});
