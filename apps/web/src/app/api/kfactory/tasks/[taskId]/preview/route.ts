import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { previewKFactoryTaskForOwner } from '@/lib/kfactory/runtime';
import {
  MAX_KFACTORY_TASK_REQUEST_BYTES,
  updateKFactoryTaskInputSchema,
} from '@/lib/kfactory/tasks';

const TaskId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return kfactoryErrorResponse(404, 'not_found');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_KFACTORY_TASK_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = updateKFactoryTaskInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await previewKFactoryTaskForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    return kfactoryJsonResponse(result.preview);
  } catch {
    console.warn('KFactory task preview unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
