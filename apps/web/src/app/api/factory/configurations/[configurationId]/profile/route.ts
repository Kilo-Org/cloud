import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import { MAX_FACTORY_CONFIGURATION_REQUEST_BYTES } from '@/lib/factory/configurations';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import { factoryConfigurationProfileInputSchema } from '@/lib/factory/profile-bindings';
import { bindFactoryConfigurationProfileForOwner } from '@/lib/factory/runtime';

const ConfigurationId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = factoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const configurationId = ConfigurationId.safeParse((await params).configurationId);
  if (!configurationId.success) return factoryErrorResponse(404, 'not_found');

  const idempotencyKey = factoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return factoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_FACTORY_CONFIGURATION_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return factoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = factoryConfigurationProfileInputSchema.safeParse(body);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await bindFactoryConfigurationProfileForOwner(
      admission.ownerId,
      configurationId.data,
      { idempotencyKey: idempotencyKey.data, choice: parsed.data }
    );
    if (result.status === 'error') {
      if (result.error === 'not_found') return factoryErrorResponse(404, 'not_found');
      if (result.error === 'unavailable') return factoryErrorResponse(503, 'unavailable');
      return factoryErrorResponse(409, result.error);
    }
    return factoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('Factory profile binding unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
