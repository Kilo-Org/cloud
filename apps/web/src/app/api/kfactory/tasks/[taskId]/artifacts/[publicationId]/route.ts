import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { getKFactoryArtifactForOwner } from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const PublicationId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; publicationId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const publicationId = PublicationId.safeParse(resolved.publicationId);
  if (!taskId.success || !publicationId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const artifact = await getKFactoryArtifactForOwner(
      admission.ownerId,
      taskId.data,
      publicationId.data
    );
    if (!artifact) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(artifact);
  } catch {
    console.warn('KFactory artifact read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
