import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  createKFactoryConfigurationInputSchema,
  MAX_KFACTORY_CONFIGURATION_REQUEST_BYTES,
  type CreateKFactoryConfigurationInput,
} from '@/lib/kfactory/configurations';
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

const ERROR_TOKEN_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const MAX_ERROR_CAUSE_DEPTH = 5;

function boundedErrorToken(value: unknown): string | null {
  if (typeof value !== 'string' || !ERROR_TOKEN_PATTERN.test(value)) return null;
  return value;
}

function boundedErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object') return null;
    const candidate = current as { code?: unknown; cause?: unknown };
    const code = boundedErrorToken(candidate.code);
    if (code !== null) return code;
    current = candidate.cause;
  }
  return null;
}

function logStorageUnavailable(
  operation: 'list_configurations' | 'create_configuration',
  error: unknown
) {
  const errorName =
    error instanceof Error ? (boundedErrorToken(error.name) ?? 'Error') : 'UnknownError';
  console.error(
    JSON.stringify({
      event: 'kfactory.configurations.unavailable',
      route: '/api/kfactory/configurations',
      operation,
      errorName,
      errorCode: boundedErrorCode(error),
    })
  );
}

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
    logStorageUnavailable('list_configurations', error);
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
    logStorageUnavailable('create_configuration', error);
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
