import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import { previewKFactoryTaskForOwner } from '@/lib/kfactory/runtime';
import {
  MAX_KFACTORY_TASK_REQUEST_BYTES,
  updateKFactoryTaskInputSchema,
} from '@/lib/kfactory/tasks';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId'],
    schema: updateKFactoryTaskInputSchema,
    maxBytes: MAX_KFACTORY_TASK_REQUEST_BYTES,
    idempotency: 'none',
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await previewKFactoryTaskForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    return kfactoryJsonResponse(result.preview);
  } catch {
    return kfactoryStorageUnavailable('KFactory task preview unavailable');
  }
}
