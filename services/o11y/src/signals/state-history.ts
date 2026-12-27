/**
 * Pure commit-side history state transitions shared by the Durable Object
 * store (`SignalStateDO`) and the offline replay's in-memory store. This
 * module imports no `cloudflare:` runtime, so Node tooling can load it.
 */
import { FLAP_WINDOW_MS } from './episode-machine';
import { StoredSignalEpisodeSchema } from './runner';
import {
  HISTORY_REFRESH_MS,
  REFUSAL_KEY_RETENTION_MS,
  SERVED_ROUTE_RETENTION_MS,
  type RefusalKeySighting,
  type ServedRouteSighting,
  type StoredEpisodeRecord,
} from './state-types';

/**
 * Bounds on the stored route and refusal history, whose keys come from request paths. All are far
 * above what the apps serve. Past one, new keys are dropped and every key already known stays.
 */
export const MAX_HISTORY_KEYS = 20_000;
export const MAX_NEW_HISTORY_KEYS_PER_RUN = 5_000;
export const MAX_HISTORY_KEY_CHARS = 512;

function isStale(stored: number | null, next: number): boolean {
  return stored === null || next - stored >= HISTORY_REFRESH_MS;
}

/** How many new keys a run may add to a history table holding `storedCount` keys. */
export function historyKeyBudget(storedCount: number): number {
  return Math.min(MAX_NEW_HISTORY_KEYS_PER_RUN, MAX_HISTORY_KEYS - storedCount);
}

export type StoredServedRoute = {
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  lastOkAtMs: number | null;
};

export type ServedRouteWrite = {
  action: 'insert' | 'update';
  routeKey: string;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  lastOkAtMs: number | null;
};

export type ServedRoutePlan = {
  writes: ServedRouteWrite[];
  dropped: number;
};

/**
 * Aggregate one run's served-route sightings, then plan the rows to insert or update against
 * the stored history. New keys past the length or budget bounds are dropped; known keys still
 * refresh under the staleness rule.
 */
export function planServedRouteSightings(args: {
  sightings: readonly ServedRouteSighting[];
  storedCount: number;
  getStored(routeKey: string): StoredServedRoute | undefined;
}): ServedRoutePlan {
  const merged = new Map<string, { first: number; last: number; lastOk: number | null }>();
  for (const sighting of args.sightings) {
    const entry = merged.get(sighting.routeKey);
    const okAt = sighting.ok ? sighting.atMs : null;
    const priorOk = entry?.lastOk ?? null;
    merged.set(sighting.routeKey, {
      first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
      last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
      lastOk: priorOk === null ? okAt : okAt === null ? priorOk : Math.max(priorOk, okAt),
    });
  }
  let budget = historyKeyBudget(args.storedCount);
  let dropped = 0;
  const writes: ServedRouteWrite[] = [];
  for (const [routeKey, next] of merged) {
    const stored = args.getStored(routeKey);
    if (stored === undefined) {
      if (budget <= 0 || routeKey.length > MAX_HISTORY_KEY_CHARS) {
        dropped += 1;
        continue;
      }
      budget -= 1;
      writes.push({
        action: 'insert',
        routeKey,
        firstSeenAtMs: next.first,
        lastSeenAtMs: next.last,
        lastOkAtMs: next.lastOk,
      });
      continue;
    }
    const first = Math.min(stored.firstSeenAtMs, next.first);
    const refreshLast = isStale(stored.lastSeenAtMs, next.last);
    const refreshOk = next.lastOk !== null && isStale(stored.lastOkAtMs, next.lastOk);
    if (first === stored.firstSeenAtMs && !refreshLast && !refreshOk) continue;
    writes.push({
      action: 'update',
      routeKey,
      firstSeenAtMs: first,
      lastSeenAtMs: Math.max(stored.lastSeenAtMs, next.last),
      lastOkAtMs: refreshOk ? next.lastOk : stored.lastOkAtMs,
    });
  }
  return { writes, dropped };
}

export type StoredRefusalKey = {
  firstSeenAtMs: number;
  lastSeenAtMs: number;
};

export type RefusalKeyWrite = {
  action: 'insert' | 'update';
  refusalKey: string;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
};

export type RefusalKeyPlan = {
  writes: RefusalKeyWrite[];
  dropped: number;
};

/**
 * Aggregate one run's refusal-key sightings, then plan the rows to insert or update against
 * the stored history, under the same key length and budget bounds as served routes.
 */
export function planRefusalKeySightings(args: {
  sightings: readonly RefusalKeySighting[];
  storedCount: number;
  getStored(refusalKey: string): StoredRefusalKey | undefined;
}): RefusalKeyPlan {
  const merged = new Map<string, { first: number; last: number }>();
  for (const sighting of args.sightings) {
    const entry = merged.get(sighting.refusalKey);
    merged.set(sighting.refusalKey, {
      first: Math.min(entry?.first ?? sighting.atMs, sighting.atMs),
      last: Math.max(entry?.last ?? sighting.atMs, sighting.atMs),
    });
  }
  let budget = historyKeyBudget(args.storedCount);
  let dropped = 0;
  const writes: RefusalKeyWrite[] = [];
  for (const [refusalKey, next] of merged) {
    const stored = args.getStored(refusalKey);
    if (stored === undefined) {
      if (budget <= 0 || refusalKey.length > MAX_HISTORY_KEY_CHARS) {
        dropped += 1;
        continue;
      }
      budget -= 1;
      writes.push({
        action: 'insert',
        refusalKey,
        firstSeenAtMs: next.first,
        lastSeenAtMs: next.last,
      });
      continue;
    }
    const first = Math.min(stored.firstSeenAtMs, next.first);
    if (first === stored.firstSeenAtMs && !isStale(stored.lastSeenAtMs, next.last)) continue;
    writes.push({
      action: 'update',
      refusalKey,
      firstSeenAtMs: first,
      lastSeenAtMs: Math.max(stored.lastSeenAtMs, next.last),
    });
  }
  return { writes, dropped };
}

/** Validated on write as on read: a row the next load would reject is never stored. */
export function isValidEpisodeWrite(episode: StoredEpisodeRecord): boolean {
  return StoredSignalEpisodeSchema.safeParse({
    episode: episode.episode,
    finding: episode.finding,
    dispatchedOpen: episode.dispatchedOpen,
    ...(episode.baselineSeeded === true ? { baselineSeeded: true } : {}),
  }).success;
}

/** Rows last seen before this are past retention; cutoffs include the history refresh lag. */
export function closedEpisodeRetentionCutoffMs(nowMs: number): number {
  return nowMs - FLAP_WINDOW_MS;
}

export function servedRouteRetentionCutoffMs(nowMs: number): number {
  return nowMs - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS;
}

export function refusalKeyRetentionCutoffMs(nowMs: number): number {
  return nowMs - REFUSAL_KEY_RETENTION_MS - HISTORY_REFRESH_MS;
}
