import { z } from 'zod';
import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import { kfactorySafeErrorFields } from '@/lib/kfactory/database';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
  readOptionalKFactoryJsonBody,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import { createKFactoryTaskForOwner, listKFactoryTasksForOwner } from '@/lib/kfactory/runtime';
import {
  createKFactoryTaskInputSchema,
  KFactoryTaskCursorError,
  MAX_KFACTORY_TASK_LIST_LIMIT,
  MAX_KFACTORY_TASK_REQUEST_BYTES,
} from '@/lib/kfactory/tasks';

const TaskListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_TASK_LIST_LIMIT);

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(request: Request): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const url = new URL(request.url);
  let limit: number | undefined;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const parsed = TaskListLimit.safeParse(limitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const page = await listKFactoryTasksForOwner(admission.ownerId, {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    return kfactoryJsonResponse(page);
  } catch (error) {
    if (error instanceof KFactoryTaskCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory tasks read unavailable', {
      route: '/api/kfactory/tasks',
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

  let body;
  try {
    body = await readOptionalKFactoryJsonBody(request, MAX_KFACTORY_TASK_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (body.status !== 'json') return kfactoryErrorResponse(400, 'invalid_request');
  const parsed = createKFactoryTaskInputSchema.safeParse(body.value);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await createKFactoryTaskForOwner(
      admission.ownerId,
      admission.actorUserId,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch (error) {
    console.warn('KFactory task write unavailable', {
      route: '/api/kfactory/tasks',
      operation: 'write',
      ...kfactorySafeErrorFields(error),
    });
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
