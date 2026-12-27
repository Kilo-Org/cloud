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
export type RefusalBaselineRecord = {
  startedAtMs: number;
  backfilledFromMs: number;
  backfillFailures: number;
};

export type SignalBaselineRecord = RefusalBaselineRecord & {
  /** Start of the last UTC hour whose invariant check completed; null until one does. */
  lastInvariantCompletedHourMs: number | null;
};

export const PRIMARY_REFUSAL_SOURCE_ID = 'vercel' as const;
/** The refusal telemetry sources, each with its own baseline and backfill progress. */
export const REFUSAL_SOURCE_IDS = [
  PRIMARY_REFUSAL_SOURCE_ID,
  'kilo_audit',
  'vercel_events',
  'cloudflare_logpush',
  'cloudflare_workers_uts',
] as const;
export type RefusalSourceId = (typeof REFUSAL_SOURCE_IDS)[number];
export const EXTRA_REFUSAL_SOURCE_IDS = REFUSAL_SOURCE_IDS.filter(
  (source): source is Exclude<RefusalSourceId, typeof PRIMARY_REFUSAL_SOURCE_ID> =>
    source !== PRIMARY_REFUSAL_SOURCE_ID
);
export type ExtraRefusalSourceId = (typeof EXTRA_REFUSAL_SOURCE_IDS)[number];
/**
 * Fixed `signal_baseline` row ids: row 1 stays `vercel` (no migration), the
 * additional sources slot into rows 2-5.
 */
export const REFUSAL_SOURCE_BASELINE_ROW_IDS: Readonly<Record<RefusalSourceId, number>> = {
  [PRIMARY_REFUSAL_SOURCE_ID]: 1,
  kilo_audit: 2,
  vercel_events: 3,
  cloudflare_logpush: 4,
  cloudflare_workers_uts: 5,
};

export type SignalStateSnapshot = {
  baseline: SignalBaselineRecord | null;
  /** Per-source baselines for the additional refusal sources; `vercel` is `baseline`. */
  sourceBaselines?: Partial<Record<RefusalSourceId, RefusalBaselineRecord>>;
  episodes: StoredEpisodeRecord[];
  servedRoutes: ServedRouteRecord[];
  refusalKeys: RefusalKeyRecord[];
  deployments: DeploymentRecord[];
};

export type ServedRouteSighting = { routeKey: string; atMs: number; ok: boolean };
export type RefusalKeySighting = { refusalKey: string; atMs: number };
