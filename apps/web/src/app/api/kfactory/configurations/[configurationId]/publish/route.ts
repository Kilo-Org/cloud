import { MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES } from '@/lib/kfactory/configurations';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { publishKFactoryConfigurationProfileInputSchema } from '@/lib/kfactory/profile-publication';
import {
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
import { publishKFactoryConfigurationProfileForOwner } from '@/lib/kfactory/runtime';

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
    schema: publishKFactoryConfigurationProfileInputSchema,
    maxBytes: MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await publishKFactoryConfigurationProfileForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.configurationId,
      { idempotencyKey: validated.idempotencyKey, revisionId: validated.body.revisionId }
    );
    if (result.status === 'error') {
      const { error } = result;
      if (error.code === 'not_found') return kfactoryErrorResponse(404, 'not_found');
      if (error.code === 'reconciliation_required') {
        return kfactoryJsonResponse(
          { error: 'reconciliation_required', revisionId: error.revisionId },
          { status: 409 }
        );
      }
      if (error.code === 'name_collision' || error.code === 'outside_edit') {
        return kfactoryJsonResponse(
          { error: error.code, conflicts: error.conflicts },
          { status: 409 }
        );
      }
      return kfactoryErrorResponse(409, error.code);
    }
    return kfactoryJsonResponse(result.response);
  } catch {
    return kfactoryStorageUnavailable('KFactory profile publication unavailable');
  }
}
