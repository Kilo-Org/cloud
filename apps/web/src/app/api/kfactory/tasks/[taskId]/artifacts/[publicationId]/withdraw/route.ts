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
import { withdrawKFactoryArtifactForOwner } from '@/lib/kfactory/handoff-runtime';
import {
  kfactoryArtifactAcceptanceDecisionInputSchema,
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
} from '@/lib/kfactory/artifacts';

const TaskId = z.uuid();
const PublicationId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('POST, OPTIONS');
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string; publicationId: string }> }
): Promise<Response> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return admission.response;

  const writeRefusal = kfactoryBrowserWriteRefusal(request, admission.credential);
  if (writeRefusal) return writeRefusal;

  const resolved = await params;
  const taskId = TaskId.safeParse(resolved.taskId);
  const publicationId = PublicationId.safeParse(resolved.publicationId);
  if (!taskId.success || !publicationId.success) {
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
  const parsed = kfactoryArtifactAcceptanceDecisionInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await withdrawKFactoryArtifactForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      publicationId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'stale_acceptance') {
      return kfactoryErrorResponse(409, 'stale_acceptance');
    }
    if (result.status === 'already_accepted') {
      return kfactoryErrorResponse(409, 'already_accepted');
    }
    if (result.status === 'not_accepted') return kfactoryErrorResponse(409, 'not_accepted');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response);
  } catch {
    console.warn('KFactory artifact withdrawal write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
