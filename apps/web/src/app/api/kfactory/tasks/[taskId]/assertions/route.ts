import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import { assertKFactoryConditionForOwner } from '@/lib/kfactory/runtime';
import {
  kfactoryAssertionInputSchema,
  MAX_KFACTORY_TRANSITION_REQUEST_BYTES,
} from '@/lib/kfactory/transitions';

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
    schema: kfactoryAssertionInputSchema,
    maxBytes: MAX_KFACTORY_TRANSITION_REQUEST_BYTES,
    bodyMode: 'optional-json',
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await assertKFactoryConditionForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'stale_assertion_version') {
      return kfactoryErrorResponse(409, 'stale_assertion_version');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    return kfactoryStorageUnavailable('KFactory assertion write unavailable');
  }
}
