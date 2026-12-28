import { afterEach, describe, expect, it, vi } from 'vitest';
import { type TFunction } from 'i18next';
import { type CloudAgentEvent } from '@kilocode/cloud-agent-sdk';

import { i18n } from '@/i18n';

import {
  appendSpectatorRows,
  createSpectatorRowAccumulator,
  createSpectatorRowBatcher,
  SPECTATOR_ROW_BATCH_WINDOW_MS,
  type SpectatorRow,
  toSpectatorRow,
} from './review-spectator-rows';

const row = (message: string, key?: string): SpectatorRow => ({
  timestamp: 't',
  message,
  eventType: 'info',
  ...(key === undefined ? {} : { key }),
});

const t = i18n.t as TFunction;

function kilocodeEvent(properties: Record<string, unknown>): CloudAgentEvent {
  return {
    eventId: 1,
    executionId: 'exec-1',
    sessionId: 'ses-1',
    streamEventType: 'kilocode',
    timestamp: '2026-09-05T12:00:00.000Z',
    data: { type: 'message.part.updated', properties },
  };
}

function statusEvent(data: unknown): CloudAgentEvent {
  return {
    eventId: 2,
    executionId: 'exec-1',
    sessionId: 'ses-1',
    streamEventType: 'status',
    timestamp: '2026-09-05T12:00:00.000Z',
    data,
  };
}

describe('appendSpectatorRows', () => {
  it('replaces a keyed row and appends unkeyed rows', () => {
    const rows = appendSpectatorRows(
      [row('a', 'k1'), row('b')],
      [row('a2', 'k1'), row('c'), row('d', 'k2'), row('d2', 'k2')]
    );
    expect(rows.map(r => r.message)).toEqual(['a2', 'b', 'c', 'd2']);
  });

  it('keeps every unkeyed row in a batch', () => {
    const rows = appendSpectatorRows([], [row('connected'), row('snapshot'), row('queued')]);
    expect(rows).toHaveLength(3);
  });
});

describe('createSpectatorRowAccumulator', () => {
  it('replaces keyed rows and dedupes keys across batches without mutating snapshots', () => {
    const accumulator = createSpectatorRowAccumulator([row('a', 'k1'), row('b')]);
    const first = accumulator.append([row('a2', 'k1'), row('c')]);
    expect(first.map(r => r.message)).toEqual(['a2', 'b', 'c']);

    const second = accumulator.append([row('a3', 'k1'), row('d')]);
    expect(second.map(r => r.message)).toEqual(['a3', 'b', 'c', 'd']);
    // The previous snapshot stays intact so React sees a new array each commit.
    expect(first.map(r => r.message)).toEqual(['a2', 'b', 'c']);
    expect(second).not.toBe(first);
  });
});

describe('createSpectatorRowBatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces rows across event-loop turns within the window into one commit', () => {
    vi.useFakeTimers();
    const commits: SpectatorRow[][] = [];
    const batcher = createSpectatorRowBatcher(batch => {
      commits.push(batch);
    });

    batcher.push(row('first', 'k1'));
    vi.advanceTimersByTime(10);
    batcher.push(row('second', 'k2'));
    vi.advanceTimersByTime(10);
    batcher.push(row('first-updated', 'k1'));

    // Still inside the fixed window: nothing has flushed yet.
    expect(commits).toEqual([]);

    // Flush at the 50ms boundary from the first push: later pushes must not
    // reset the timer (a sliding debounce would starve a continuous stream).
    vi.advanceTimersByTime(SPECTATOR_ROW_BATCH_WINDOW_MS - 20);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.map(r => r.message)).toEqual(['first', 'second', 'first-updated']);

    batcher.push(row('later'));
    vi.advanceTimersByTime(SPECTATOR_ROW_BATCH_WINDOW_MS);
    expect(commits).toHaveLength(2);
    expect(commits[1]?.map(r => r.message)).toEqual(['later']);
  });

  it('cancels a pending flush and ignores pushes after dispose', () => {
    vi.useFakeTimers();
    const commits: SpectatorRow[][] = [];
    const batcher = createSpectatorRowBatcher(batch => {
      commits.push(batch);
    });

    batcher.push(row('pending'));
    batcher.dispose();
    batcher.push(row('ignored'));
    vi.advanceTimersByTime(SPECTATOR_ROW_BATCH_WINDOW_MS);

    expect(commits).toEqual([]);
  });

  it('schedules a new flush when a commit pushes another row', () => {
    vi.useFakeTimers();
    const commits: SpectatorRow[][] = [];
    let pushedReentrantly = false;
    const batcher = createSpectatorRowBatcher(batch => {
      commits.push(batch);
      if (!pushedReentrantly) {
        pushedReentrantly = true;
        batcher.push(row('reentrant'));
      }
    });

    batcher.push(row('first'));
    vi.advanceTimersByTime(SPECTATOR_ROW_BATCH_WINDOW_MS);
    expect(commits.map(batch => batch.map(r => r.message))).toEqual([['first']]);

    vi.advanceTimersByTime(SPECTATOR_ROW_BATCH_WINDOW_MS);
    expect(commits.map(batch => batch.map(r => r.message))).toEqual([['first'], ['reentrant']]);
  });
});

