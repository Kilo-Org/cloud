import {
  createKFactoryConfigurationInputSchema,
  MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
} from '@/lib/kfactory/configurations';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import {
  createKFactoryConfigurationForOwner,
  listKFactoryConfigurationsForOwner,
} from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(request: Request): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  try {
    const configurations = await listKFactoryConfigurationsForOwner(admitted.admission.ownerId);
    return kfactoryJsonResponse({ configurations });
  } catch (error) {
    return kfactoryStorageUnavailable('KFactory configurations read unavailable', {
      route: '/api/kfactory/configurations',
      operation: 'read',
      error,
    });
  }
}

export async function POST(request: Request): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    schema: createKFactoryConfigurationInputSchema,
    maxBytes: MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
    bodyMode: 'optional-or-empty',
    emptyValue: {},
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await createKFactoryConfigurationForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch (error) {
    return kfactoryStorageUnavailable('KFactory configuration write unavailable', {
      route: '/api/kfactory/configurations',
      operation: 'write',
      error,
    });
  }
}
