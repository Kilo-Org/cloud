import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { getKFactoryHandoffRevisionForOwner } from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const HandoffId = z.uuid();
const RevisionId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; handoffId: string; revisionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const handoffId = HandoffId.safeParse(resolved.handoffId);
  const revisionId = RevisionId.safeParse(resolved.revisionId);
  if (!taskId.success || !handoffId.success || !revisionId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const revision = await getKFactoryHandoffRevisionForOwner(
      admission.ownerId,
      taskId.data,
      handoffId.data,
      revisionId.data
    );
    if (!revision) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(revision);
  } catch {
    console.warn('KFactory handoff revision read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