describe('toSpectatorRow text parts', () => {
  it('renders a canonical live text part that carries no state', () => {
    // The cloud-agent stream emits text parts as { id, messageID, type, text,
    // time } with no `state` field while the review runs. Gating these on a
    // completed state drops every assistant row from the live transcript.
    const result = toSpectatorRow(
      kilocodeEvent({
        part: {
          id: 'prt_text',
          sessionID: 'ses-1',
          messageID: 'msg-1',
          type: 'text',
          text: 'Looking at the diff now.',
          time: { start: 1_787_054_400_000 },
        },
      }),
      t
    );
    expect(result).toEqual({
      timestamp: '2026-09-05T12:00:00.000Z',
      message: 'Looking at the diff now.',
      eventType: 'text',
      key: 'prt_text',
    });
  });

  it('renders a completed canonical text part (time.start + time.end, no state)', () => {
    const result = toSpectatorRow(
      kilocodeEvent({
        part: {
          id: 'prt_text',
          sessionID: 'ses-1',
          messageID: 'msg-1',
          type: 'text',
          text: 'Review summary',
          time: { start: 1_787_054_400_000, end: 1_787_054_401_000 },
        },
      }),
      t
    );
    expect(result).not.toBeNull();
    expect(result?.message).toBe('Review summary');
  });

  it.each(['', '   '])('skips an empty text part: %j', text => {
    const result = toSpectatorRow(
      kilocodeEvent({ part: { id: 'prt_text', type: 'text', text } }),
      t
    );
    expect(result).toBeNull();
  });

  it('updates a streamed text part in place via its part id', () => {
    const partial = toSpectatorRow(
      kilocodeEvent({ part: { id: 'prt_text', type: 'text', text: 'Looking at' } }),
      t
    );
    const updated = toSpectatorRow(
      kilocodeEvent({ part: { id: 'prt_text', type: 'text', text: 'Looking at the diff now.' } }),
      t
    );
    expect(partial).not.toBeNull();
    expect(updated).not.toBeNull();
    if (!partial || !updated) {
      return;
    }
    expect(appendSpectatorRows([partial], [updated])).toEqual([updated]);
  });

  it('still renders a text part that carries a legacy completed state', () => {
    const result = toSpectatorRow(
      kilocodeEvent({
        part: { id: 'prt_text', type: 'text', text: 'Done reading.', state: 'completed' },
      }),
      t
    );
    expect(result?.message).toBe('Done reading.');
  });
});

describe('toSpectatorRow status frames', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('announces the two states this transcript knows in the reader’s language', () => {
    expect(toSpectatorRow(statusEvent({ status: 'idle' }), t)).toEqual({
      timestamp: '2026-09-05T12:00:00.000Z',
      message: i18n.t('codeReviewer.reviewDetail.agentIdle'),
      eventType: 'status',
    });
    expect(toSpectatorRow(statusEvent({ status: 'busy' }), t)?.message).toBe(
      i18n.t('codeReviewer.reviewDetail.agentWorking')
    );
  });

  it('reads the object form of a status, like the session.status branch', () => {
    expect(toSpectatorRow(statusEvent({ status: { type: 'busy' } }), t)?.message).toBe(
      i18n.t('codeReviewer.reviewDetail.agentWorking')
    );
  });

  it('never puts an undeclared wire word inside the localized status sentence', () => {
    const statusRow = toSpectatorRow(statusEvent({ status: 'warming-up' }), t);

    expect(statusRow?.message).toBe(
      i18n.t('codeReviewer.reviewDetail.statusWithValue', { status: i18n.t('common.unknown') })
    );
    expect(statusRow?.message).not.toContain('warming-up');
  });

  it('localizes both states under a non-English language', async () => {
    await i18n.changeLanguage('hu');

    const busy = toSpectatorRow(statusEvent({ status: 'busy' }), t);
    expect(busy?.message).toBe(i18n.t('codeReviewer.reviewDetail.agentWorking'));
    expect(busy?.message).not.toContain('busy');
    expect(busy?.message).not.toBe('Agent working…');

    const undeclared = toSpectatorRow(statusEvent({ status: 'warming-up' }), t);
    expect(undeclared?.message).toBe(
      i18n.t('codeReviewer.reviewDetail.statusWithValue', { status: i18n.t('common.unknown') })
    );
  });

  it('skips a status frame that carries no status', () => {
    expect(toSpectatorRow(statusEvent({ message: 'Cloning repository' }), t)).toBeNull();
  });
});
