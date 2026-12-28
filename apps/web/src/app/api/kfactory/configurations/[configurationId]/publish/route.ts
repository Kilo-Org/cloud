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
import { publishKFactoryConfigurationProfileInputSchema } from '@/lib/kfactory/profile-publication';
import { publishKFactoryConfigurationProfileForOwner } from '@/lib/kfactory/runtime';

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
  const parsed = publishKFactoryConfigurationProfileInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await publishKFactoryConfigurationProfileForOwner(
      admission.ownerId,
      admission.actorUserId,
      configurationId.data,
      { idempotencyKey: idempotencyKey.data, revisionId: parsed.data.revisionId }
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
    console.warn('KFactory profile publication unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
