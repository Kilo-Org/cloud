import { taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { authorizeUsageRecordRequest } from '@/lib/usage-record-auth';
import { describeDatabaseError } from '@kilocode/web-shared/lib/ai-gateway/usage-record-diagnostics';
import { taggedWriterAdmission } from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';
import {
  recordEnkryptUsageBatchLocally,
  recordEnkryptUsageLocally,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import {
  ENKRYPT_USAGE_WRITE_PATH,
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  USAGE_WRITER_OVERLOADED_ERROR,
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageWriteSchema,
  type EnkryptUsageBatchWriteResponse,
  type EnkryptUsageWrite,
  type EnkryptUsageWriteResponse,
} from '@kilocode/usage-contracts';

/** Receives `recordEnkryptUsageInPrimaryRegion` handoffs; must run next to the PostgreSQL primary. */
export const preferredRegion = 'fra1';

/** Above the database `statement_timeout` of 120s, so a slow write completes rather than being cut off. */
export const maxDuration = 150;

const QUEUE_ADMISSION_MAX_WAIT_MS = 250;

export async function POST(request: NextRequest): Promise<Response> {
  const unauthorized = await authorizeUsageRecordRequest(request, ENKRYPT_USAGE_WRITE_PATH);
  if (unauthorized) return unauthorized;

  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    // A JSON SyntaxError message quotes the request body, which must not be logged.
    console.error('[enkrypt-guardrail] usage handoff request body could not be read as JSON', {
      error_name: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  const isBatch = typeof body === 'object' && body !== null && Object.hasOwn(body, 'records');
  const logValidationFailure = (issues: readonly { path: PropertyKey[]; code: string }[]) =>
    console.error('[enkrypt-guardrail] usage handoff request failed validation', {
      issues: issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
  let records: EnkryptUsageWrite[];
  let batch: boolean;
  if (isBatch) {
    const parsed = EnkryptUsageBatchWriteSchema.safeParse(body);
    if (!parsed.success) {
      logValidationFailure(parsed.error.issues);
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    records = parsed.data.records;
    batch = true;
  } else {
    const parsed = EnkryptUsageWriteSchema.safeParse(body);
    if (!parsed.success) {
      logValidationFailure(parsed.error.issues);
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    records = [parsed.data];
    batch = false;
  }
  const usageId = records[0].id;

  const admission =
    request.headers.get(USAGE_WRITE_SOURCE_HEADER) === USAGE_WRITE_SOURCES.QUEUE
      ? await taggedWriterAdmission.acquire(USAGE_WRITE_SOURCES.QUEUE, usageId, {
          maxWaitMs: QUEUE_ADMISSION_MAX_WAIT_MS,
          signal: request.signal,
        })
      : null;
  if (admission && !admission.admitted) {
    return NextResponse.json(
      { error: USAGE_WRITER_OVERLOADED_ERROR, reason: admission.reason },
      {
        status: 429,
        headers: admission.classOnly ? { [USAGE_CLASS_LIMIT_HEADER]: 'non_llm' } : undefined,
      }
    );
  }

  try {
    if (batch) {
      const statuses = await recordEnkryptUsageBatchLocally(
        records,
        admission ? taggedWriterDb : undefined
      );
      return NextResponse.json({
        results: records.map((record, index) => ({
          status: statuses[index],
          usageId: record.id,
        })),
      } satisfies EnkryptUsageBatchWriteResponse);
    }
    const status = await recordEnkryptUsageLocally(
      records[0],
      admission ? taggedWriterDb : undefined
    );
    return NextResponse.json({ status, usageId } satisfies EnkryptUsageWriteResponse);
  } catch (error) {
    console.error('[enkrypt-guardrail] failed to record usage in the primary region', {
      usage_id: usageId,
      ...(batch ? { record_count: records.length } : {}),
      error: describeDatabaseError(error),
    });
    return NextResponse.json({ error: 'Usage write failed' }, { status: 500 });
  } finally {
    admission?.release();
  }
}
