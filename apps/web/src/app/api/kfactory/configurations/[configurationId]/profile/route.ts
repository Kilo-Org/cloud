import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import { MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES } from '@/lib/kfactory/configurations';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import { kfactoryConfigurationProfileInputSchema } from '@/lib/kfactory/profile-bindings';
import { bindKFactoryConfigurationProfileForOwner } from '@/lib/kfactory/runtime';

const ConfigurationId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const configurationId = ConfigurationId.safeParse((await params).configurationId);
  if (!configurationId.success) return kfactoryErrorResponse(404, 'not_found');

  const idempotencyKey = kfactoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return kfactoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = kfactoryConfigurationProfileInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await bindKFactoryConfigurationProfileForOwner(
      admission.ownerId,
      admission.actorUserId,
      configurationId.data,
      { idempotencyKey: idempotencyKey.data, choice: parsed.data }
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
    console.warn('KFactory profile binding unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
