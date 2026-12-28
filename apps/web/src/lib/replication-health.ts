import { createDrizzleClient, type DrizzleClient, type pg } from '@kilocode/db/client';
import { sql, type SQL } from 'drizzle-orm';

import { getPostgresErrorCode } from '@/lib/db-errors';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  KNOWN_READ_REPLICA_COUNT,
  readReplicaInventoryFromSecrets,
  type ReadReplicaInventory,
} from '@kilocode/web-shared/lib/read-replicas';

/**
 * Replication health for the primary's read replicas and logical (Snowflake)
 * consumers.
 *
 * Why not just `pg_stat_replication`? That view only lists *currently connected*
 * walsenders. A read replica whose walreceiver has died (e.g. it fell behind and
 * the primary recycled the WAL it needed) simply has no row there, so it is
 * invisible — which is exactly the failure we most want to catch. Logical slots
 * disappear from that view the same way once their consumer disconnects.
 *
 * So the authoritative per-replica signal is measured *on each replica* via
 * `pg_last_xact_replay_timestamp()`, and slot health is read from
 * `pg_replication_slots` on the primary (which persists even when the consumer
 * is gone). `pg_stat_replication` is still reported, but only as "who is
 * streaming right now".
 */

/** A replica to probe, from the shared read replica inventory. */
export type ReplicaTarget = {
  name: string;
  url: string;
};

/**
 * A healthy read replica trails the primary by well under a second. Anything
 * past this threshold is treated as an alertable lag (the stuck US-west replica
 * sat days behind before this was noticed).
 */
export const REPLICA_LAG_ALERT_SECONDS = 300;

/**
 * `pg_replication_slots.wal_status` values that mean the slot is at, or past,
 * the point of losing WAL it still needs. 'lost' is unrecoverable; 'unreserved'
 * is imminent. 'reserved' and 'extended' are both still safe.
 */
const AT_RISK_WAL_STATUSES = new Set(['unreserved', 'lost']);

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Snowflake replication is temporarily disabled. Keep collecting and logging
 * its slot state, but do not fail the health check until replication is enabled
 * again. Its Openflow connector uses a separate, unprefixed slot name.
 */
export function isReplicationSlotMonitored(slotName: string): boolean {
  return !slotName.startsWith('snowflake_') && slotName !== 'openflow_replication_slot';
}

/**
 * Connection config for a single probe.
 *
 * IMPORTANT: do not set `statement_timeout` here. node-postgres transmits
 * `statement_timeout` in the Postgres startup packet (pg `getStartupConf`), and
 * Supabase's Supavisor pooler — which the POSTGRES_REPLICA_* URLs connect
 * through — rejects connections that carry it, so the probe would never
 * establish a session (it silently failed on every EU replica this way). Bound
 * the probe with the client-side `query_timeout` and `connectionTimeoutMillis`
 * instead, matching the app's own replica pool in lib/drizzle.ts.
 */
export const PROBE_POOL_CONFIG = {
  max: 1,
  application_name: 'kilocode-web-replication-health',
  connectionTimeoutMillis: PROBE_TIMEOUT_MS,
  query_timeout: PROBE_TIMEOUT_MS,
} satisfies Partial<pg.PoolConfig>;

export type ReplicaHealthStatus = 'ok' | 'lagging' | 'not_in_recovery' | 'unreachable';

