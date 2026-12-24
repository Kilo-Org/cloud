import { taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  EXA_USAGE_WRITE_PATH,
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_WRITER_OVERLOADED_ERROR,
  ExaUsageBatchWriteResponseSchema,
  ExaUsageBatchWriteSchema,
  ExaUsageRecordSchema,
  ExaUsageWriteResponseSchema,
  type ExaUsageBatchWriteResponse,
  type ExaUsageRecord,
} from '@kilocode/usage-contracts';
import { authorizeUsageRecordRequest } from '@/lib/usage-record-auth';
import { recordExaUsage, recordExaUsageBatch } from '@/lib/exa-usage';
import { describeDatabaseError } from '@kilocode/web-shared/lib/ai-gateway/usage-record-diagnostics';
import { taggedWriterAdmission } from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';

/** Writes against the PostgreSQL primary, so it must run next to it. */
export const preferredRegion = 'fra1';

/** Above the database `statement_timeout` of 120s, so a slow write completes rather than being cut off. */
export const maxDuration = 150;

const QUEUE_ADMISSION_MAX_WAIT_MS = 250;

function describeBodyReadError(error: unknown) {
  // A JSON SyntaxError message quotes the request body, which must not be logged.
  if (error instanceof SyntaxError) return { error_name: error.name };
  if (error instanceof Error) return { error_name: error.name, error_message: error.message };
  return { error_name: typeof error };
}

export async function POST(request: NextRequest): Promise<Response> {
  const unauthorized = await authorizeUsageRecordRequest(request, EXA_USAGE_WRITE_PATH);
  if (unauthorized) return unauthorized;

  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    console.error(
      '[exa-usage] usage record request body could not be read as JSON',
      describeBodyReadError(error)
    );
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  const logValidationFailure = (issues: readonly { path: PropertyKey[]; code: string }[]) =>
    console.error('[exa-usage] usage record request failed validation', {
      issues: issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
  const isBatch = typeof body === 'object' && body !== null && Object.hasOwn(body, 'records');
  let records: ExaUsageRecord[];
  if (isBatch) {
    const parsed = ExaUsageBatchWriteSchema.safeParse(body);
    if (!parsed.success) {
      logValidationFailure(parsed.error.issues);
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    records = parsed.data.records;
  } else {
    const parsed = ExaUsageRecordSchema.safeParse(body);
    if (!parsed.success) {
      logValidationFailure(parsed.error.issues);
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    records = [parsed.data];
  }
  const record = records[0];

  const admission =
    request.headers.get('x-usage-write-source') === 'queue'
      ? await taggedWriterAdmission.acquire('queue', record.id, {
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
    const options = admission ? { fromDb: taggedWriterDb } : undefined;
    if (isBatch) {
      const statuses = await recordExaUsageBatch(records, options);
      return NextResponse.json(
        ExaUsageBatchWriteResponseSchema.parse({
          results: records.map((each, index) => ({
            status: statuses[index],
            usageId: each.id,
          })),
        }) satisfies ExaUsageBatchWriteResponse
      );
    }
    const status = await recordExaUsage(record, options);
    return NextResponse.json(ExaUsageWriteResponseSchema.parse({ status, usageId: record.id }));
  } catch (error) {
    console.error('[exa-usage] failed to record usage in the primary region', {
      usage_id: record.id,
      ...(isBatch ? { record_count: records.length } : {}),
      error: describeDatabaseError(error),
    });
    return NextResponse.json({ error: 'Usage write failed' }, { status: 500 });
  } finally {
    admission?.release();
  }
}
