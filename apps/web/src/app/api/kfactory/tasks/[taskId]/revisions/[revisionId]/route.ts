import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { readKFactoryTaskRevisionForOwner } from '@/lib/kfactory/runtime';

const TaskId = z.uuid();
const RevisionId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!taskId.success || !revisionId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const revision = await readKFactoryTaskRevisionForOwner(
      admission.ownerId,
      taskId.data,
      revisionId.data
    );
    if (!revision) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(revision);
  } catch {
    console.warn('KFactory task revision read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
