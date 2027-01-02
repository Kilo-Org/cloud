import { describe, expect, it } from 'vitest';

import {
  mergeSessionMessages,
  readSessionMessagesCursor,
  readSessionMessagesStreamInfo,
  type SessionMessagesEntriesAdapter,
  type SessionMessagesResult,
} from './session-messages';

type Entry = { message: string };
type StreamInfo = { status: string };

const adapter: SessionMessagesEntriesAdapter<Entry> = {
  create: entries => [...entries],
  applyIncremental: (base, fromIndex, incoming) => [...base.slice(0, fromIndex), ...incoming],
};

function transcript(
  entries: Entry[],
  cursor?: {
    nextCursor?: string;
    incremental?: boolean;
    fromIndex?: number;
    streamInfo?: StreamInfo;
  }
): SessionMessagesResult<Entry, StreamInfo> {
  return { success: true, entries, ...cursor };
}

describe('mergeSessionMessages', () => {
  it('appends an incremental delta with a clamped fromIndex', () => {
    const previous = transcript([{ message: 'a' }, { message: 'b' }], {
      nextCursor: 'v1:2:old',
    });
    const merged = mergeSessionMessages(
      previous,
      transcript([{ message: 'c' }], {
        nextCursor: 'v1:3:new',
        incremental: true,
        fromIndex: 2,
      }),
      adapter
    );

    expect(merged).toMatchObject({
      success: true,
      entries: [{ message: 'a' }, { message: 'b' }, { message: 'c' }],
      nextCursor: 'v1:3:new',
    });

    const clamped = mergeSessionMessages(
      previous,
      transcript([{ message: 'c' }], {
        nextCursor: 'v1:3:new',
        incremental: true,
        fromIndex: 99,
      }),
      adapter
    );
    expect(clamped).toMatchObject({
      entries: [{ message: 'a' }, { message: 'b' }, { message: 'c' }],
    });
  });

  it('returns the previous cached result by reference for an idle incremental poll', () => {
    const previous = transcript([{ message: 'a' }], { nextCursor: 'v1:1:same' });

    const merged = mergeSessionMessages(
      previous,
      transcript([], { nextCursor: 'v1:1:same', incremental: true, fromIndex: 1 }),
      adapter
    );

    expect(merged).toBe(previous);
  });

  it('retains cached entries for an empty incremental delta with mismatched metadata', () => {
    const previous = transcript([{ message: 'a' }, { message: 'b' }], {
      nextCursor: 'v1:2:old',
    });

    const merged = mergeSessionMessages(
      previous,
      transcript([], { nextCursor: 'v1:3:new', incremental: true, fromIndex: 1 }),
      adapter
    );

    expect(merged).toMatchObject({
      success: true,
      entries: [{ message: 'a' }, { message: 'b' }],
      nextCursor: 'v1:3:new',
    });
  });

  it('routes an empty incremental delta without cached entries through the adapter', () => {
    const previous = transcript([], { nextCursor: 'v1:0:old' });
    const created: Entry[][] = [];
    const trackingAdapter: SessionMessagesEntriesAdapter<Entry> = {
      ...adapter,
      create: entries => {
        created.push([...entries]);
        return [...entries];
      },
    };

    const merged = mergeSessionMessages(
      previous,
      transcript([], { nextCursor: 'v1:1:new', incremental: true, fromIndex: 0 }),
      trackingAdapter
    );

    expect(created).toEqual([[]]);
    expect(merged).toMatchObject({
      success: true,
      entries: [],
      nextCursor: 'v1:1:new',
    });
  });

  it('retains the previous transcript and cursor across a transient empty snapshot', () => {
    const previous = transcript([{ message: 'a' }], { nextCursor: 'v1:1:same' });

    expect(mergeSessionMessages(previous, transcript([]), adapter)).toBe(previous);
  });

  it('returns failed responses so the next retry fetches a full snapshot', () => {
    const previous = transcript([{ message: 'a' }], { nextCursor: 'v1:1:old' });
    const failed: SessionMessagesResult<Entry, StreamInfo> = {
      success: false,
      error: 'failed',
    };

    expect(mergeSessionMessages(previous, failed, adapter)).toBe(failed);
  });

  it('replaces the transcript for a non-incremental full snapshot with entries', () => {
    const previous = transcript([{ message: 'a' }], { nextCursor: 'v1:1:old' });
    const snapshot = transcript([{ message: 'b' }], { nextCursor: 'v1:1:new' });

    expect(mergeSessionMessages(previous, snapshot, adapter)).toEqual(snapshot);
  });

  it('carries the latest stream metadata across merges and failures', () => {
    const previous = transcript([{ message: 'a' }], {
      nextCursor: 'v1:1:old',
      streamInfo: { status: 'running' },
    });
    const merged = mergeSessionMessages(
      previous,
      transcript([{ message: 'b' }], {
        nextCursor: 'v1:2:new',
        incremental: true,
        fromIndex: 1,
        streamInfo: { status: 'completed' },
      }),
      adapter
    );
    expect(readSessionMessagesStreamInfo<StreamInfo>(merged)).toEqual({ status: 'completed' });

    const failed = mergeSessionMessages(previous, { success: false, error: 'failed' }, adapter);
    expect(readSessionMessagesStreamInfo<StreamInfo>(failed)).toEqual({ status: 'running' });
  });

  it('reads the incremental cursor from successful responses only', () => {
    expect(readSessionMessagesCursor(transcript([], { nextCursor: 'v1:1:abc' }))).toBe('v1:1:abc');
    expect(readSessionMessagesCursor({ success: false })).toBeUndefined();
    expect(readSessionMessagesCursor(undefined)).toBeUndefined();
  });
});
