import { taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { handleUsageRecordPost } from '@/lib/usage-record-request';
import {
  recordEnkryptUsageBatchLocally,
  recordEnkryptUsageLocally,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import {
  ENKRYPT_USAGE_WRITE_PATH,
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageWriteSchema,
  type EnkryptUsageBatchWriteResponse,
  type EnkryptUsageWriteResponse,
} from '@kilocode/usage-contracts';

/** Receives `recordEnkryptUsageInPrimaryRegion` handoffs; must run next to the PostgreSQL primary. */
export const preferredRegion = 'fra1';

/** Above the database `statement_timeout` of 120s, so a slow write completes rather than being cut off. */
export const maxDuration = 150;

export async function POST(request: NextRequest): Promise<Response> {
  return handleUsageRecordPost(request, {
    path: ENKRYPT_USAGE_WRITE_PATH,
    singleSchema: EnkryptUsageWriteSchema,
    batchSchema: EnkryptUsageBatchWriteSchema,
    readLogMessage: '[enkrypt-guardrail] usage handoff request body could not be read as JSON',
    validationLogMessage: '[enkrypt-guardrail] usage handoff request failed validation',
    writeFailureLogMessage: '[enkrypt-guardrail] failed to record usage in the primary region',
    write: async ({ records, batch, useTaggedWriter }) => {
      if (batch) {
        const statuses = await recordEnkryptUsageBatchLocally(
          records,
          useTaggedWriter ? taggedWriterDb : undefined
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
        useTaggedWriter ? taggedWriterDb : undefined
      );
      return NextResponse.json({
        status,
        usageId: records[0].id,
      } satisfies EnkryptUsageWriteResponse);
    },
  });
}
