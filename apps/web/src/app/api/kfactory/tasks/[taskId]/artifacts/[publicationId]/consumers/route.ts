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
import {
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
  recordKFactoryArtifactConsumptionInputSchema,
} from '@/lib/kfactory/artifacts';
import {
  getKFactoryArtifactConsumersForOwner,
  recordKFactoryArtifactConsumptionForOwner,
} from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const PublicationId = z.uuid();

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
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

  const affectedParam = new URL(request.url).searchParams.get('affected');
  let affectedOnly = false;
  if (affectedParam !== null) {
    if (affectedParam !== 'true' && affectedParam !== 'false') {
      return kfactoryErrorResponse(400, 'invalid_request');
    }
    affectedOnly = affectedParam === 'true';
  }

  try {
    const result = await getKFactoryArtifactConsumersForOwner(
      admission.ownerId,
      taskId.data,
      publicationId.data,
      { affectedOnly }
    );
    if (!result) return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse(result);
  } catch {
    console.warn('KFactory artifact consumers read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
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
  const parsed = recordKFactoryArtifactConsumptionInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await recordKFactoryArtifactConsumptionForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      publicationId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'unverified_attempt') {
      return kfactoryErrorResponse(409, 'unverified_attempt');
    }
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory artifact consumption write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
