import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { getKFactoryContextLinkForOwner } from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const LinkId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; linkId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const linkId = LinkId.safeParse(resolved.linkId);
  if (!taskId.success || !linkId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const link = await getKFactoryContextLinkForOwner(admission.ownerId, taskId.data, linkId.data);
    if (!link) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(link);
  } catch {
    console.warn('KFactory context link read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
