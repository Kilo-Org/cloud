import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
  readOptionalFactoryJsonBody,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import { createFactoryTaskForOwner, listFactoryTasksForOwner } from '@/lib/factory/runtime';
import { createFactoryTaskInputSchema, MAX_FACTORY_TASK_REQUEST_BYTES } from '@/lib/factory/tasks';

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(request: Request): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  try {
    const tasks = await listFactoryTasksForOwner(admission.ownerId);
    return factoryJsonResponse({ tasks });
  } catch {
    console.warn('Factory tasks read unavailable');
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

  let body;
  try {
    body = await readOptionalFactoryJsonBody(request, MAX_FACTORY_TASK_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return factoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (body.status !== 'json') return factoryErrorResponse(400, 'invalid_request');
  const parsed = createFactoryTaskInputSchema.safeParse(body.value);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await createFactoryTaskForOwner(
      admission.ownerId,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return factoryErrorResponse(400, 'invalid_request');
    if (result.status === 'conflict') return factoryErrorResponse(409, 'idempotency_conflict');
    return factoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('Factory task write unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
