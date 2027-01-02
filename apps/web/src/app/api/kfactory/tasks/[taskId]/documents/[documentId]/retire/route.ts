import {
  MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  retireKFactoryDocumentInputSchema,
} from '@/lib/kfactory/documents';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import { retireKFactoryDocumentForOwner } from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string; documentId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId', 'documentId'],
    schema: retireKFactoryDocumentInputSchema,
    maxBytes: MAX_KFACTORY_DOCUMENT_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await retireKFactoryDocumentForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.ids.documentId,
      validated.idempotencyKey,
      validated.body
    );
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
