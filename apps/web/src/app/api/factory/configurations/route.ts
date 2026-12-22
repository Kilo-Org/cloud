import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  createFactoryConfigurationInputSchema,
  MAX_FACTORY_CONFIGURATION_REQUEST_BYTES,
  type CreateFactoryConfigurationInput,
} from '@/lib/factory/configurations';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
  readOptionalFactoryJsonBody,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import {
  createFactoryConfigurationForOwner,
  listFactoryConfigurationsForOwner,
} from '@/lib/factory/runtime';

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(request: Request): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  try {
    const configurations = await listFactoryConfigurationsForOwner(admission.ownerId);
    return factoryJsonResponse({ configurations });
  } catch {
    console.warn('Factory configurations read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}

export async function POST(request: Request): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = factoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const idempotencyKey = factoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return factoryErrorResponse(400, 'invalid_idempotency_key');

  let optionalBody;
  try {
    optionalBody = await readOptionalFactoryJsonBody(
      request,
      MAX_FACTORY_CONFIGURATION_REQUEST_BYTES
    );
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return factoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (optionalBody.status === 'invalid') return factoryErrorResponse(400, 'invalid_request');
  let createInput: CreateFactoryConfigurationInput = {};
  if (optionalBody.status === 'json') {
    const parsed = createFactoryConfigurationInputSchema.safeParse(optionalBody.value);
    if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');
    createInput = parsed.data;
  }

  try {
    const result = await createFactoryConfigurationForOwner(
      admission.ownerId,
      idempotencyKey.data,
      createInput
    );
    if (result.status === 'conflict') return factoryErrorResponse(409, 'idempotency_conflict');
    return factoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('Factory configuration write unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
