import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
  recordKFactoryArtifactConsumptionInputSchema,
} from '@/lib/kfactory/artifacts';
import {
  getKFactoryArtifactConsumersForOwner,
  recordKFactoryArtifactConsumptionForOwner,
} from '@/lib/kfactory/handoff-runtime';
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  parseKFactoryRouteIds,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; publicationId: string }> }
): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  const parsedIds = await parseKFactoryRouteIds(params, ['taskId', 'publicationId']);
  if (!parsedIds.ok) return parsedIds.response;

  const affectedParam = new URL(request.url).searchParams.get('affected');
  let affectedOnly = false;
  if (affectedParam !== null) {
    if (affectedParam !== 'true' && affectedParam !== 'false') {
      return kfactoryErrorResponse(400, 'invalid_request');
    }
    affectedOnly = affectedParam === 'true';
  }

  try {
    const result = await getKFactoryArtifactConsumersForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId,
      parsedIds.ids.publicationId,
      { affectedOnly }
    );
    if (!result) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(result);
  } catch {
    return kfactoryStorageUnavailable('KFactory artifact consumers read unavailable');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string; publicationId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId', 'publicationId'],
    schema: recordKFactoryArtifactConsumptionInputSchema,
    maxBytes: MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await recordKFactoryArtifactConsumptionForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.ids.publicationId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'unverified_attempt') {
      return kfactoryErrorResponse(409, 'unverified_attempt');
    }
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    return kfactoryStorageUnavailable('KFactory artifact consumption write unavailable');
  }
}
