/* eslint-disable max-lines -- transcript cursor merge tests share one behavior suite */
import { describe, expect, it } from 'vitest';

import {
  getCodeReviewDisplayBehavior,
  mergeSessionMessages,
  mergeSpectatorRows,
  readSessionMessagesCursor,
  readSessionMessagesStreamInfo,
  resolveReviewSpectatorMode,
  retainPolledSpectatorRows,
  type ReviewSpectatorStreamInfo,
  reviewSpectatorStreamInfoInterval,
} from './review-spectator-behavior';
import { type GetSessionMessagesResult, spectatorRowsFromEntries } from './review-spectator-rows';

type TranscriptEntry = {
  timestamp: string;
  message: string;
  eventType: string;
};

function transcript(
  entries: TranscriptEntry[],
  cursor?: { nextCursor: string; incremental?: boolean; fromIndex?: number }
): GetSessionMessagesResult {
  const result: GetSessionMessagesResult =
    cursor === undefined ? { success: true, entries } : { success: true, entries, ...cursor };
  return result;
}

function entry(message: string, timestamp = 't'): TranscriptEntry {
  return { timestamp, message, eventType: 'text' };
}

function withStreamInfo(
  result: GetSessionMessagesResult,
  streamInfo: ReviewSpectatorStreamInfo
): GetSessionMessagesResult {
  const carrier: { streamInfo: ReviewSpectatorStreamInfo } = { streamInfo };
  return { ...result, ...carrier };
}

describe('getCodeReviewDisplayBehavior', () => {
  it('loads persisted history without polling for a nonterminal V1 review', () => {
    expect(
      getCodeReviewDisplayBehavior({
        agentVersion: 'v1',
        status: 'running',
      })
    ).toEqual({
      isHistorical: true,
      isTerminal: false,
      shouldLoadMessages: true,
      shouldPollMessages: false,
      shouldPollStatus: false,
    });
  });

  it('keeps a personal V2 review on the live stream path while polling its status', () => {
    expect(
      getCodeReviewDisplayBehavior({
        agentVersion: 'v2',
        status: 'running',
      })
    ).toEqual({
      isHistorical: false,
      isTerminal: false,
      shouldLoadMessages: false,
      shouldPollMessages: false,
      shouldPollStatus: true,
    });
  });

  it.each(['pending', 'queued', 'running'])(
    'polls organization review transcripts when %s',
    status => {
      expect(
        getCodeReviewDisplayBehavior({
          agentVersion: 'v2',
          status,
          organizationId: 'org-1',
        })
      ).toEqual({
        isHistorical: false,
        isTerminal: false,
        shouldLoadMessages: true,
        shouldPollMessages: true,
        shouldPollStatus: false,
      });
    }
  );

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'loads the transcript without polling when %s',
    status => {
      expect(
        getCodeReviewDisplayBehavior({
          agentVersion: 'v2',
          status,
          organizationId: 'org-1',
        })
      ).toEqual({
        isHistorical: false,
        isTerminal: true,
        shouldLoadMessages: true,
        shouldPollMessages: false,
        shouldPollStatus: false,
      });
    }
  );
});

describe('readSessionMessagesCursor', () => {
  it('reads the next cursor from a successful cached transcript', () => {
    expect(readSessionMessagesCursor(transcript([entry('a')], { nextCursor: 'v1:1:abc' }))).toBe(
      'v1:1:abc'
    );
  });

  it('ignores failed and cursorless responses', () => {
    expect(readSessionMessagesCursor({ success: false, error: 'failed' })).toBeUndefined();
    expect(readSessionMessagesCursor(transcript([entry('a')]))).toBeUndefined();
    expect(readSessionMessagesCursor(undefined)).toBeUndefined();
  });
});

