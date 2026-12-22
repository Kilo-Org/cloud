/**
 * The signal state shapes and retention constants shared by the Durable
 * Object store (`SignalStateDO`), the scheduled tick and the offline replay
 * harness. This module imports no `cloudflare:` runtime, so Node tooling
 * (the replay script and its tests) can load the tick's evaluation code;
 * `SignalStateDO` re-exports everything here for its existing importers.
 */
import type { StoredSignalEpisode } from './runner';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Zero-success compares with 2xx responses of the prior 7 days. */
export const SERVED_ROUTE_RETENTION_MS = 7 * DAY_MS;
/** New-refusal compares with refusals of the prior 14 days. */
export const REFUSAL_KEY_RETENTION_MS = 14 * DAY_MS;
/**
 * A history timestamp is rewritten only once it is this stale: bounds per-run row writes. A
 * stored timestamp can lag the latest sighting by this much, so every retention cutoff adds it.
 */
export const HISTORY_REFRESH_MS = 60 * 60 * 1000;

export type StoredEpisodeRecord = StoredSignalEpisode & { fingerprint: string };
export type ServedRouteRecord = {
  routeKey: string;
  firstSeenAtMs: number;
  lastOkAtMs: number | null;
};
export type RefusalKeyRecord = { refusalKey: string; firstSeenAtMs: number };
export type DeploymentRecord = {
  project: string;
  deploymentId: string;
  startedAtMs: number | null;
  priorDeploymentId: string | null;
};
export type SignalBaselineRecord = {
  startedAtMs: number;
  backfilledFromMs: number;
  backfillFailures: number;
  /** Start of the last UTC hour whose invariant check completed; null until one does. */
  lastInvariantCompletedHourMs: number | null;
};

export type SignalStateSnapshot = {
  baseline: SignalBaselineRecord | null;
  episodes: StoredEpisodeRecord[];
  servedRoutes: ServedRouteRecord[];
  refusalKeys: RefusalKeyRecord[];
  deployments: DeploymentRecord[];
};

export type ServedRouteSighting = { routeKey: string; atMs: number; ok: boolean };
export type RefusalKeySighting = { refusalKey: string; atMs: number };
