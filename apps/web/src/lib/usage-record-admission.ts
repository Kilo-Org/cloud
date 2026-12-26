import 'server-only';
import { NextResponse } from 'next/server';
import {
  USAGE_CLASS_LIMIT_HEADER,
  USAGE_CLASS_LIMIT_NON_LLM,
  USAGE_WRITE_SOURCE_HEADER,
  USAGE_WRITE_SOURCES,
  USAGE_WRITER_OVERLOADED_ERROR,
  type UsageWriterAdmissionRejectionReason,
} from '@kilocode/usage-contracts';

export const QUEUE_ADMISSION_MAX_WAIT_MS = 250;

type WriterAdmission =
  | { admitted: true; release: () => void }
  | { admitted: false; reason: UsageWriterAdmissionRejectionReason; classOnly?: true };

export type QueueAdmission =
  | { admitted: true; release: () => void }
  | { admitted: false; response: NextResponse };

export type QueueAdmissionGate = {
  acquire(
    source: typeof USAGE_WRITE_SOURCES.QUEUE,
    usageId: string,
    options: { maxWaitMs: number; signal?: AbortSignal }
  ): Promise<WriterAdmission>;
};

export function readUsageWriteSource(request: Request): string | null {
  return request.headers.get(USAGE_WRITE_SOURCE_HEADER);
}

/**
 * Acquires queue admission for a queued write, or returns null for any other source. A rejection
 * carries the shared HTTP 429 response, including the `x-usage-class-limit` header when the gate
 * reports class-only pressure.
 */
export async function acquireQueueUsageAdmission(
  request: Request,
  gate: QueueAdmissionGate,
  usageId: string,
  source: string | null = readUsageWriteSource(request)
): Promise<QueueAdmission | null> {
  if (source !== USAGE_WRITE_SOURCES.QUEUE) return null;
  const admission = await gate.acquire(USAGE_WRITE_SOURCES.QUEUE, usageId, {
    maxWaitMs: QUEUE_ADMISSION_MAX_WAIT_MS,
    signal: request.signal,
  });
  if (admission.admitted) return admission;
  return {
    admitted: false,
    response: NextResponse.json(
      { error: USAGE_WRITER_OVERLOADED_ERROR, reason: admission.reason },
      {
        status: 429,
        headers: admission.classOnly
          ? { [USAGE_CLASS_LIMIT_HEADER]: USAGE_CLASS_LIMIT_NON_LLM }
          : undefined,
      }
    ),
  };
}
