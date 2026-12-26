import 'server-only';

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  USAGE_WRITER_OVERLOADED_ERROR,
} from '@kilocode/usage-contracts';
import type { createQueueWriterAdmission } from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';

const QUEUE_ADMISSION_MAX_WAIT_MS = 250;

type AdmissionGate = Pick<ReturnType<typeof createQueueWriterAdmission>, 'acquire'>;
type AdmissionResult = Awaited<ReturnType<AdmissionGate['acquire']>>;
type UsageRecordAdmission = Extract<AdmissionResult, { admitted: true }>;

/**
 * Admits a queue writer for `usageId`, or returns the HTTP 429 rejection response.
 * Non-queue sources (including an absent header) skip admission and return null.
 */
export async function acquireQueueWriterAdmission(
  request: NextRequest,
  gate: AdmissionGate,
  usageId: string
): Promise<UsageRecordAdmission | Response | null> {
  const admission =
    request.headers.get(USAGE_WRITE_SOURCE_HEADER) === USAGE_WRITE_SOURCES.QUEUE
      ? await gate.acquire(USAGE_WRITE_SOURCES.QUEUE, usageId, {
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
  return admission;
}
