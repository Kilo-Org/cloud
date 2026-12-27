import { describe, expect, it } from 'vitest';

import { createReplaySignalState, type ReplaySignalState } from './replay-client';
import {
  MAX_HISTORY_KEY_CHARS,
  MAX_HISTORY_KEYS,
  MAX_NEW_HISTORY_KEYS_PER_RUN,
  planRefusalKeySightings,
  planServedRouteSightings,
} from './state-history';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 0, 1, 1, 0, 0);

const baseline = {
  startedAtMs: T0,
  backfilledFromMs: T0,
  backfillFailures: 0,
  lastInvariantCompletedHourMs: null,
};

function commit(state: ReplaySignalState, nowMs: number, extra: object = {}) {
  state.commit({
    nowMs,
    baseline,
    episodes: [],
    servedSightings: [],
    refusalSightings: [],
    deployments: [],
    ...extra,
  });
}

describe('replay history bounds', () => {
  it('drops oversized new keys and bounds the keys one run adds', () => {
    const state = createReplaySignalState();
    const longKey = 'x'.repeat(MAX_HISTORY_KEY_CHARS + 1);
    const flood = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        servedKey: `POST /api/flood.${index}`,
        refusalKey: `api|flood-${index}`,
      }));
    const keys = flood(MAX_NEW_HISTORY_KEYS_PER_RUN + 1);
    commit(state, T0, {
      servedSightings: [
        { routeKey: longKey, atMs: T0, ok: true },
        ...keys.map(({ servedKey }) => ({ routeKey: servedKey, atMs: T0, ok: true })),
      ],
      refusalSightings: [
        { refusalKey: longKey, atMs: T0 },
        ...keys.map(({ refusalKey }) => ({ refusalKey, atMs: T0 })),
      ],
    });

    const snapshot = state.snapshot();
    expect(snapshot.servedRoutes).toHaveLength(MAX_NEW_HISTORY_KEYS_PER_RUN);
    expect(snapshot.refusalKeys).toHaveLength(MAX_NEW_HISTORY_KEYS_PER_RUN);
    expect(snapshot.servedRoutes.some(row => row.routeKey === longKey)).toBe(false);
    expect(snapshot.refusalKeys.some(row => row.refusalKey === longKey)).toBe(false);

    const boundaryKey = 'y'.repeat(MAX_HISTORY_KEY_CHARS);
    const boundaryState = createReplaySignalState();
    commit(boundaryState, T0, {
      servedSightings: [{ routeKey: boundaryKey, atMs: T0, ok: true }],
      refusalSightings: [{ refusalKey: boundaryKey, atMs: T0 }],
    });
    expect(boundaryState.snapshot().servedRoutes.map(row => row.routeKey)).toEqual([boundaryKey]);
    expect(boundaryState.snapshot().refusalKeys.map(row => row.refusalKey)).toEqual([boundaryKey]);
  });

  it('adds no history keys past the total bound but keeps updating known keys', () => {
    const state = createReplaySignalState();
    for (let batch = 0; batch * MAX_NEW_HISTORY_KEYS_PER_RUN < MAX_HISTORY_KEYS; batch += 1) {
      const offset = batch * MAX_NEW_HISTORY_KEYS_PER_RUN;
      const count = Math.min(MAX_NEW_HISTORY_KEYS_PER_RUN, MAX_HISTORY_KEYS - offset);
      commit(state, T0, {
        servedSightings: Array.from({ length: count }, (_, index) => ({
          routeKey: `POST /api/known/${offset + index}`,
          atMs: T0,
          ok: true,
        })),
        refusalSightings: Array.from({ length: count }, (_, index) => ({
          refusalKey: `api|known-${offset + index}`,
          atMs: T0,
        })),
      });
    }
    commit(state, T0 + 2 * HOUR, {
      servedSightings: [
        { routeKey: 'POST /api/known/0', atMs: T0 + 2 * HOUR, ok: true },
        { routeKey: 'POST /api/new', atMs: T0 + 2 * HOUR, ok: true },
      ],
      refusalSightings: [
        { refusalKey: 'api|known-0', atMs: T0 - HOUR },
        { refusalKey: 'api|new', atMs: T0 },
      ],
    });

    const snapshot = state.snapshot();
    expect(snapshot.servedRoutes).toHaveLength(MAX_HISTORY_KEYS);
    expect(snapshot.refusalKeys).toHaveLength(MAX_HISTORY_KEYS);
    expect(snapshot.servedRoutes.some(row => row.routeKey === 'POST /api/new')).toBe(false);
    expect(snapshot.refusalKeys.some(row => row.refusalKey === 'api|new')).toBe(false);
    expect(snapshot.servedRoutes.find(row => row.routeKey === 'POST /api/known/0')).toEqual({
      routeKey: 'POST /api/known/0',
      firstSeenAtMs: T0,
      lastOkAtMs: T0 + 2 * HOUR,
    });
    expect(snapshot.refusalKeys.find(row => row.refusalKey === 'api|known-0')).toEqual({
      refusalKey: 'api|known-0',
      firstSeenAtMs: T0 - HOUR,
    });
  });

  it('updates known keys even when they are over the length cap or no budget remains', () => {
    const longKey = 'x'.repeat(MAX_HISTORY_KEY_CHARS + 1);
    const storedServed = { firstSeenAtMs: T0, lastSeenAtMs: T0, lastOkAtMs: T0 };
    const served = planServedRouteSightings({
      sightings: [{ routeKey: longKey, atMs: T0 + 2 * HOUR, ok: true }],
      storedCount: MAX_HISTORY_KEYS,
      getStored: key => (key === longKey ? storedServed : undefined),
    });
    expect(served.dropped).toBe(0);
    expect(served.writes).toEqual([
      {
        action: 'update',
        routeKey: longKey,
        firstSeenAtMs: T0,
        lastSeenAtMs: T0 + 2 * HOUR,
        lastOkAtMs: T0 + 2 * HOUR,
      },
    ]);

    const storedRefusal = { firstSeenAtMs: T0, lastSeenAtMs: T0 };
    const refused = planRefusalKeySightings({
      sightings: [{ refusalKey: longKey, atMs: T0 + 2 * HOUR }],
      storedCount: MAX_HISTORY_KEYS,
      getStored: key => (key === longKey ? storedRefusal : undefined),
    });
    expect(refused.dropped).toBe(0);
    expect(refused.writes).toEqual([
      {
        action: 'update',
        refusalKey: longKey,
        firstSeenAtMs: T0,
        lastSeenAtMs: T0 + 2 * HOUR,
      },
    ]);
  });
});
