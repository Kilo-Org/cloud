import { MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES } from '@/lib/kfactory/configurations';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryConfigurationProfileInputSchema } from '@/lib/kfactory/profile-bindings';
import {
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import { bindKFactoryConfigurationProfileForOwner } from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['configurationId'],
    schema: kfactoryConfigurationProfileInputSchema,
    maxBytes: MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await bindKFactoryConfigurationProfileForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.configurationId,
      { idempotencyKey: validated.idempotencyKey, choice: validated.body }
    );
    if (result.status === 'error') {
      if (result.error === 'not_found') return kfactoryErrorResponse(404, 'not_found');
      if (result.error === 'unavailable') return kfactoryErrorResponse(503, 'unavailable');
      return kfactoryErrorResponse(409, result.error);
    }
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    return kfactoryStorageUnavailable('KFactory profile binding unavailable');
  }
}
