import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { KFactoryJournalCursorError } from '@/lib/kfactory/journal';
import {
  getKFactoryTaskSummaryForOwner,
  readKFactoryTaskJournalForOwner,
} from '@/lib/kfactory/runtime';

const TaskId = z.uuid();
const JournalLimit = z.coerce.number().int().min(1).max(100);

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return kfactoryErrorResponse(404, 'not_found');

  const url = new URL(request.url);
  let limit: number | undefined;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const parsed = JournalLimit.safeParse(limitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const task = await getKFactoryTaskSummaryForOwner(admission.ownerId, taskId.data);
    if (!task) return kfactoryErrorResponse(404, 'not_found');
    const page = await readKFactoryTaskJournalForOwner(admission.ownerId, taskId.data, {
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    return kfactoryJsonResponse(page);
  } catch (error) {
    if (error instanceof KFactoryJournalCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory task journal read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
