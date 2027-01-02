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
import { getKFactoryTaskForOwner, reviseKFactoryTaskForOwner } from '@/lib/kfactory/runtime';
import {
  MAX_KFACTORY_TASK_REQUEST_BYTES,
  updateKFactoryTaskInputSchema,
} from '@/lib/kfactory/tasks';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  const parsedIds = await parseKFactoryRouteIds(params, ['taskId']);
  if (!parsedIds.ok) return parsedIds.response;

  try {
    const task = await getKFactoryTaskForOwner(admitted.admission.ownerId, parsedIds.ids.taskId);
    if (!task) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(task);
  } catch {
    return kfactoryStorageUnavailable('KFactory task read unavailable');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId'],
    schema: updateKFactoryTaskInputSchema,
    maxBytes: MAX_KFACTORY_TASK_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await reviseKFactoryTaskForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    return kfactoryStorageUnavailable('KFactory task write unavailable');
  }
}
