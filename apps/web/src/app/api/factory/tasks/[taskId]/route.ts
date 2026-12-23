import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { factoryIdempotencyKeySchema } from '@/lib/factory/idempotency';
import { getFactoryTaskForOwner, reviseFactoryTaskForOwner } from '@/lib/factory/runtime';
import { MAX_FACTORY_TASK_REQUEST_BYTES, updateFactoryTaskInputSchema } from '@/lib/factory/tasks';

const TaskId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('GET, PATCH, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return factoryErrorResponse(404, 'not_found');

  try {
    const task = await getFactoryTaskForOwner(admission.ownerId, taskId.data);
    if (!task) return factoryErrorResponse(404, 'not_found');
    return factoryJsonResponse(task);
  } catch {
    console.warn('Factory task read unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = factoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return factoryErrorResponse(404, 'not_found');

  const idempotencyKey = factoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return factoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_FACTORY_TASK_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return factoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = updateFactoryTaskInputSchema.safeParse(body);
  if (!parsed.success) return factoryErrorResponse(400, 'invalid_request');

  try {
    const result = await reviseFactoryTaskForOwner(
      admission.ownerId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return factoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return factoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return factoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return factoryErrorResponse(409, 'idempotency_conflict');
    return factoryJsonResponse(result.response);
  } catch {
    console.warn('Factory task write unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
