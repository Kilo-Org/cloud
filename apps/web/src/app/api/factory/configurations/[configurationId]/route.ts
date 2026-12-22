import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  MAX_FACTORY_CONFIGURATION_REQUEST_BYTES,
  updateFactoryConfigurationInputSchema,
} from '@/lib/factory/configurations';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import {
  getFactoryConfigurationForOwner,
  reviseFactoryConfigurationForOwner,
} from '@/lib/factory/runtime';

const ConfigurationId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const configurationId = ConfigurationId.safeParse((await params).configurationId);
  if (!configurationId.success) return factoryErrorResponse(404, 'not_found');

  try {
    const configuration = await getFactoryConfigurationForOwner(
      admission.ownerId,
      configurationId.data
    );
    if (!configuration) return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse(configuration);
  } catch {
    console.warn('Factory configuration read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}

export async function PATCH(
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
  const parsed = updateFactoryConfigurationInputSchema.safeParse(body);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await reviseFactoryConfigurationForOwner(
      admission.ownerId,
      configurationId.data,
      {
        idempotencyKey: idempotencyKey.data,
        expectedVersion: parsed.data.expectedVersion,
        ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
        ...(parsed.data.skills !== undefined ? { skills: parsed.data.skills } : {}),
        ...(parsed.data.workflow !== undefined ? { workflow: parsed.data.workflow } : {}),
      }
    );
    if (result.status === 'not_found') return factoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return factoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return factoryErrorResponse(409, 'idempotency_conflict');
    return factoryJsonResponse(result.response);
  } catch {
    console.warn('Factory configuration write unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