type ReplicaProbeRow = {
  in_recovery: boolean;
  replica_sampled_at: string;
  // Decimal counters for rate calculations across cron runs, without parsing hex LSNs.
  replay_position_bytes: string | null;
  receive_position_bytes: string | null;
  replay_lsn: string | null;
  /**
   * How far the WAL *receiver* has got, versus `replay_lsn` (how far replay has
   * got). Together these split lag into its two possible causes: a large
   * `receive_replay_gap_bytes` means the WAL arrived and replay is the
   * bottleneck, while a gap near zero alongside a high `replay_delay_seconds`
   * means the WAL has not arrived yet, i.e. the bottleneck is transport.
   *
   * Compare across samples, never in isolation. `pg_last_wal_receive_lsn()` is
   * null only while streaming has not started in the current recovery session;
   * a walreceiver that *dies* does not null it, it freezes it at the last LSN
   * received. So the dead-walreceiver failure this module exists to catch shows
   * up as a large and roughly constant gap — which in any single sample is
   * indistinguishable from a slow replay. A `receive_lsn` that does not advance
   * between samples is the signature.
   *
   * A negative gap is legitimate: a replica recovering from the WAL archive
   * replays past the position streaming reached.
   *
   * Both fields come from one snapshot of the LSN functions, so they are always
   * consistent with each other and with `replay_lsn` (see `probeReplica`).
   */
  receive_lsn: string | null;
  receive_replay_gap_bytes: string | null;
  last_xact_replay_timestamp: string | null;
  replay_delay_seconds: number | null;
};

export type ReplicaHealth = {
  [K in keyof ReplicaProbeRow]: ReplicaProbeRow[K] | null;
} & {
  name: string;
  status: ReplicaHealthStatus;
  error: string | null;
};

/**
 * Currently-connected walsender, as seen on the primary.
 *
 * The three read replicas all connect with `application_name = 'main'`, so
 * `client_addr` is the only way to tell them apart.
 *
 * `write`/`flush`/`replay` are reported separately for the same reason the
 * replica probe reports receive and replay separately: write and flush lag
 * cover getting the WAL to the standby's disk, replay lag covers applying it.
 * A spike in all three points at the link; a spike in replay alone points at
 * the standby.
 */
export type WalSender = {
  application_name: string | null;
  client_addr: string | null;
  state: string | null;
  sync_state: string | null;
  stats_visible: boolean;
  sent_lag_bytes: string | null;
  flush_lag_bytes: string | null;
  replay_lag_bytes: string | null;
  write_lag_seconds: number | null;
  flush_lag_seconds: number | null;
  replay_lag_seconds: number | null;
};

export type ReplicationSlot = {
  slot_name: string;
  slot_type: string | null;
  active: boolean;
  wal_status: string | null;
  retained_wal_bytes: string;
  at_risk: boolean;
};

export type ReplicationHealthReport = {
  healthy: boolean;
  timestamp: string;
  replicas: ReplicaHealth[];
  walSenders: WalSender[];
  slots: ReplicationSlot[];
  /** Replicas switched off through `POSTGRES_REPLICAS_DISABLED`; they are not probed. */
  disabledReplicas: string[];
  errors: string[];
};

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // drizzle wraps DB failures as `Error('Failed query: <sql>')` and attaches the
  // real driver error (e.g. the connection/pooler rejection) as `cause`. Prefer
  // that cause so alerts show why a probe failed instead of the SQL text.
  const cause = error.cause;
  if (cause instanceof Error && cause.message) return cause.message;
  return error.message;
}

/** Pure status derivation, split out so it can be unit-tested without a database. */
export function classifyReplicaRow(
  row: Pick<ReplicaProbeRow, 'in_recovery' | 'replay_delay_seconds'>
): ReplicaHealthStatus {
  if (!row.in_recovery) return 'not_in_recovery';
  if (row.replay_delay_seconds !== null && row.replay_delay_seconds > REPLICA_LAG_ALERT_SECONDS) {
    return 'lagging';
  }
  return 'ok';
}

type PrimaryWalSample = {
  sampled_at: string;
  flush_position_bytes: string;
  server_version_num: number;
};

/** Optional cron telemetry. A failed sample must not suppress replica probes or change health. */
async function readPrimarySample<T extends Record<string, unknown>>(
  phase: 'before' | 'after' | 'counters',
  query: SQL
) {
  try {
    const { rows } = await db.execute<T>(query);
    return rows[0] ?? null;
  } catch (error) {
    console.warn(
      JSON.stringify({
        type: 'db_replication_primary_sample_failed',
        phase,
        sqlstate: getPostgresErrorCode(error),
      })
    );
    return null;
  }
}

