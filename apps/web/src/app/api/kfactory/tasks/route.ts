import { z } from 'zod';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';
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
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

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
    const page = await listKFactoryTasksForOwner(admitted.admission.ownerId, {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    return kfactoryJsonResponse(page);
  } catch (error) {
    if (error instanceof KFactoryTaskCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    return kfactoryStorageUnavailable('KFactory tasks read unavailable', {
      route: '/api/kfactory/tasks',
      operation: 'read',
      error,
    });
  }
}

export async function POST(request: Request): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    schema: createKFactoryTaskInputSchema,
    maxBytes: MAX_KFACTORY_TASK_REQUEST_BYTES,
    bodyMode: 'optional-json',
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await createKFactoryTaskForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch (error) {
    return kfactoryStorageUnavailable('KFactory task write unavailable', {
      route: '/api/kfactory/tasks',
      operation: 'write',
      error,
    });
  }
}
