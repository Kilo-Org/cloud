/**
 * Pure signal-state transition rules shared by the Durable Object store
 * (`SignalStateDO`) and the offline replay store. This module imports no
 * `cloudflare:` runtime, so Node tooling and the Durable Object apply the
 * same history bounds, episode validation, sighting merge and retention
 * rules.
 */
import { FLAP_WINDOW_MS } from './episode-machine';
import { StoredSignalEpisodeSchema, type StoredSignalEpisode } from './runner';
import {
  HISTORY_REFRESH_MS,
  REFUSAL_KEY_RETENTION_MS,
  SERVED_ROUTE_RETENTION_MS,
  type RefusalKeySighting,
  type ServedRouteSighting,
  type StoredEpisodeRecord,
} from './state-types';

export { HISTORY_REFRESH_MS, REFUSAL_KEY_RETENTION_MS, SERVED_ROUTE_RETENTION_MS };

/**
 * Bounds on the stored route and refusal history, whose keys come from request paths. All are far
 * above what the apps serve. Past one, new keys are dropped and every key already known stays.
 */
export const MAX_HISTORY_KEYS = 20_000;
export const MAX_NEW_HISTORY_KEYS_PER_RUN = 5_000;
export const MAX_HISTORY_KEY_CHARS = 512;

export type ServedRouteHistoryRow = {
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  lastOkAtMs: number | null;
};

export type RefusalKeyHistoryRow = {
  firstSeenAtMs: number;
  lastSeenAtMs: number;
};

export type MergedServedRouteSighting = {
  first: number;
  last: number;
  lastOk: number | null;
};

export type MergedRefusalKeySighting = {
  first: number;
  last: number;
};

export type HistoryTransition<Row> =
  | { kind: 'unchanged' }
  | { kind: 'drop' }
  | { kind: 'insert'; row: Row }
  | { kind: 'update'; row: Row };

export type HistoryResolution<Row> = {
  transition: HistoryTransition<Row>;
  /** True when an accepted new key consumed one unit of the per-run key budget. */
  budgetUsed: boolean;
};

function isStale(stored: number | null, next: number): boolean {
  return stored === null || next - stored >= HISTORY_REFRESH_MS;
}

/**
 * Validate an episode for write as on read: a row the next load would reject
 * is never stored, so it cannot replace a good row and take its history with it.
 */
export function parseSignalEpisodeForWrite(
  episode: StoredEpisodeRecord
): StoredSignalEpisode | null {
  const valid = StoredSignalEpisodeSchema.safeParse({
    episode: episode.episode,
    finding: episode.finding,
    dispatchedOpen: episode.dispatchedOpen,
    ...(episode.baselineSeeded === true ? { baselineSeeded: true } : {}),
  });
  return valid.success ? valid.data : null;
}

export function mergeServedSightings(
  sightings: readonly ServedRouteSighting[]
): Map<string, MergedServedRouteSighting> {
  const merged = new Map<string, MergedServedRouteSighting>();
  for (const sighting of sightings) {
    const entry = merged.get(sighting.routeKey);
    const okAt = sighting.ok ? sighting.atMs : null;
    const priorOk = entry?.lastOk ?? null;
    merged.set(sighting.routeKey, {
      first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
      last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
      lastOk: priorOk === null ? okAt : okAt === null ? priorOk : Math.max(priorOk, okAt),
    });
  }
  return merged;
}

export function mergeRefusalSightings(
  sightings: readonly RefusalKeySighting[]
): Map<string, MergedRefusalKeySighting> {
  const merged = new Map<string, MergedRefusalKeySighting>();
  for (const sighting of sightings) {
    const entry = merged.get(sighting.refusalKey);
    merged.set(sighting.refusalKey, {
      first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
      last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
    });
  }
  return merged;
}

/** How many keys one run may still add to a history table. */
export function newHistoryKeyBudget(storedKeyCount: number): number {
  return Math.min(MAX_NEW_HISTORY_KEYS_PER_RUN, MAX_HISTORY_KEYS - storedKeyCount);
}

export function resolveServedRouteSighting(
  routeKey: string,
  next: MergedServedRouteSighting,
  stored: ServedRouteHistoryRow | undefined,
  budget: number
): HistoryResolution<ServedRouteHistoryRow> {
  if (stored === undefined) {
    if (budget <= 0 || routeKey.length > MAX_HISTORY_KEY_CHARS) {
      return { transition: { kind: 'drop' }, budgetUsed: false };
    }
    return {
      transition: {
        kind: 'insert',
        row: {
          firstSeenAtMs: next.first,
          lastSeenAtMs: next.last,
          lastOkAtMs: next.lastOk,
        },
      },
      budgetUsed: true,
    };
  }
  const first = Math.min(stored.firstSeenAtMs, next.first);
  const refreshLast = isStale(stored.lastSeenAtMs, next.last);
  const refreshOk = next.lastOk !== null && isStale(stored.lastOkAtMs, next.lastOk);
  if (first === stored.firstSeenAtMs && !refreshLast && !refreshOk) {
    return { transition: { kind: 'unchanged' }, budgetUsed: false };
  }
  return {
    transition: {
      kind: 'update',
      row: {
        firstSeenAtMs: first,
        lastSeenAtMs: Math.max(stored.lastSeenAtMs, next.last),
        lastOkAtMs: refreshOk ? next.lastOk : stored.lastOkAtMs,
      },
    },
    budgetUsed: false,
  };
}

export function resolveRefusalKeySighting(
  refusalKey: string,
  next: MergedRefusalKeySighting,
  stored: RefusalKeyHistoryRow | undefined,
  budget: number
): HistoryResolution<RefusalKeyHistoryRow> {
  if (stored === undefined) {
    if (budget <= 0 || refusalKey.length > MAX_HISTORY_KEY_CHARS) {
      return { transition: { kind: 'drop' }, budgetUsed: false };
    }
    return {
      transition: {
        kind: 'insert',
        row: { firstSeenAtMs: next.first, lastSeenAtMs: next.last },
      },
      budgetUsed: true,
    };
  }
  const first = Math.min(stored.firstSeenAtMs, next.first);
  if (first === stored.firstSeenAtMs && !isStale(stored.lastSeenAtMs, next.last)) {
    return { transition: { kind: 'unchanged' }, budgetUsed: false };
  }
  return {
    transition: {
      kind: 'update',
      row: {
        firstSeenAtMs: first,
        lastSeenAtMs: Math.max(stored.lastSeenAtMs, next.last),
      },
    },
    budgetUsed: false,
  };
}

/** Closed episodes older than the flap window hold no cycle that could suppress a notification. */
export function episodeRetentionCutoffMs(nowMs: number): number {
  return nowMs - FLAP_WINDOW_MS;
}

export function servedRouteRetentionCutoffMs(nowMs: number): number {
  return nowMs - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS;
}

export function refusalKeyRetentionCutoffMs(nowMs: number): number {
  return nowMs - REFUSAL_KEY_RETENTION_MS - HISTORY_REFRESH_MS;
}

export function isClosedEpisodeExpired(
  episode: StoredEpisodeRecord,
  updatedAtMs: number,
  nowMs: number
): boolean {
  return episode.episode.state === 'closed' && updatedAtMs < episodeRetentionCutoffMs(nowMs);
}

export function isServedRouteExpired(lastSeenAtMs: number, nowMs: number): boolean {
  return lastSeenAtMs < servedRouteRetentionCutoffMs(nowMs);
}

export function isRefusalKeyExpired(lastSeenAtMs: number, nowMs: number): boolean {
  return lastSeenAtMs < refusalKeyRetentionCutoffMs(nowMs);
}