export function samplePrimaryWal(phase: 'before' | 'after'): Promise<PrimaryWalSample | null> {
  return readPrimarySample<PrimaryWalSample>(
    phase,
    sql`
      SELECT statement_timestamp()::text AS sampled_at,
        current_setting('server_version_num')::integer AS server_version_num,
        pg_wal_lsn_diff(pg_current_wal_flush_lsn(), '0/0')::text AS flush_position_bytes
    `
  );
}

type PrimaryWalCounters = {
  sampled_at: string;
  wal_records: string;
  wal_fpi: string;
  wal_bytes: string;
  wal_stats_reset: string | null;
  checkpoints_timed: string;
  checkpoints_requested: string;
  checkpoint_buffers_written: string;
  checkpoint_stats_reset: string | null;
};

/**
 * Read cumulative statistics once per cron run. Compare adjacent samples only within the
 * same reset epoch for each view. wal_fpi counts images, not their compressed byte size.
 * Keep this query separate so unavailable stats never invalidate the primary LSN samples.
 */
export function samplePrimaryWalCounters(
  serverVersion: number
): Promise<PrimaryWalCounters | null> {
  // PostgreSQL 17 moved checkpoint counters out of pg_stat_bgwriter. Select the relation
  // before parsing the SQL: a CASE expression still resolves both views on older servers.
  const checkpoints =
    serverVersion >= 170000
      ? sql`SELECT num_timed, num_requested, buffers_written, stats_reset
            FROM pg_catalog.pg_stat_checkpointer`
      : sql`SELECT checkpoints_timed AS num_timed, checkpoints_req AS num_requested,
              buffers_checkpoint AS buffers_written, stats_reset
            FROM pg_catalog.pg_stat_bgwriter`;
  return readPrimarySample<PrimaryWalCounters>(
    'counters',
    sql`
      SELECT statement_timestamp()::text AS sampled_at,
        w.wal_records::text, w.wal_fpi::text, w.wal_bytes::text,
        w.stats_reset::text AS wal_stats_reset,
        c.num_timed::text AS checkpoints_timed,
        c.num_requested::text AS checkpoints_requested,
        c.buffers_written::text AS checkpoint_buffers_written,
        c.stats_reset::text AS checkpoint_stats_reset
      FROM pg_catalog.pg_stat_wal w CROSS JOIN (${checkpoints}) c
    `
  );
}

/**
 * The primary keeps writing while the probes run. Subtract each replica position from both
 * ends of the sampling window to bound its backlog, rather than counting new writes as lag.
 * Only compare positions on a monotonic timeline. Keep the native signed receive/replay gap
 * separate: archive replay can advance beyond the last streaming receive position.
 */
export function replicaWalMetrics(
  replica: ReplicaHealth,
  before: PrimaryWalSample | null,
  after: PrimaryWalSample | null
) {
  function bounds(position: string | null) {
    if (!replica.in_recovery || !before || !after || position === null) return null;
    const start = BigInt(before.flush_position_bytes);
    const end = BigInt(after.flush_position_bytes);
    const observed = BigInt(position);
    if (end < start || observed > end) return null;
    return {
      min: (start > observed ? start - observed : BigInt(0)).toString(),
      max: (end - observed).toString(),
    };
  }

  const transport = bounds(replica.receive_position_bytes);
  const total = bounds(replica.replay_position_bytes);
  return {
    primary_sampled_at_before: before?.sampled_at ?? null,
    primary_sampled_at_after: after?.sampled_at ?? null,
    primary_flush_bytes_before: before?.flush_position_bytes ?? null,
    primary_flush_bytes_after: after?.flush_position_bytes ?? null,
    transport_lag_bytes_min: transport?.min ?? null,
    transport_lag_bytes_max: transport?.max ?? null,
    total_lag_bytes_min: total?.min ?? null,
    total_lag_bytes_max: total?.max ?? null,
  };
}

