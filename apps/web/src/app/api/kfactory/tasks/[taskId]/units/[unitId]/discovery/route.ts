import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import { getKFactoryUnitDiscoveryForOwner } from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; unitId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const unitId = kfactoryDocumentUnitIdSchema.safeParse(resolved.unitId);
  if (!taskId.success || !unitId.success) return kfactoryErrorResponse(404, 'not_found');

  try {
    const discovery = await getKFactoryUnitDiscoveryForOwner(
      admission.ownerId,
      taskId.data,
      unitId.data
    );
    if (!discovery) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(discovery);
  } catch {
    console.warn('KFactory unit discovery read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
