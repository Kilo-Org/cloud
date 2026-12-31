import { NextResponse } from 'next/server';

import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { cleanAbandonedKFactoryContent } from '@/lib/kfactory/content';
import type { KFactoryDatabase, KFactorySafeErrorFields } from '@/lib/kfactory/database';
import { kfactorySafeErrorFields } from '@/lib/kfactory/database';
import { cleanAbandonedKFactoryInstructions } from '@/lib/kfactory/instructions';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';

export const maxDuration = 300;

const MAX_BATCHES_PER_KIND = 10;
const WORK_BUDGET_MS = 120_000;

const JOB_NAME = 'web.reap_abandoned_kfactory_uploads';
const CLEANUP_BATCH_SIZE = 25;

type CleanupRunner = (db: KFactoryDatabase, store: KFactoryBlobStore) => Promise<number>;

type KindCleanupResult = {
  deleted: number;
  hasMore: boolean;
  failure?: KFactorySafeErrorFields;
};

async function runKindCleanup(
  cleanup: CleanupRunner,
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  deadline: number
): Promise<KindCleanupResult> {
  let deleted = 0;
  let lastBatchFull = false;
  let stoppedByDeadline = false;

  try {
    for (let batch = 0; batch < MAX_BATCHES_PER_KIND; batch++) {
      if (Date.now() >= deadline) {
        stoppedByDeadline = true;
        break;
      }
      const count = await cleanup(db, store);
      deleted += count;
      lastBatchFull = count >= CLEANUP_BATCH_SIZE;
      if (!lastBatchFull) break;
    }
  } catch (error) {
    return {
      deleted,
      // A batch that throws did not finish, so there may be more rows to clean up.
      hasMore: true,
      failure: kfactorySafeErrorFields(error),
    };
  }

  return { deleted, hasMore: lastBatchFull || stoppedByDeadline };
}

function sanitizedFailureError(fields: KFactorySafeErrorFields): Error {
  const error = new Error('KFactory abandoned upload cleanup failed');
  error.name = fields.errorName;
  return error;
}

function failureMetadata(
  fields: KFactorySafeErrorFields,
  counts?: {
    deletedContentCount: number;
    deletedInstructionCount: number;
    hasMore: boolean;
  }
) {
  return {
    ...(counts
      ? {
          deleted_content_count: counts.deletedContentCount,
          deleted_instruction_count: counts.deletedInstructionCount,
          has_more: counts.hasMore,
        }
      : {}),
    error_name: fields.errorName,
    error_code: fields.code,
    timeout_kind: fields.timeoutKind,
  };
}

function skippedResponse() {
  return NextResponse.json({
    success: true,
    skipped: true,
    deletedContentCount: 0,
    deletedInstructionCount: 0,
    contentHasMore: false,
    instructionsHasMore: false,
    hasMore: false,
    timestamp: new Date().toISOString(),
  });
}

function failureResponse() {
  return NextResponse.json(
    { success: false, error: 'Abandoned KFactory upload cleanup failed' },
    { status: 500 }
  );
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    logCronAuthorizationRefusal(request, refusal, 'reap-abandoned-kfactory-uploads');
    return refusal;
  }

  const run = createScheduledJobRun({
    jobName: JOB_NAME,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  if (!kfactoryEnabled()) {
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, { skipped: true }));
    return skippedResponse();
  }

  const deadline = run.startedAt + WORK_BUDGET_MS;

  try {
    const summary = await withKFactoryDatabase(async db => {
      const store = await kfactoryBlobStore();
      const content = await runKindCleanup(cleanAbandonedKFactoryContent, db, store, deadline);
      const instructions = await runKindCleanup(
        cleanAbandonedKFactoryInstructions,
        db,
        store,
        deadline
      );
      const failures = [content.failure, instructions.failure].filter(
        (failure): failure is KFactorySafeErrorFields => failure !== undefined
      );
      return {
        deletedContentCount: content.deleted,
        deletedInstructionCount: instructions.deleted,
        contentHasMore: content.hasMore,
        instructionsHasMore: instructions.hasMore,
        hasMore: content.hasMore || instructions.hasMore,
        failures,
      };
    });

    if (summary.failures.length > 0) {
      for (const failure of summary.failures) {
        console.error('KFactory abandoned upload cleanup failed', failure);
      }
      const firstFailure = summary.failures[0];
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent({
          context: run,
          jobName: run.jobName,
          environment: run.environment,
          metadata: failureMetadata(firstFailure, summary),
          error: sanitizedFailureError(firstFailure),
        })
      );
      return failureResponse();
    }

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_content_count: summary.deletedContentCount,
        deleted_instruction_count: summary.deletedInstructionCount,
        has_more: summary.hasMore,
      })
    );

    return NextResponse.json({
      success: true,
      skipped: false,
      deletedContentCount: summary.deletedContentCount,
      deletedInstructionCount: summary.deletedInstructionCount,
      contentHasMore: summary.contentHasMore,
      instructionsHasMore: summary.instructionsHasMore,
      hasMore: summary.hasMore,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const failure = kfactorySafeErrorFields(error);
    console.error('KFactory abandoned upload cleanup failed', failure);
    emitScheduledJobEvent(
      buildScheduledJobFailureEvent({
        context: run,
        jobName: run.jobName,
        environment: run.environment,
        metadata: failureMetadata(failure),
        error: sanitizedFailureError(failure),
      })
    );
    return failureResponse();
  }
}
