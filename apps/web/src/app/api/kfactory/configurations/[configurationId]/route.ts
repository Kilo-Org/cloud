import {
  MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  updateKFactoryConfigurationInputSchema,
} from '@/lib/kfactory/configurations';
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
  getKFactoryConfigurationForOwner,
  reviseKFactoryConfigurationForOwner,
} from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  const parsedIds = await parseKFactoryRouteIds(params, ['configurationId']);
  if (!parsedIds.ok) return parsedIds.response;

  try {
    const configuration = await getKFactoryConfigurationForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.configurationId
    );
    if (!configuration) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(configuration);
  } catch {
    return kfactoryStorageUnavailable('KFactory configuration read unavailable');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['configurationId'],
    schema: updateKFactoryConfigurationInputSchema,
    maxBytes: MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await reviseKFactoryConfigurationForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.configurationId,
      {
        idempotencyKey: validated.idempotencyKey,
        expectedVersion: validated.body.expectedVersion,
        ...(validated.body.prompt !== undefined ? { prompt: validated.body.prompt } : {}),
        ...(validated.body.skills !== undefined ? { skills: validated.body.skills } : {}),
        ...(validated.body.workflow !== undefined ? { workflow: validated.body.workflow } : {}),
      }
    );
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    return kfactoryStorageUnavailable('KFactory configuration write unavailable');
  }
}
