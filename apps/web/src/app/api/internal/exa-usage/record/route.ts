import { taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  EXA_USAGE_WRITE_PATH,
  ExaUsageBatchWriteSchema,
  ExaUsageRecordSchema,
  ExaUsageWriteResponseSchema,
  type ExaUsageBatchWriteResponse,
} from '@kilocode/usage-contracts';
import { handleUsageRecordPost } from '@/lib/usage-record-request';
import { recordExaUsage, recordExaUsageBatch } from '@/lib/exa-usage';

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
  return handleUsageRecordPost(request, {
    path: EXA_USAGE_WRITE_PATH,
    singleSchema: ExaUsageRecordSchema,
    batchSchema: ExaUsageBatchWriteSchema,
    readLogMessage: '[exa-usage] usage record request body could not be read as JSON',
    validationLogMessage: '[exa-usage] usage record request failed validation',
    writeFailureLogMessage: '[exa-usage] failed to record usage in the primary region',
    describeBodyReadError,
    write: async ({ records, batch, useTaggedWriter }) => {
      if (batch) {
        const statuses = await recordExaUsageBatch(
          records,
          useTaggedWriter ? { fromDb: taggedWriterDb } : undefined
        );
        const results: ExaUsageBatchWriteResponse['results'] = records.map((record, index) => ({
          status: statuses[index],
          usageId: record.id,
        }));
        return NextResponse.json({ results } satisfies ExaUsageBatchWriteResponse);
      }
      const status = await recordExaUsage(
        records[0],
        useTaggedWriter ? { fromDb: taggedWriterDb } : undefined
      );
      return NextResponse.json(
        ExaUsageWriteResponseSchema.parse({ status, usageId: records[0].id })
      );
    },
  });
}
