import {
  MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  reviseKFactoryDocumentInputSchema,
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
  getKFactoryDocumentForOwner,
  reviseKFactoryDocumentForOwner,
} from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  const parsedIds = await parseKFactoryRouteIds(params, ['taskId', 'documentId']);
  if (!parsedIds.ok) return parsedIds.response;

  try {
    const document = await getKFactoryDocumentForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId,
      parsedIds.ids.documentId
    );
    if (!document) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(document);
  } catch {
    return kfactoryStorageUnavailable('KFactory document read unavailable');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId', 'documentId'],
    schema: reviseKFactoryDocumentInputSchema,
    maxBytes: MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await reviseKFactoryDocumentForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.ids.documentId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'document_retired') {
      return kfactoryErrorResponse(409, 'document_retired');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    return kfactoryStorageUnavailable('KFactory document write unavailable');
  }
}
