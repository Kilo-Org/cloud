import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitFactoryApiRequest } from '@/lib/factory/api-access';
import {
  factoryBrowserWriteRefusal,
  factoryErrorResponse,
  factoryHeadNotAllowed,
  factoryJsonResponse,
} from '@/lib/factory/http';
import { previewFactoryTaskForOwner } from '@/lib/factory/runtime';
import { MAX_FACTORY_TASK_REQUEST_BYTES, updateFactoryTaskInputSchema } from '@/lib/factory/tasks';

const TaskId = z.uuid();

export function HEAD(): Response {
  return factoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = factoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return factoryErrorResponse(404, 'not_found');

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
    const result = await previewFactoryTaskForOwner(admission.ownerId, taskId.data, parsed.data);
    if (result.status === 'invalid_request') return factoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return factoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return factoryErrorResponse(409, 'stale_version');
    return factoryJsonResponse(result.preview);
  } catch {
    console.warn('Factory task preview unavailable');
    return factoryErrorResponse(503, 'unavailable');
  }
}