function unreachableReplica(name: string, error: string): ReplicaHealth {
  return {
    name,
    status: 'unreachable',
    in_recovery: null,
    replica_sampled_at: null,
    replay_position_bytes: null,
    receive_position_bytes: null,
    replay_lsn: null,
    receive_lsn: null,
    receive_replay_gap_bytes: null,
    last_xact_replay_timestamp: null,
    replay_delay_seconds: null,
    error,
  };
}

/**
 * Connect directly to a single replica and ask it how far behind it is. Never
 * throws: connection/timeout failures are reported as `status: 'unreachable'`,
 * which is itself the signal that the replica is down.
 */
export async function probeReplica(target: ReplicaTarget): Promise<ReplicaHealth> {
  // createDrizzleClient must stay inside the try: getDatabaseClientConfig runs
  // `new URL(connectionString)`, which throws synchronously on a malformed
  // POSTGRES_REPLICA_* value. Keeping it here preserves the "never throws"
  // contract and maps such failures to `status: 'unreachable'`.
  let client: DrizzleClient | undefined;

  try {
    client = createDrizzleClient({
      connectionString: target.url,
      poolConfig: PROBE_POOL_CONFIG,
    });

    // createDrizzleClient attaches the idle-client error listener; without it a probe
    // connection dropping would be an unhandled exception for the whole process.

    // Every one of these LSN functions is volatile and reads live shared memory,
    // so each call site is evaluated independently: calling them once per output
    // column would let `receive_replay_gap_bytes` disagree with the `receive_lsn`
    // and `replay_lsn` logged beside it, and could even report a negative gap
    // from replay advancing mid-row. Reading them once in a subquery and
    // deriving the outputs from those columns keeps the row self-consistent —
    // Postgres will not flatten a subquery whose target list is volatile, so the
    // values really are reused rather than re-read.
    const { rows } = await client.db.execute<ReplicaProbeRow>(sql`
      SELECT
        snapshot.in_recovery,
        statement_timestamp()::text AS replica_sampled_at,
        pg_wal_lsn_diff(snapshot.replay_lsn, '0/0')::text AS replay_position_bytes,
        pg_wal_lsn_diff(snapshot.receive_lsn, '0/0')::text AS receive_position_bytes,
        snapshot.replay_lsn::text AS replay_lsn,
        snapshot.receive_lsn::text AS receive_lsn,
        pg_wal_lsn_diff(snapshot.receive_lsn, snapshot.replay_lsn)::text
          AS receive_replay_gap_bytes,
        snapshot.last_xact_replay_timestamp::text AS last_xact_replay_timestamp,
        EXTRACT(EPOCH FROM (now() - snapshot.last_xact_replay_timestamp))::double precision
          AS replay_delay_seconds
      FROM (
        SELECT
          pg_is_in_recovery() AS in_recovery,
          pg_last_wal_replay_lsn() AS replay_lsn,
          pg_last_wal_receive_lsn() AS receive_lsn,
          pg_last_xact_replay_timestamp() AS last_xact_replay_timestamp
      ) AS snapshot
    `);

    const row = rows[0];
    if (!row) return unreachableReplica(target.name, 'probe returned no rows');
    return { ...row, name: target.name, status: classifyReplicaRow(row), error: null };
  } catch (error) {
    return unreachableReplica(target.name, errorMessage(error));
  } finally {
    await client?.pool.end().catch(() => {});
  }
}

async function getWalSenders(): Promise<WalSender[]> {
  const { rows } = await db.execute<WalSender>(sql`
    SELECT
      application_name,
      client_addr::text AS client_addr,
      state,
      sync_state,
      -- Restricted roles can see a sender row but not its state or LSNs. Null is not zero lag.
      state IS NOT NULL AS stats_visible,
      pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn)::text AS sent_lag_bytes,
      pg_wal_lsn_diff(pg_current_wal_lsn(), flush_lsn)::text AS flush_lag_bytes,
      pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::text AS replay_lag_bytes,
      EXTRACT(EPOCH FROM write_lag)::double precision AS write_lag_seconds,
      EXTRACT(EPOCH FROM flush_lag)::double precision AS flush_lag_seconds,
      EXTRACT(EPOCH FROM replay_lag)::double precision AS replay_lag_seconds
    FROM pg_stat_replication
    ORDER BY application_name, client_addr
  `);
  return rows;
}

