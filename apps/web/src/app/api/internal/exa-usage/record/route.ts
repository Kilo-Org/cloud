import { taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  EXA_USAGE_WRITE_PATH,
  ExaUsageBatchWriteSchema,
  ExaUsageRecordSchema,
  ExaUsageWriteResponseSchema,
  type ExaUsageBatchWriteResponse,
  type ExaUsageRecord,
} from '@kilocode/usage-contracts';
import { authorizeUsageRecordRequest } from '@/lib/usage-record-auth';
import { acquireQueueWriterAdmission } from '@/lib/usage-record-admission';
import { recordExaUsage, recordExaUsageBatch } from '@/lib/exa-usage';
import { describeDatabaseError } from '@kilocode/web-shared/lib/ai-gateway/usage-record-diagnostics';
import { taggedWriterAdmission } from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';

/** Writes against the PostgreSQL primary, so it must run next to it. */
export const preferredRegion = 'fra1';

/** Above the database `statement_timeout` of 120s, so a slow write completes rather than being cut off. */
export const maxDuration = 150;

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

  const isBatch = typeof body === 'object' && body !== null && Object.hasOwn(body, 'records');
  let records: ExaUsageRecord[];
  let batch: boolean;
  if (isBatch) {
    const parsed = ExaUsageBatchWriteSchema.safeParse(body);
    if (!parsed.success) {
      console.error('[exa-usage] usage record request failed validation', {
        issues: parsed.error.issues.map(issue => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      });
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    records = parsed.data.records;
    batch = true;
  } else {
    const parsed = ExaUsageRecordSchema.safeParse(body);
    if (!parsed.success) {
      console.error('[exa-usage] usage record request failed validation', {
        issues: parsed.error.issues.map(issue => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      });
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    }
    records = [parsed.data];
    batch = false;
  }

  const admission = await acquireQueueWriterAdmission(
    request,
    taggedWriterAdmission,
    records[0].id
  );
  if (admission instanceof Response) return admission;

  try {
    if (batch) {
      const statuses = await recordExaUsageBatch(
        records,
        admission ? { fromDb: taggedWriterDb } : undefined
      );
      const results: ExaUsageBatchWriteResponse['results'] = records.map((record, index) => ({
        status: statuses[index],
        usageId: record.id,
      }));
      return NextResponse.json({ results } satisfies ExaUsageBatchWriteResponse);
    }
    const status = await recordExaUsage(
      records[0],
      admission ? { fromDb: taggedWriterDb } : undefined
    );
    return NextResponse.json(ExaUsageWriteResponseSchema.parse({ status, usageId: records[0].id }));
  } catch (error) {
    console.error('[exa-usage] failed to record usage in the primary region', {
      usage_id: records[0].id,
      ...(batch ? { record_count: records.length } : {}),
      error: describeDatabaseError(error),
    });
    return NextResponse.json({ error: 'Usage write failed' }, { status: 500 });
  } finally {
    admission?.release();
  }
}
