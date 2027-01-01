import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { acknowledgeKFactoryArtifactConsumptionForOwner } from '@/lib/kfactory/handoff-runtime';
import {
  acknowledgeKFactoryArtifactConsumptionInputSchema,
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
} from '@/lib/kfactory/artifacts';
import {
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string; consumptionId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId', 'consumptionId'],
    schema: acknowledgeKFactoryArtifactConsumptionInputSchema,
    maxBytes: MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await acknowledgeKFactoryArtifactConsumptionForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.ids.consumptionId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'already_current') {
      return kfactoryErrorResponse(409, 'already_current');
    }
    if (result.status === 'already_acknowledged') {
      return kfactoryErrorResponse(409, 'already_acknowledged');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    return kfactoryStorageUnavailable('KFactory artifact acknowledgment write unavailable');
  }
}
