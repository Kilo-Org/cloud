import {
  KFactoryDocumentCursorError,
  MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  createKFactoryDocumentInputSchema,
  listKFactoryDocumentsInputSchema,
} from '@/lib/kfactory/documents';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  parseKFactoryRouteIds,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import {
  createKFactoryDocumentForOwner,
  listKFactoryDocumentsForOwner,
} from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  const parsedIds = await parseKFactoryRouteIds(params, ['taskId']);
  if (!parsedIds.ok) return parsedIds.response;

  const query = new URL(request.url).searchParams;
  const limit = query.get('limit');
  const filters = listKFactoryDocumentsInputSchema.safeParse({
    unitId: query.get('unitId') ?? undefined,
    milestoneId: query.get('milestoneId') ?? undefined,
    role: query.get('role') ?? undefined,
    status: query.get('status') ?? undefined,
    limit: limit !== null ? Number(limit) : undefined,
    cursor: query.get('cursor') ?? undefined,
  });
  if (!filters.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await listKFactoryDocumentsForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId,
      filters.data
    );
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
    return kfactoryStorageUnavailable('KFactory documents read unavailable');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId'],
    schema: createKFactoryDocumentInputSchema,
    maxBytes: MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
    bodyMode: 'optional-json',
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await createKFactoryDocumentForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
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
    return kfactoryStorageUnavailable('KFactory document write unavailable');
  }
}