describe('mergeSessionMessages', () => {
  it('appends an incremental delta with a clamped fromIndex', () => {
    const previous = transcript([entry('a'), entry('b')], { nextCursor: 'v1:2:old' });
    const merged = mergeSessionMessages(
      previous,
      transcript([entry('c')], {
        nextCursor: 'v1:3:new',
        incremental: true,
        fromIndex: 2,
      })
    );

    expect(merged).toMatchObject({
      success: true,
      entries: [entry('a'), entry('b'), entry('c')],
      nextCursor: 'v1:3:new',
    });
  });

  it('clamps an out-of-range fromIndex to the cached transcript', () => {
    const previous = transcript([entry('a')], { nextCursor: 'v1:1:old' });
    const merged = mergeSessionMessages(
      previous,
      transcript([entry('b')], {
        nextCursor: 'v1:2:new',
        incremental: true,
        fromIndex: 99,
      })
    );

    expect(merged).toMatchObject({ entries: [entry('a'), entry('b')] });
  });

  it('returns the previous cached result by reference for an idle incremental poll', () => {
    const previous = transcript([entry('a')], { nextCursor: 'v1:1:same' });

    const merged = mergeSessionMessages(
      previous,
      transcript([], { nextCursor: 'v1:1:same', incremental: true, fromIndex: 1 })
    );

    expect(merged).toBe(previous);
  });

  it('replaces the transcript for a non-incremental full snapshot with entries', () => {
    const previous = transcript([entry('a')], { nextCursor: 'v1:1:old' });
    const snapshot = transcript([entry('b')], { nextCursor: 'v1:1:new' });

    expect(mergeSessionMessages(previous, snapshot)).toBe(snapshot);
  });

  it('retains the previous transcript and cursor across a transient empty snapshot', () => {
    const previous = transcript([entry('a')], { nextCursor: 'v1:1:same' });

    expect(mergeSessionMessages(previous, transcript([]))).toBe(previous);
  });

  it('returns failed responses directly so the next retry fetches a full snapshot', () => {
    const previous = transcript([entry('a')], { nextCursor: 'v1:1:old' });
    const failed: GetSessionMessagesResult = { success: false, error: 'failed' };

    expect(mergeSessionMessages(previous, failed)).toBe(failed);
  });

  it('returns the initial response when there is no cached transcript', () => {
    const initial = transcript([entry('a')], { nextCursor: 'v1:1:new' });

    expect(mergeSessionMessages(undefined, initial)).toBe(initial);
  });

  it('preserves the latest stream metadata across transcript merges and failures', () => {
    const streamInfo = {
      agentVersion: 'v2',
      status: 'running',
      organizationId: 'org-1',
      cloudAgentSessionId: 'agent-1',
    };
    const terminalStreamInfo = { ...streamInfo, status: 'completed' };
    const previous = withStreamInfo(
      transcript([entry('a')], { nextCursor: 'v1:1:old' }),
      streamInfo
    );
    const next = withStreamInfo(
      transcript([entry('b')], { nextCursor: 'v1:2:new', incremental: true, fromIndex: 1 }),
      terminalStreamInfo
    );

    const merged = mergeSessionMessages(previous, next);
    expect(readSessionMessagesStreamInfo(merged)).toEqual(terminalStreamInfo);

    const failed: GetSessionMessagesResult = { success: false, error: 'failed' };
    const failedWithStreamInfo = withStreamInfo(failed, terminalStreamInfo);
    expect(
      readSessionMessagesStreamInfo(mergeSessionMessages(previous, failedWithStreamInfo))
    ).toEqual(terminalStreamInfo);

    const idle = mergeSessionMessages(
      previous,
      transcript([], { nextCursor: 'v1:1:old', incremental: true, fromIndex: 1 })
    );
    expect(readSessionMessagesStreamInfo(idle)).toEqual(streamInfo);
  });
});

