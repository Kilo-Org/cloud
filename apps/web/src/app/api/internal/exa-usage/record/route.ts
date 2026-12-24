import { taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  EXA_USAGE_WRITE_PATH,
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  USAGE_WRITER_OVERLOADED_ERROR,
  ExaUsageRecordSchema,
  ExaUsageWriteResponseSchema,
  type ExaUsageWriteResponse,
} from '@kilocode/usage-contracts';
import { authorizeUsageRecordRequest } from '@/lib/usage-record-auth';
import { recordExaUsage } from '@/lib/exa-usage';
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

  const parsed = ExaUsageRecordSchema.safeParse(body);
  if (!parsed.success) {
    console.error('[exa-usage] usage record request failed validation', {
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code })),
    });
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  const record = parsed.data;

  const admission =
    request.headers.get(USAGE_WRITE_SOURCE_HEADER) === USAGE_WRITE_SOURCES.QUEUE
      ? await taggedWriterAdmission.acquire(USAGE_WRITE_SOURCES.QUEUE, record.id, {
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

  let status: ExaUsageWriteResponse['status'];
  try {
    status = await recordExaUsage(record, admission ? { fromDb: taggedWriterDb } : undefined);
  } catch (error) {
    console.error('[exa-usage] failed to record usage in the primary region', {
      usage_id: record.id,
      error: describeDatabaseError(error),
    });
    return NextResponse.json({ error: 'Usage write failed' }, { status: 500 });
  } finally {
    admission?.release();
  }

  return NextResponse.json(ExaUsageWriteResponseSchema.parse({ status, usageId: record.id }));
}
