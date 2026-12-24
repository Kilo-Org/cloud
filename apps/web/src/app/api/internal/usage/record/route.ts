import { authorizeUsageRecordRequest } from '@/lib/usage-record-auth';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import {
  saveUsageRelatedDataBatchLocally,
  saveUsageRelatedDataLocally,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import {
  USAGE_WRITER_OVERLOADED_ERROR,
  UsageRecordBatchRequestSchema,
  UsageRecordRequestSchema,
  type UsageRecordBatchResponse,
  type UsageRecordRequest,
  type UsageRecordResponse,
} from '@kilocode/usage-contracts';
import { queueWriterAdmission } from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';
import {
  createPhaseTimer,
  emitUsageRecordTiming,
  isDependencyUnavailableError,
  readPoolGauges,
  shouldEmitUsageRecordTiming,
  type UsageRecordTiming,
} from '@kilocode/web-shared/lib/ai-gateway/usage-record-diagnostics';

/**
 * Frankfurt-local sink for usage writes against the PostgreSQL primary.
 *
 * `writer_caller` comes from `x-usage-write-source`: `queue` (the usage-ingest
 * consumer), `region_handoff` (an SFO `kilocode-ai-gateway` handoff through
 * `recordUsageInPrimaryRegion`), or `unknown` when that header is missing or
 * any other value. Executing the write here collapses the row-lock hold on
 * `kilocode_users` / `organizations` / `organization_user_usage` from hundreds
 * of milliseconds to single-digit milliseconds. See `usage-record-client.ts`
 * for the `region_handoff` caller.
 *
 * This route only does the right thing on a deployment whose functions run in
 * Frankfurt. `APP_URL` points at `kilocode-app`, which is Frankfurt-only, and
 * whose rewrites do not divert `/api/internal/*`.
 */

// The usage transaction can legitimately block on a contended counter row up to
// the database `statement_timeout` ceiling of 120s. Allow more than that so a
// slow write is reported rather than silently truncated into a lost billing row.
export const maxDuration = 150;

const POOL_WAITING_SAMPLE_INTERVAL_MS = 100;
const QUEUE_ADMISSION_MAX_WAIT_MS = 250;
const DEPENDENCY_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

export async function POST(request: NextRequest): Promise<Response> {
  const unauthorized = await authorizeUsageRecordRequest(request, '/api/internal/usage/record');
  if (unauthorized) return unauthorized;

  // Phase timings, paired with the in-process pool gauges, are what identified that
  // pool acquisition rather than PostgreSQL or the event loop dominates this
  // endpoint's latency. Keep them: the same signal is how the effect of removing
  // the pre-check gets confirmed.
  const timer = createPhaseTimer();
  const poolBefore = readPoolGauges();
  let poolWaitingPeak = poolBefore.waiting;
  const samplePool = () => {
    const gauges = readPoolGauges();
    poolWaitingPeak = Math.max(poolWaitingPeak, gauges.waiting);
    return gauges;
  };
  const reportTiming = (usageId: string, outcome: UsageRecordTiming['outcome']) => {
    const totalMs = timer.totalMs();
    if (!shouldEmitUsageRecordTiming(totalMs)) return;
    try {
      emitUsageRecordTiming({
        usageId,
        outcome,
        totalMs,
        phases: timer.phases(),
        poolBefore,
        poolAfter: samplePool(),
        poolWaitingPeak,
      });
    } catch (error) {
      // Diagnostics must not turn a committed write into a retryable failure.
      console.warn('usage record timing emission failed', {
        usageId,
        outcome,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch (error) {
    // A body that cannot be read as JSON is a distinct failure from a valid-JSON
    // payload that fails schema validation. A body-read error message can quote the
    // request body or carry credentials, so only a bounded name/category is logged.
    console.error('usage record request body could not be read as JSON', {
      error_name: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  const logValidationFailure = (issues: readonly { path: PropertyKey[]; code: string }[]) =>
    console.error('usage record request failed validation', {
      issues: issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
  const isBatch =
    typeof rawBody === 'object' && rawBody !== null && Object.hasOwn(rawBody, 'records');
  let requests: UsageRecordRequest[];
  if (isBatch) {
    const parsed = UsageRecordBatchRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      timer.mark('validate');
      logValidationFailure(parsed.error.issues);
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    requests = parsed.data.records;
  } else {
    const parsed = UsageRecordRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      timer.mark('validate');
      // Deliberately a 400: the client must not retry a payload we cannot accept,
      // and a schema failure here means a lost billing row that needs a human.
      logValidationFailure(parsed.error.issues);
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    requests = [parsed.data];
  }
  timer.mark('validate');

  const core = requests[0].core;
  const source = request.headers.get('x-usage-write-source');
  const admission =
    source === 'queue'
      ? await queueWriterAdmission.acquire(source, core.id, {
          maxWaitMs: QUEUE_ADMISSION_MAX_WAIT_MS,
          signal: request.signal,
        })
      : null;
  if (admission && !admission.admitted) {
    return NextResponse.json(
      { error: USAGE_WRITER_OVERLOADED_ERROR, reason: admission.reason },
      { status: 429 }
    );
  }
  if (admission) timer.mark('admission');

  // Redelivery is handled inside the write, not by a lookup here.
  // Sample on an interval: waiting peaks during the write, not at its endpoints.
  const poolSampler = setInterval(samplePool, POOL_WAITING_SAMPLE_INTERVAL_MS);
  const observationContext = {
    entrypoint: 'writer_endpoint' as const,
    writer_caller:
      source === 'queue' || source === 'region_handoff'
        ? (source as 'queue' | 'region_handoff')
        : ('unknown' as const),
  };
  let result: Awaited<ReturnType<typeof saveUsageRelatedDataLocally>> | undefined;
  let batchOutcomes: Awaited<ReturnType<typeof saveUsageRelatedDataBatchLocally>> | undefined;
  try {
    if (isBatch) {
      batchOutcomes = await saveUsageRelatedDataBatchLocally(
        requests.map(each => ({
          ...each,
          bouncer_usage_event: each.bouncer_usage_event ?? null,
        })),
        observationContext
      );
    } else {
      const single = requests[0];
      result = await saveUsageRelatedDataLocally(
        single.core,
        single.metadata,
        single.prior_microdollar_usage,
        single.posthog_distinct_id,
        single.bouncer_usage_event ?? null,
        observationContext
      );
    }
  } catch (error) {
    if (isDependencyUnavailableError(error)) {
      timer.mark('write');
      reportTiming(core.id, 'unavailable');
      console.error('usage record write failed: dependency unavailable', {
        usageId: core.id,
        error_name: error instanceof Error ? error.name : typeof error,
      });
      return NextResponse.json(
        { error: 'TEMPORARILY_UNAVAILABLE' },
        {
          status: 503,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(DEPENDENCY_UNAVAILABLE_RETRY_AFTER_SECONDS),
          },
        }
      );
    }
    throw error;
  } finally {
    clearInterval(poolSampler);
    // Keep the slot through actual completion, including awaited post-commit work.
    admission?.release();
  }
  timer.mark('write');

  if (batchOutcomes) {
    const response: UsageRecordBatchResponse = {
      results: batchOutcomes.map((outcome, index): UsageRecordResponse => {
        if (!outcome) return { status: 'not_recorded', result: null };
        if (outcome.wasRedelivery)
          return {
            status: 'duplicate',
            result: {
              usageId: outcome.usageId,
              createdAt: requests[index].core.created_at,
              newMicrodollarsUsed: outcome.newMicrodollarsUsed,
            },
          };
        return {
          status: 'recorded',
          result: {
            usageId: outcome.usageId,
            createdAt: requests[index].core.created_at,
            newMicrodollarsUsed: outcome.newMicrodollarsUsed,
          },
        };
      }),
    };
    reportTiming(
      core.id,
      response.results.some(item => item.status === 'recorded')
        ? 'recorded'
        : response.results.every(item => item.status === 'duplicate')
          ? 'duplicate'
          : 'not_recorded'
    );
    return NextResponse.json(response);
  }

  // `saveUsageRelatedDataLocally` swallows database errors and returns null,
  // matching the pre-existing local behaviour. Report it as a successful HTTP
  // exchange with a negative outcome. `not_recorded` is not a signal to write
  // locally, and the direct client does not retry it.
  //
  // Deliberately not an `unavailable` signal. That is what tells
  // `recordUsageInPrimaryRegion` to fall back to a local write, and
  // `insertUsageRecord` has already exhausted its retries against this primary.
  // The failure is reported from here via `captureException` in
  // `insertUsageRecord`.
  const response: UsageRecordResponse = result
    ? {
        // A recovered identity confirms the earlier commit, not its post-commit work.
        status: result.wasRedelivery ? 'duplicate' : 'recorded',
        result: {
          usageId: result.usageId,
          // `core.created_at` rather than the value the write returns: a fresh
          // insert reports `RETURNING created_at`, which PostgreSQL renders as
          // "2026-04-29 01:16:12.945+00" and which is not strict ISO 8601. It is
          // the same instant, because that column was inserted from this value.
          createdAt: core.created_at,
          newMicrodollarsUsed: result.newMicrodollarsUsed,
        },
      }
    : { status: 'not_recorded', result: null };

  reportTiming(core.id, response.status);
  return NextResponse.json(response);
}