describe('mergeSpectatorRows', () => {
  it('maps only incoming delta entries and reuses the cached prefix rows', () => {
    const previousEntries = [entry('a'), entry('b')];
    const previous = transcript(previousEntries, { nextCursor: 'v1:2:old' });
    const previousRows = spectatorRowsFromEntries(previousEntries);
    const response = transcript([entry('c')], {
      nextCursor: 'v1:3:new',
      incremental: true,
      fromIndex: 2,
    });
    const merged = mergeSessionMessages(previous, response);
    if (!merged.success) {
      throw new Error('expected merged transcript');
    }

    const rows = mergeSpectatorRows(previousRows, previous, merged);

    expect(rows).toEqual(spectatorRowsFromEntries(merged.entries));
    expect(rows[0]).toBe(previousRows[0]);
    expect(rows[1]).toBe(previousRows[1]);
    expect(rows).toHaveLength(3);
  });

  it('remaps entries when an intermediate poll rewrote the shared prefix', () => {
    const baseEntries = [entry('a'), entry('b')];
    const base = transcript(baseEntries, { nextCursor: 'v1:2:a' });
    const baseRows = spectatorRowsFromEntries(baseEntries);
    const rewritten = mergeSessionMessages(
      base,
      transcript([entry('x'), entry('y')], {
        nextCursor: 'v1:2:b',
        incremental: true,
        fromIndex: 0,
      })
    );
    if (!rewritten.success) {
      throw new Error('expected rewritten transcript');
    }
    const latest = mergeSessionMessages(
      rewritten,
      transcript([entry('c')], {
        nextCursor: 'v1:3:c',
        incremental: true,
        fromIndex: 2,
      })
    );
    if (!latest.success) {
      throw new Error('expected latest transcript');
    }

    const rows = mergeSpectatorRows(baseRows, base, latest);

    expect(rows).toEqual(spectatorRowsFromEntries(latest.entries));
    expect(rows.map(row => row.message)).toEqual(['x', 'y', 'c']);
  });

  it('returns cached rows by reference for an unchanged idle poll', () => {
    const entries = [entry('a')];
    const previous = transcript(entries, { nextCursor: 'v1:1:same' });
    const previousRows = spectatorRowsFromEntries(entries);
    const merged = mergeSessionMessages(
      previous,
      transcript([], { nextCursor: 'v1:1:same', incremental: true, fromIndex: 1 })
    );

    expect(mergeSpectatorRows(previousRows, previous, merged)).toBe(previousRows);
  });

  it('remaps rows for a non-incremental full snapshot', () => {
    const previous = transcript([entry('a')], { nextCursor: 'v1:1:old' });
    const previousRows = spectatorRowsFromEntries([entry('a')]);
    const snapshot = transcript([entry('b')], { nextCursor: 'v1:1:new' });

    expect(mergeSpectatorRows(previousRows, previous, snapshot)).toEqual(
      spectatorRowsFromEntries([entry('b')])
    );
  });
});

describe('retainPolledSpectatorRows', () => {
  it('keeps the last non-empty poll when the latest snapshot is empty', () => {
    expect(retainPolledSpectatorRows([], ['kept'], true)).toEqual(['kept']);
  });

  it('uses the latest snapshot when it has rows', () => {
    expect(retainPolledSpectatorRows(['next'], ['kept'], true)).toEqual(['next']);
  });

  it('does not retain empty history after polling stops', () => {
    expect(retainPolledSpectatorRows([], ['kept'], false)).toEqual([]);
  });
});

describe('reviewSpectatorStreamInfoInterval', () => {
  it('polls while stream info has not loaded', () => {
    expect(reviewSpectatorStreamInfoInterval(undefined)).toBe(2000);
  });

  it('polls an in-flight v2 review even after the session id appears', () => {
    expect(
      reviewSpectatorStreamInfoInterval({
        success: true,
        agentVersion: 'v2',
        status: 'running',
        cloudAgentSessionId: 'agent-1',
      })
    ).toBe(2000);
  });

  it('stops polling a terminal review', () => {
    expect(
      reviewSpectatorStreamInfoInterval({
        success: true,
        agentVersion: 'v2',
        status: 'completed',
        cloudAgentSessionId: 'agent-1',
      })
    ).toBe(false);
  });
});

describe('resolveReviewSpectatorMode', () => {
  it('polls messages for an in-progress org review and does not open a live stream', () => {
    expect(
      resolveReviewSpectatorMode(
        {
          agentVersion: 'v2',
          status: 'running',
          organizationId: 'org-1',
          cloudAgentSessionId: 'agent-1',
        },
        'running',
        0
      )
    ).toEqual({
      isTerminal: false,
      shouldPollMessages: true,
      shouldLoadHistory: true,
      liveCloudId: null,
    });
  });

  it('opens a live stream for an in-progress personal review', () => {
    expect(
      resolveReviewSpectatorMode(
        {
          agentVersion: 'v2',
          status: 'running',
          cloudAgentSessionId: 'agent-1',
        },
        'running',
        0
      )
    ).toEqual({
      isTerminal: false,
      shouldPollMessages: false,
      shouldLoadHistory: false,
      liveCloudId: 'agent-1',
    });
  });

  it('loads history when the parent status is already terminal', () => {
    expect(
      resolveReviewSpectatorMode(
        {
          agentVersion: 'v2',
          status: 'running',
          organizationId: 'org-1',
          cloudAgentSessionId: 'agent-1',
        },
        'completed',
        0
      )
    ).toMatchObject({
      isTerminal: true,
      shouldPollMessages: false,
      shouldLoadHistory: true,
      liveCloudId: null,
    });
  });
});
