import { z } from 'zod';
import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  FactoryDocumentCursorError,
  MAX_FACTORY_DOCUMENT_LIST_LIMIT,
  MAX_FACTORY_DOCUMENT_REQUEST_BYTES,
  createFactoryDocumentInputSchema,
  factoryDocumentListStatusSchema,
  factoryDocumentUnitIdSchema,
  type FactoryDocumentListStatus,
} from '@/lib/factory/documents';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
  readOptionalFactoryJsonBody,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import { createFactoryDocumentForOwner, listFactoryDocumentsForOwner } from '@/lib/factory/runtime';
import { factoryWorkflowNameSchema } from '@/lib/factory/workflows';

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_FACTORY_DOCUMENT_LIST_LIMIT);

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return factoryErrorResponse(404, 'not_found');

  const url = new URL(request.url);
  let limit: number | undefined;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const parsed = ListLimit.safeParse(limitParam);
    if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  let status: FactoryDocumentListStatus | undefined;
  const statusParam = url.searchParams.get('status');
  if (statusParam !== null) {
    const parsed = factoryDocumentListStatusSchema.safeParse(statusParam);
    if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');
    status = parsed.data;
  }
  const unitIdParam = url.searchParams.get('unitId');
  let unitId: string | undefined;
  if (unitIdParam !== null) {
    const parsed = factoryDocumentUnitIdSchema.safeParse(unitIdParam);
    if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');
    unitId = parsed.data;
  }
  const roleParam = url.searchParams.get('role');
  let role: string | undefined;
  if (roleParam !== null) {
    const parsed = factoryWorkflowNameSchema.safeParse(roleParam);
    if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');
    role = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listFactoryDocumentsForOwner(admission.ownerId, taskId.data, {
      ...(unitId !== undefined ? { unitId } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    if (result.status === 'invalid_request') return factoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse({
      documents: result.documents,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof FactoryDocumentCursorError) {
      return factoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('Factory documents read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = factoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return factoryErrorResponse(404, 'not_found');

  const idempotencyKey = factoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return factoryErrorResponse(400, 'invalid_idempotency_key');

  let body;
  try {
    body = await readOptionalFactoryJsonBody(request, MAX_FACTORY_DOCUMENT_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return factoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (body.status !== 'json') return factoryErrorResponse(400, 'invalid_request');
  const parsed = createFactoryDocumentInputSchema.safeParse(body.value);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await createFactoryDocumentForOwner(
      admission.ownerId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return factoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return factoryErrorResponse(404, 'not_found');
    if (result.status === 'name_conflict') return factoryErrorResponse(409, 'name_conflict');
    if (result.status === 'limit_reached') return factoryErrorResponse(409, 'limit_reached');
    if (result.status === 'conflict') return factoryErrorResponse(409, 'idempotency_conflict');
    return factoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('Factory document write unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
