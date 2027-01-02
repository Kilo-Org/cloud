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
  advanceKFactoryTransitionForOwner,
  getKFactoryTaskTransitionsForOwner,
} from '@/lib/kfactory/runtime';
import {
  kfactoryTransitionInputSchema,
  MAX_KFACTORY_TRANSITION_REQUEST_BYTES,
} from '@/lib/kfactory/transitions';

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

  try {
    const transitions = await getKFactoryTaskTransitionsForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId
    );
    if (!transitions) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(transitions);
  } catch {
    return kfactoryStorageUnavailable('KFactory transitions read unavailable');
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
    schema: kfactoryTransitionInputSchema,
    maxBytes: MAX_KFACTORY_TRANSITION_REQUEST_BYTES,
    bodyMode: 'optional-json',
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await advanceKFactoryTransitionForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'stale_unit_version') {
      return kfactoryErrorResponse(409, 'stale_unit_version');
    }
    if (result.status === 'transition_not_available') {
      return kfactoryErrorResponse(409, 'transition_not_available');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    return kfactoryStorageUnavailable('KFactory transition write unavailable');
  }
}
