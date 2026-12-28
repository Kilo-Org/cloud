import { z } from 'zod';
import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
  readOptionalKFactoryJsonBody,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';
import {
  advanceKFactoryTransitionForOwner,
  getKFactoryTaskTransitionsForOwner,
} from '@/lib/kfactory/runtime';
import {
  kfactoryTransitionInputSchema,
  MAX_KFACTORY_TRANSITION_REQUEST_BYTES,
} from '@/lib/kfactory/transitions';

const TaskId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const taskId = TaskId.safeParse((await params).taskId);
  if (!taskId.success) return kfactoryErrorResponse(404, 'not_found');

  try {
    const transitions = await getKFactoryTaskTransitionsForOwner(admission.ownerId, taskId.data);
    if (!transitions) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(transitions);
  } catch {
    console.warn('KFactory transitions read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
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

  const idempotencyKey = kfactoryIdempotencyKeySchema.safeParse(
    request.headers.get('idempotency-key')
  );
  if (!idempotencyKey.success) return kfactoryErrorResponse(400, 'invalid_idempotency_key');

  let body;
  try {
    body = await readOptionalKFactoryJsonBody(request, MAX_KFACTORY_TRANSITION_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (body.status !== 'json') return kfactoryErrorResponse(400, 'invalid_request');
  const parsed = kfactoryTransitionInputSchema.safeParse(body.value);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await advanceKFactoryTransitionForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'stale_unit_version') {
      return kfactoryErrorResponse(409, 'stale_unit_version');
    }
    if (result.status === 'transition_not_available') {
      return kfactoryErrorResponse(409, 'transition_not_available');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    console.warn('KFactory transition write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
