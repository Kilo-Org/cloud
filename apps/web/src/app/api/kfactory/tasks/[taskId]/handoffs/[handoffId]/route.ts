import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { getKFactoryHandoffForOwner } from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const HandoffId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; handoffId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const handoffId = HandoffId.safeParse(resolved.handoffId);
  if (!taskId.success || !handoffId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const handoff = await getKFactoryHandoffForOwner(
      admission.ownerId,
      taskId.data,
      handoffId.data
    );
    if (!handoff) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(handoff);
  } catch {
    console.warn('KFactory handoff read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
