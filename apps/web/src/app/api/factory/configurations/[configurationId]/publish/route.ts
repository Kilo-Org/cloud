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
import { publishFactoryConfigurationProfileInputSchema } from '@/lib/factory/profile-publication';
import { publishFactoryConfigurationProfileForOwner } from '@/lib/factory/runtime';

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
  const parsed = publishFactoryConfigurationProfileInputSchema.safeParse(body);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await publishFactoryConfigurationProfileForOwner(
      admission.ownerId,
      configurationId.data,
      { idempotencyKey: idempotencyKey.data, revisionId: parsed.data.revisionId }
    );
    if (result.status === 'error') {
      const { error } = result;
      if (error.code === 'not_found') return factoryErrorResponse(404, 'not_found');
      if (error.code === 'reconciliation_required') {
        return factoryJsonResponse(
          { error: 'reconciliation_required', revisionId: error.revisionId },
          { status: 409 }
        );
      }
      if (error.code === 'name_collision' || error.code === 'outside_edit') {
        return factoryJsonResponse(
          { error: error.code, conflicts: error.conflicts },
          { status: 409 }
        );
      }
      return factoryErrorResponse(409, error.code);
    }
    return factoryJsonResponse(result.response);
  } catch {
    console.warn('Factory profile publication unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
