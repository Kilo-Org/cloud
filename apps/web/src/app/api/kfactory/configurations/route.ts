import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  createKFactoryConfigurationInputSchema,
  MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  type CreateKFactoryConfigurationInput,
} from '@/lib/kfactory/configurations';
import { kfactorySafeErrorFields } from '@/lib/kfactory/database';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
  readOptionalKFactoryJsonBody,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import {
  createKFactoryConfigurationForOwner,
  listKFactoryConfigurationsForOwner,
} from '@/lib/kfactory/runtime';

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(request: Request): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  try {
    const configurations = await listKFactoryConfigurationsForOwner(admission.ownerId);
    return kfactoryJsonResponse({ configurations });
  } catch (error) {
    console.warn('KFactory configurations read unavailable', {
      route: '/api/kfactory/configurations',
      operation: 'read',
      ...kfactorySafeErrorFields(error),
    });
    return kfactoryErrorResponse(503, 'unavailable');
  }
}

export async function POST(request: Request): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const idempotencyKey = kfactoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return kfactoryErrorResponse(400, 'invalid_idempotency_key');

  let optionalBody;
  try {
    optionalBody = await readOptionalKFactoryJsonBody(
      request,
      MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES
    );
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (optionalBody.status === 'invalid') return kfactoryErrorResponse(400, 'invalid_request');
  let createInput: CreateKFactoryConfigurationInput = {};
  if (optionalBody.status === 'json') {
    const parsed = createKFactoryConfigurationInputSchema.safeParse(optionalBody.value);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    createInput = parsed.data;
  }

  try {
    const result = await createKFactoryConfigurationForOwner(
      admission.ownerId,
      admission.actorUserId,
      idempotencyKey.data,
      createInput
    );
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch (error) {
    console.warn('KFactory configuration write unavailable', {
      route: '/api/kfactory/configurations',
      operation: 'write',
      ...kfactorySafeErrorFields(error),
    });
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
