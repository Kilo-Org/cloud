import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';

import {
  collectReplicationHealth,
  isReplicationSlotMonitored,
  replicaWalMetrics,
  samplePrimaryWal,
  samplePrimaryWalCounters,
} from '@/lib/replication-health';

/**
 * Emits replication health to Axiom (via the Vercel log drain) and alerts Sentry
 * when a replica is lagging/unreachable or a slot is at risk of losing WAL.
 *
 * This intentionally uses the replica-side SQL probe from `collectReplicationHealth`
 * rather than the Supabase Prometheus `physical_replication_lag_*` metric: that
 * metric has a documented history of returning no data, and — like the primary's
 * `pg_stat_replication` — cannot see a replica whose walreceiver has died. The
 * per-replica probe is the authoritative signal.
 *
 * Runs every minute (see `vercel.json`). The us-west replica loses ~1-3 minutes
 * of replay a few times a day; at the previous 5-minute cadence each episode was
 * caught by roughly a single sample, so its onset and duration were unmeasurable.
 */
export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  // Bracket only this cron's probes. Other callers use the health result for write backpressure.
  const before = await samplePrimaryWal('before');
  const report = await collectReplicationHealth();
  const after = await samplePrimaryWal('after');

  // Structured JSON → Vercel log drain → Axiom, one line per series.
  for (const replica of report.replicas) {
    console.log(
      JSON.stringify({
        type: 'db_replication_health',
        ...replica,
        ...replicaWalMetrics(replica, before, after),
        timestamp: report.timestamp,
      })
    );
  }
  if (report.disabledReplicas.length > 0) {
    console.log(
      JSON.stringify({
        type: 'db_replication_disabled_replicas',
        disabledReplicas: report.disabledReplicas,
        timestamp: report.timestamp,
      })
    );
  }
  // Sender timing is supplementary: the primary may mask it for the application's role.
  for (const walSender of report.walSenders) {
    console.log(
      JSON.stringify({
        type: 'db_replication_wal_sender',
        ...walSender,
        timestamp: report.timestamp,
      })
    );
  }
  for (const slot of report.slots) {
    console.log(
      JSON.stringify({ type: 'db_replication_slot', ...slot, timestamp: report.timestamp })
    );
  }

  const problems: string[] = [];
  for (const replica of report.replicas) {
    if (replica.status !== 'ok') {
      problems.push(
        `replica ${replica.name}: ${replica.status}` +
          (replica.replay_delay_seconds !== null
            ? ` (${Math.round(replica.replay_delay_seconds)}s behind)`
            : replica.error
              ? ` (${replica.error})`
              : '')
      );
    }
  }
  for (const slot of report.slots) {
    if (slot.at_risk && isReplicationSlotMonitored(slot.slot_name)) {
      problems.push(`slot ${slot.slot_name}: wal_status=${slot.wal_status}, active=${slot.active}`);
    }
  }
  // Each report error names its own source: a primary query, the replica inventory, or the
  // POSTGRES_REPLICAS_DISABLED list. Not all of them are primary failures, so add no prefix.
  problems.push(...report.errors);

  if (problems.length > 0) {
    console.error(JSON.stringify({ type: 'db_replication_health_alert', problems }));
    captureException(new Error(`Replication health degraded: ${problems.join('; ')}`));
  }

  // One cluster-wide series, joined to the replica events by the report timestamp.
  const primary = after ?? before;
  if (primary) {
    const counters = await samplePrimaryWalCounters(primary.server_version_num);
    if (counters) {
      console.log(
        JSON.stringify({
          type: 'db_replication_wal_counters',
          ...counters,
          timestamp: report.timestamp,
        })
      );
    }
  }

  return NextResponse.json({
    healthy: report.healthy,
    problems,
    replicas: report.replicas.length,
    disabledReplicas: report.disabledReplicas,
    slots: report.slots.length,
    timestamp: report.timestamp,
  });
}
