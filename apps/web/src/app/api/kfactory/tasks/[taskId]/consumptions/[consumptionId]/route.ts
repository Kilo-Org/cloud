import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { getKFactoryArtifactConsumptionForOwner } from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const ConsumptionId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string; consumptionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const consumptionId = ConsumptionId.safeParse(resolved.consumptionId);
  if (!taskId.success || !consumptionId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  try {
    const consumption = await getKFactoryArtifactConsumptionForOwner(
      admission.ownerId,
      taskId.data,
      consumptionId.data
    );
    if (!consumption) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(consumption);
  } catch {
    console.warn('KFactory artifact consumption read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
