import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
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
  isTransientPartitionError,
  listWebhookEventPartitions,
  provisionWebhookEventPartitions,
  pruneExpiredWebhookEventSignatures,
  reconcileWebhookEventPartitionIndexes,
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

type StepOutcome<T> = { value: T | null; issue: MaintenanceIssue | null };

async function isolateStep<T>(step: string, run: () => Promise<T>): Promise<StepOutcome<T>> {
  try {
    return { value: await run(), issue: null };
  } catch (error) {
    return {
      value: null,
      issue: { step, name: 'all', error, blocking: !isTransientPartitionError(error) },
    };
  }
}

/**
 * Keeps `webhook_events_v2` writable and within retention. Never throws: each
 * step is isolated so a failure in one cannot stop the coming days' partitions
 * from being created.
 */
async function maintainPartitions() {
  const pruneOutcome = isolateStep('prune', () => pruneExpiredWebhookEventSignatures(db));
  const lifecycleOutcome = (async () => {
    const snapshot = await isolateStep('provision', () => listWebhookEventPartitions(db));
    const existingPartitions = snapshot.value ?? undefined;
    const provisioning = snapshot.issue
      ? { value: null, issue: snapshot.issue }
      : await isolateStep('provision', () =>
          provisionWebhookEventPartitions(db, new Date(), existingPartitions)
        );
    const retention = await isolateStep('drop', () =>
      dropExpiredWebhookEventPartitions(db, new Date(), existingPartitions)
    );
    const indexes = snapshot.issue
      ? { value: null, issue: null }
      : await isolateStep('index', () =>
          reconcileWebhookEventPartitionIndexes(
            db,
            new Date(),
            existingPartitions === undefined
              ? undefined
              : [
                  ...existingPartitions,
                  ...(provisioning.value?.created ?? []).map(name => ({
                    name,
                    state: 'attached' as const,
                  })),
                ]
          )
        );
    return { provisioning, retention, indexes };
  })();

  const [prune, lifecycle] = await Promise.all([pruneOutcome, lifecycleOutcome]);
  const { provisioning, retention, indexes } = lifecycle;

  const issues: MaintenanceIssue[] = [];
  for (const outcome of [provisioning, retention, indexes, prune]) {
    if (outcome.issue) issues.push(outcome.issue);
  }
  for (const { name, error } of provisioning.value?.errors ?? []) {
    issues.push({ step: 'provision', name, error, blocking: !isTransientPartitionError(error) });
  }
  for (const { name, error } of retention.value?.errors ?? []) {
    issues.push({ step: 'drop', name, error, blocking: !isTransientPartitionError(error) });
  }
  for (const { name, error } of indexes.value?.errors ?? []) {
    issues.push({ step: 'index', name, error, blocking: !isTransientPartitionError(error) });
  }
  // Inserts for today or tomorrow fail without these, however transient the cause.
  for (const name of provisioning.value?.missingSoon ?? []) {
    issues.push({
      step: 'provision',
      name,
      error: new Error('partition for today or tomorrow is missing'),
      blocking: true,
    });
  }

  return {
    provisioning: provisioning.value,
    retention: retention.value,
    indexes: indexes.value,
    signatures: prune.value,
    issues,
  };
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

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
    partitionIndexesCreated: maintenance.indexes?.created ?? [],
    partitionIndexesRebuilt: maintenance.indexes?.rebuilt ?? [],
    partitionErrors: blockingIssues.map(describeIssue),
    partitionWarnings: maintenance.issues.filter(issue => !issue.blocking).map(describeIssue),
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
      created_partition_index_count: summary.partitionIndexesCreated.length,
      rebuilt_partition_index_count: summary.partitionIndexesRebuilt.length,
      partition_warning_count: summary.partitionWarnings.length,
      deleted_signature_count: summary.signaturesDeleted,
      signatures_has_more: summary.signaturesHasMore,
    })
  );

  return NextResponse.json(summary);
}
