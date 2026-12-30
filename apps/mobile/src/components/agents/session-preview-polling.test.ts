import { describe, expect, it } from 'vitest';

import {
  isTerminalLiveRow,
  isTerminalSessionStatus,
  LIVE_PREVIEW_POLL_INTERVAL_MS,
  liveRowActivityKey,
  liveRowActivityRefetch,
  liveRowPollInterval,
} from './session-preview-polling';

const RUNNING_ROW = {
  status: 'running',
  status_updated_at: '2026-07-01T00:00:00.000Z',
  last_activity_at: '2026-07-01T00:00:00.000Z',
  updated_at: '2026-07-01T00:00:00.000Z',
  total_cost_microdollars: 1000,
};

describe('session preview polling', () => {
  it('treats null and finished statuses as terminal', () => {
    for (const status of [
      null,
      'completed',
      'failed',
      'stopped',
      'exited',
      'cancelled',
      'error',
      'interrupted',
      'COMPLETED',
    ]) {
      expect(isTerminalSessionStatus(status)).toBe(true);
    }
    for (const status of ['running', 'question', 'idle']) {
      expect(isTerminalSessionStatus(status)).toBe(false);
    }
    expect(isTerminalLiveRow(undefined)).toBe(false);
    expect(isTerminalLiveRow({ status: 'completed' })).toBe(true);
    expect(isTerminalLiveRow({ status: null })).toBe(true);
  });

  it('polls only visible, live, non-terminal previews', () => {
    expect(liveRowPollInterval({ live: true, visible: true, row: RUNNING_ROW })).toBe(
      LIVE_PREVIEW_POLL_INTERVAL_MS
    );
    expect(liveRowPollInterval({ live: true, visible: false, row: RUNNING_ROW })).toBe(false);
    expect(liveRowPollInterval({ live: false, visible: true, row: RUNNING_ROW })).toBe(false);
    expect(liveRowPollInterval({ live: true, visible: true, row: { status: 'completed' } })).toBe(
      false
    );
    expect(liveRowPollInterval({ live: true, visible: true, row: undefined })).toBe(
      LIVE_PREVIEW_POLL_INTERVAL_MS
    );
  });

  it('keeps the activity key stable across equivalent row objects', () => {
    expect(liveRowActivityKey({ ...RUNNING_ROW })).toBe(liveRowActivityKey(RUNNING_ROW));
    expect(liveRowActivityKey(undefined)).toBeNull();
    expect(
      liveRowActivityKey({ ...RUNNING_ROW, last_activity_at: '2026-07-01T00:00:01.000Z' })
    ).not.toBe(liveRowActivityKey(RUNNING_ROW));
    expect(liveRowActivityKey({ ...RUNNING_ROW, status: 'question' })).not.toBe(
      liveRowActivityKey(RUNNING_ROW)
    );
    expect(
      liveRowActivityKey({ ...RUNNING_ROW, status_updated_at: '2026-07-01T00:00:01.000Z' })
    ).not.toBe(liveRowActivityKey(RUNNING_ROW));
    expect(liveRowActivityKey({ ...RUNNING_ROW, updated_at: '2026-07-01T00:00:01.000Z' })).not.toBe(
      liveRowActivityKey(RUNNING_ROW)
    );
    expect(liveRowActivityKey({ ...RUNNING_ROW, total_cost_microdollars: 2000 })).not.toBe(
      liveRowActivityKey(RUNNING_ROW)
    );
  });

  it('tracks only the five preview projection fields in the activity key', () => {
    expect(JSON.parse(liveRowActivityKey(RUNNING_ROW) ?? 'null')).toHaveLength(5);
    const withLegacyRunFields = {
      ...RUNNING_ROW,
      latest_run_status: 'completed',
      latest_run_terminal_at: '2026-07-01T00:00:02.000Z',
    };
    expect(liveRowActivityKey(withLegacyRunFields)).toBe(liveRowActivityKey(RUNNING_ROW));
  });

  it('refetches on the first visible row and later changes, only when visible', () => {
    const first = liveRowActivityRefetch({
      previousKey: null,
      nextKey: liveRowActivityKey(RUNNING_ROW),
      live: true,
      visible: true,
    });
    expect(first.refetch).toBe(true);
    expect(first.nextKey).toBe(liveRowActivityKey(RUNNING_ROW));

    const unchanged = liveRowActivityRefetch({
      previousKey: first.nextKey,
      nextKey: liveRowActivityKey({ ...RUNNING_ROW }),
      live: true,
      visible: true,
    });
    expect(unchanged.refetch).toBe(false);

    const advancedKey = liveRowActivityKey({
      ...RUNNING_ROW,
      last_activity_at: '2026-07-01T00:00:02.000Z',
    });
    expect(
      liveRowActivityRefetch({
        previousKey: first.nextKey,
        nextKey: advancedKey,
        live: true,
        visible: true,
      })
    ).toEqual({ nextKey: advancedKey, refetch: true });
    // Hidden activity advances stay pending until the preview is visible again.
    const hidden = liveRowActivityRefetch({
      previousKey: first.nextKey,
      nextKey: advancedKey,
      live: true,
      visible: false,
    });
    expect(hidden).toEqual({ nextKey: first.nextKey, refetch: false });
    expect(
      liveRowActivityRefetch({
        previousKey: hidden.nextKey,
        nextKey: advancedKey,
        live: true,
        visible: true,
      })
    ).toEqual({ nextKey: advancedKey, refetch: true });
    expect(
      liveRowActivityRefetch({
        previousKey: first.nextKey,
        nextKey: advancedKey,
        live: false,
        visible: true,
      })
    ).toEqual({ nextKey: null, refetch: false });

    // A cached transcript can be older than the row, and a terminal row stops
    // polling immediately, so the first visible observation still refetches.
    const terminalKey = liveRowActivityKey({ ...RUNNING_ROW, status: 'completed' });
    expect(
      liveRowActivityRefetch({
        previousKey: null,
        nextKey: terminalKey,
        live: true,
        visible: true,
      })
    ).toEqual({ nextKey: terminalKey, refetch: true });
    expect(
      liveRowActivityRefetch({
        previousKey: null,
        nextKey: liveRowActivityKey(RUNNING_ROW),
        live: true,
        visible: false,
      })
    ).toEqual({ nextKey: null, refetch: false });
  });
});
