import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import { acknowledgeKFactoryArtifactConsumptionForOwner } from '@/lib/kfactory/handoff-runtime';
import {
  acknowledgeKFactoryArtifactConsumptionInputSchema,
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
} from '@/lib/kfactory/artifacts';

const TaskId = z.uuid();
const ConsumptionId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string; consumptionId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const consumptionId = ConsumptionId.safeParse(resolved.consumptionId);
  if (!taskId.success || !consumptionId.success) {
    return kfactoryErrorResponse(404, 'not_found');
  }

  const idempotencyKey = kfactoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return kfactoryErrorResponse(400, 'invalid_idempotency_key');

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_KFACTORY_ARTIFACT_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = acknowledgeKFactoryArtifactConsumptionInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await acknowledgeKFactoryArtifactConsumptionForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      consumptionId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'already_current') {
      return kfactoryErrorResponse(409, 'already_current');
    }
    if (result.status === 'already_acknowledged') {
      return kfactoryErrorResponse(409, 'already_acknowledged');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory artifact acknowledgment write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
