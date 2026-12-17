import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { captureException } from '@sentry/nextjs';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  dropExpiredWebhookEventPartitions,
  ensureWebhookEventObservationIndexes,
  isTransientPartitionError,
  provisionWebhookEventPartitions,
  pruneExpiredWebhookEventSignatures,
} from '@/lib/integrations/db/webhook-event-partitions';

export const maxDuration = 300;

/**
 * `blocking` issues need an operator. A lock or statement timeout, or a detach
 * still pending from another run, clears on a later run days before any insert
 * could need the partition, so it is only a warning.
 */
type MaintenanceIssue = { step: string; name: string; error: unknown; blocking: boolean };

function describeIssue({ step, name, error }: MaintenanceIssue): string {
  return `${step} ${name}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Keeps `webhook_events_v2` writable and within retention. Never throws: each
 * step is isolated so a failure in one cannot stop the coming days' partitions
 * from being created.
 */
async function maintainPartitions() {
  const issues: MaintenanceIssue[] = [];
  const isolate = async <T>(step: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (error) {
      issues.push({ step, name: 'all', error, blocking: !isTransientPartitionError(error) });
      return null;
    }
  };

  const provisioning = await isolate('provision', () => provisionWebhookEventPartitions(db));
  const retention = await isolate('drop', () => dropExpiredWebhookEventPartitions(db));
  const signatures = await isolate('prune', () => pruneExpiredWebhookEventSignatures(db));
  const observationIndexes = await isolate('index', () => ensureWebhookEventObservationIndexes(db));

  for (const { name, error } of provisioning?.errors ?? []) {
    issues.push({ step: 'provision', name, error, blocking: !isTransientPartitionError(error) });
  }
  for (const { name, error } of retention?.errors ?? []) {
    issues.push({ step: 'drop', name, error, blocking: !isTransientPartitionError(error) });
  }
  for (const { name, error } of observationIndexes?.errors ?? []) {
    issues.push({ step: 'index', name, error, blocking: !isTransientPartitionError(error) });
  }
  // Inserts for today or tomorrow fail without these, however transient the cause.
  for (const name of provisioning?.missingSoon ?? []) {
    issues.push({
      step: 'provision',
      name,
      error: new Error('partition for today or tomorrow is missing'),
      blocking: true,
    });
  }

  return { provisioning, retention, signatures, observationIndexes, issues };
}

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_webhook_events',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  const maintenance = await maintainPartitions();
  const blockingIssues = maintenance.issues.filter(issue => issue.blocking);
  for (const issue of maintenance.issues) {
    if (issue.blocking) {
      captureException(issue.error, {
        tags: { source: 'cleanup-webhook-events', step: issue.step, partition: issue.name },
      });
    } else {
      console.warn(
        '[cleanup-webhook-events] transient partition maintenance issue',
        describeIssue(issue)
      );
    }
  }

  const summary = {
    partitionsCreated: maintenance.provisioning?.created ?? [],
    partitionsDropped: maintenance.retention?.dropped ?? [],
    partitionsFinalized: maintenance.retention?.finalized ?? [],
    partitionErrors: blockingIssues.map(describeIssue),
    partitionWarnings: maintenance.issues.filter(issue => !issue.blocking).map(describeIssue),
    observationIndexesCreated: maintenance.observationIndexes?.created ?? [],
    observationIndexesRepaired: maintenance.observationIndexes?.repaired ?? [],
    observationIndexesHasMore: maintenance.observationIndexes?.hasMore ?? false,
    signaturesDeleted: maintenance.signatures?.deletedCount ?? 0,
    signaturesHasMore: maintenance.signatures?.hasMore ?? false,
    timestamp: new Date().toISOString(),
  };

  if (blockingIssues.length > 0) {
    emitScheduledJobEvent(
      buildScheduledJobFailureEvent(
        run,
        new Error(
          `webhook_events_v2 partition maintenance failed: ${summary.partitionErrors.join('; ')}`
        )
      )
    );
    return NextResponse.json(summary, { status: 500 });
  }

  emitScheduledJobEvent(
    buildScheduledJobSuccessEvent(run, {
      created_partition_count: summary.partitionsCreated.length,
      dropped_partition_count: summary.partitionsDropped.length,
      partition_warning_count: summary.partitionWarnings.length,
      observation_index_created_count: summary.observationIndexesCreated.length,
      observation_index_repaired_count: summary.observationIndexesRepaired.length,
      deleted_signature_count: summary.signaturesDeleted,
      signatures_has_more: summary.signaturesHasMore,
    })
  );

  return NextResponse.json(summary);
}
