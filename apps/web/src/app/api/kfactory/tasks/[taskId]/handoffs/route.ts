import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import { kfactoryHandoffKindSchema } from '@/lib/kfactory/workflows';
import {
  KFactoryHandoffCursorError,
  MAX_KFACTORY_HANDOFF_LIST_LIMIT,
  MAX_KFACTORY_HANDOFF_REQUEST_BYTES,
  publishKFactoryHandoffInputSchema,
} from '@/lib/kfactory/handoffs';
import {
  listKFactoryHandoffsForOwner,
  publishKFactoryHandoffForOwner,
} from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_HANDOFF_LIST_LIMIT);

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return kfactoryErrorResponse(404, 'not_found');

  const url = new URL(request.url);
  const limitParam = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitParam !== null) {
    const parsed = ListLimit.safeParse(limitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  const unitIdParam = url.searchParams.get('unitId');
  let unitId: string | undefined;
  if (unitIdParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(unitIdParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    unitId = parsed.data;
  }
  const kindParam = url.searchParams.get('kind');
  let kind: z.infer<typeof kfactoryHandoffKindSchema> | undefined;
  if (kindParam !== null) {
    const parsed = kfactoryHandoffKindSchema.safeParse(kindParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    kind = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listKFactoryHandoffsForOwner(admission.ownerId, taskId.data, {
      ...(unitId !== undefined ? { unitId } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      handoffs: result.handoffs,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryHandoffCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory handoffs read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return kfactoryErrorResponse(404, 'not_found');

  const idempotencyKey = kfactoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return kfactoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_KFACTORY_HANDOFF_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = publishKFactoryHandoffInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await publishKFactoryHandoffForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'wrong_producer') return kfactoryErrorResponse(409, 'wrong_producer');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'unverified_attempt') {
      return kfactoryErrorResponse(409, 'unverified_attempt');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory handoff write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
