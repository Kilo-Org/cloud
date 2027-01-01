import { NextResponse } from 'next/server';
import type { ZodType } from 'zod';
import { describeDatabaseError } from '@kilocode/web-shared/lib/ai-gateway/usage-record-diagnostics';
import { taggedWriterAdmission } from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';
import { acquireQueueUsageAdmission } from '@/lib/usage-record-admission';
import { authorizeUsageRecordRequest, type UsageRecordPath } from '@/lib/usage-record-auth';

interface UsageRecordBodyOptions<TSingle> {
  singleSchema: ZodType<TSingle>;
  batchSchema: ZodType<{ records: TSingle[] }>;
  readLogMessage: string;
  validationLogMessage: string;
  describeBodyReadError?: (error: unknown) => Record<string, unknown>;
  extraLogFields?: () => Record<string, unknown>;
  onBatchDetected?: (batch: boolean) => void;
  onValidated?: () => void;
  onInvalid?: () => void;
}

export type UsageRecordBodyResult<TSingle> =
  | { ok: true; records: TSingle[]; batch: boolean }
  | { ok: false; response: Response };

function defaultDescribeBodyReadError(error: unknown): Record<string, unknown> {
  // A JSON SyntaxError message quotes the request body, which must not be logged.
  return { error_name: error instanceof Error ? error.name : typeof error };
}

function invalidBodyResponse(): Response {
  return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
}

export async function parseUsageRecordBody<TSingle>(
  request: Request,
  options: UsageRecordBodyOptions<TSingle>
): Promise<UsageRecordBodyResult<TSingle>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    const described = (options.describeBodyReadError ?? defaultDescribeBodyReadError)(error);
    console.error(options.readLogMessage, {
      ...described,
      ...options.extraLogFields?.(),
    });
    options.onInvalid?.();
    return { ok: false, response: invalidBodyResponse() };
  }

  const isBatch = typeof body === 'object' && body !== null && Object.hasOwn(body, 'records');
  options.onBatchDetected?.(isBatch);

  const invalid = (
    issues: readonly { path: PropertyKey[]; code: string }[]
  ): UsageRecordBodyResult<TSingle> => {
    console.error(options.validationLogMessage, {
      issues: issues.map(issue => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
      ...options.extraLogFields?.(),
    });
    options.onInvalid?.();
    return { ok: false, response: invalidBodyResponse() };
  };

  if (isBatch) {
    const parsed = options.batchSchema.safeParse(body);
    options.onValidated?.();
    if (!parsed.success) return invalid(parsed.error.issues);
    return { ok: true, records: parsed.data.records, batch: true };
  }

  const parsed = options.singleSchema.safeParse(body);
  options.onValidated?.();
  if (!parsed.success) return invalid(parsed.error.issues);
  return { ok: true, records: [parsed.data], batch: false };
}

interface HandleUsageRecordPostOptions<TSingle> extends UsageRecordBodyOptions<TSingle> {
  path: UsageRecordPath;
  writeFailureLogMessage: string;
  write: (input: {
    records: TSingle[];
    batch: boolean;
    useTaggedWriter: boolean;
  }) => Promise<Response>;
}

export async function handleUsageRecordPost<TSingle extends { id: string }>(
  request: Request,
  options: HandleUsageRecordPostOptions<TSingle>
): Promise<Response> {
  const unauthorized = await authorizeUsageRecordRequest(request, options.path);
  if (unauthorized) return unauthorized;

  const parsed = await parseUsageRecordBody(request, options);
  if (!parsed.ok) return parsed.response;
  const { records, batch } = parsed;
  const usageId = records[0].id;

  const admission = await acquireQueueUsageAdmission(request, taggedWriterAdmission, usageId);
  if (admission && !admission.admitted) return admission.response;

  try {
    return await options.write({
      records,
      batch,
      useTaggedWriter: admission ? true : false,
    });
  } catch (error) {
    console.error(options.writeFailureLogMessage, {
      usage_id: usageId,
      ...(batch ? { record_count: records.length } : {}),
      error: describeDatabaseError(error),
    });
    return NextResponse.json({ error: 'Usage write failed' }, { status: 500 });
  } finally {
    admission?.release();
  }
}
