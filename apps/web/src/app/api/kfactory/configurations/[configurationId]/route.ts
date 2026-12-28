import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  updateKFactoryConfigurationInputSchema,
} from '@/lib/kfactory/configurations';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import {
  getKFactoryConfigurationForOwner,
  reviseKFactoryConfigurationForOwner,
} from '@/lib/kfactory/runtime';

const ConfigurationId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ configurationId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const configurationId = ConfigurationId.safeParse((await params).configurationId);
  if (!configurationId.success) return kfactoryErrorResponse(404, 'not_found');

  try {
    const configuration = await getKFactoryConfigurationForOwner(
      admission.ownerId,
      configurationId.data
    );
    if (!configuration) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(configuration);
  } catch {
    console.warn('KFactory configuration read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}

export async function PATCH(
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
  const parsed = updateKFactoryConfigurationInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await reviseKFactoryConfigurationForOwner(
      admission.ownerId,
      admission.actorUserId,
      configurationId.data,
      {
        idempotencyKey: idempotencyKey.data,
        expectedVersion: parsed.data.expectedVersion,
        ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
        ...(parsed.data.skills !== undefined ? { skills: parsed.data.skills } : {}),
        ...(parsed.data.workflow !== undefined ? { workflow: parsed.data.workflow } : {}),
      }
    );
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    console.warn('KFactory configuration write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
