import { z } from 'zod';
import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  KFactoryDocumentCursorError,
  MAX_KFACTORY_DOCUMENT_LIST_LIMIT,
  MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  createKFactoryDocumentInputSchema,
  kfactoryDocumentListStatusSchema,
  kfactoryDocumentUnitIdSchema,
  type KFactoryDocumentListStatus,
} from '@/lib/kfactory/documents';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
  readOptionalKFactoryJsonBody,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import {
  createKFactoryDocumentForOwner,
  listKFactoryDocumentsForOwner,
} from '@/lib/kfactory/runtime';
import { kfactoryWorkflowNameSchema } from '@/lib/kfactory/workflows';

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_DOCUMENT_LIST_LIMIT);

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
  let limit: number | undefined;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const parsed = ListLimit.safeParse(limitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  let status: KFactoryDocumentListStatus | undefined;
  const statusParam = url.searchParams.get('status');
  if (statusParam !== null) {
    const parsed = kfactoryDocumentListStatusSchema.safeParse(statusParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    status = parsed.data;
  }
  const unitIdParam = url.searchParams.get('unitId');
  let unitId: string | undefined;
  if (unitIdParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(unitIdParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    unitId = parsed.data;
  }
  const roleParam = url.searchParams.get('role');
  let role: string | undefined;
  if (roleParam !== null) {
    const parsed = kfactoryWorkflowNameSchema.safeParse(roleParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    role = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listKFactoryDocumentsForOwner(admission.ownerId, taskId.data, {
      ...(unitId !== undefined ? { unitId } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      documents: result.documents,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryDocumentCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory documents read unavailable');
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

  let body;
  try {
    body = await readOptionalKFactoryJsonBody(request, MAX_KFACTORY_DOCUMENT_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (body.status !== 'json') return kfactoryErrorResponse(400, 'invalid_request');
  const parsed = createKFactoryDocumentInputSchema.safeParse(body.value);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await createKFactoryDocumentForOwner(
      admission.ownerId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'name_conflict') return kfactoryErrorResponse(409, 'name_conflict');
    if (result.status === 'limit_reached') return kfactoryErrorResponse(409, 'limit_reached');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory document write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