type ReplicationSlotRow = Omit<ReplicationSlot, 'at_risk'>;

async function getReplicationSlots(): Promise<ReplicationSlot[]> {
  const { rows } = await db.execute<ReplicationSlotRow>(sql`
    SELECT
      slot_name,
      slot_type,
      active,
      wal_status,
      COALESCE(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn), 0)::text AS retained_wal_bytes
    FROM pg_replication_slots
    ORDER BY slot_name
  `);
  return rows.map(row => ({
    ...row,
    at_risk: AT_RISK_WAL_STATUSES.has(row.wal_status ?? ''),
  }));
}

/**
 * Collect the full replication picture: per-replica lag (probed on each
 * replica), connected walsenders, and slot health. Primary-side queries are
 * isolated so one failing component does not blank the whole report.
 *
 * `probe` and `inventory` are injectable for testing.
 */
export async function collectReplicationHealth(options?: {
  probe?: (target: ReplicaTarget) => Promise<ReplicaHealth>;
  inventory?: ReadReplicaInventory;
}): Promise<ReplicationHealthReport> {
  const errors: string[] = [];
  let inventory = options?.inventory;
  if (!inventory) {
    try {
      inventory = await readReplicaInventoryFromSecrets();
    } catch {
      // Like the primary-side queries below: a failed inventory read (an STS failure once the
      // replica names are enrolled) degrades the report instead of blanking it, and the
      // production count check below still flags the missing replicas.
      errors.push('read replica inventory could not be read');
      inventory = { enabled: [], disabled: [], unknownDisabled: [] };
    }
  }
  const targets = inventory.enabled;
  const probe = options?.probe ?? probeReplica;

  // A disable request that matches no replica leaves the intended replica serving reads.
  if (inventory.unknownDisabled.length > 0) {
    errors.push(
      `POSTGRES_REPLICAS_DISABLED names unknown replicas: ${inventory.unknownDisabled.join(', ')}`
    );
  }

  // Preview and dev deployments can legitimately run without replica URLs.
  if (process.env.VERCEL_ENV === 'production') {
    const expectedCount = KNOWN_READ_REPLICA_COUNT - inventory.disabled.length;
    if (expectedCount === 0) {
      errors.push(
        'POSTGRES_REPLICAS_DISABLED disables all read replicas; enable at least one in production'
      );
    } else if (targets.length < expectedCount) {
      errors.push(
        `expected ${expectedCount} read replicas but only ${targets.length} configured; ` +
          `check POSTGRES_REPLICA_* env vars`
      );
    }
  }

  const [replicas, walSenders, slots] = await Promise.all([
    // Isolate each probe: `probeReplica` is contracted not to throw, but a
    // custom/injected probe or an unexpected error must not reject the whole
    // report and blank the walsender and slot data below.
    Promise.all(
      targets.map(target =>
        probe(target).catch(error => unreachableReplica(target.name, errorMessage(error)))
      )
    ),
    getWalSenders().catch(error => {
      errors.push(`pg_stat_replication: ${errorMessage(error)}`);
      return [] as WalSender[];
    }),
    getReplicationSlots().catch(error => {
      errors.push(`pg_replication_slots: ${errorMessage(error)}`);
      return [] as ReplicationSlot[];
    }),
  ]);

  const healthy =
    errors.length === 0 &&
    replicas.every(replica => replica.status === 'ok') &&
    slots.every(slot => !isReplicationSlotMonitored(slot.slot_name) || !slot.at_risk);

  return {
    healthy,
    timestamp: new Date().toISOString(),
    replicas,
    walSenders,
    slots,
    disabledReplicas: inventory.disabled,
    errors,
  };
}
