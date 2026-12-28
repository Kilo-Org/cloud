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
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import { kfactoryWorkflowNameSchema } from '@/lib/kfactory/workflows';
import {
  KFactoryArtifactCursorError,
  MAX_KFACTORY_ARTIFACT_LIST_LIMIT,
  MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
  publishKFactoryArtifactInputSchema,
} from '@/lib/kfactory/artifacts';
import {
  listKFactoryArtifactsForOwner,
  publishKFactoryArtifactForOwner,
} from '@/lib/kfactory/handoff-runtime';

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_ARTIFACT_LIST_LIMIT);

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

  const url = new URL(request.url);
  const limitParam = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitParam !== null) {
    const parsed = ListLimit.safeParse(limitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    limit = parsed.data;
  }
  const producerUnitParam = url.searchParams.get('producerUnitId');
  let producerUnitId: string | undefined;
  if (producerUnitParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(producerUnitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    producerUnitId = parsed.data;
  }
  const consumerUnitParam = url.searchParams.get('consumerUnitId');
  let consumerUnitId: string | undefined;
  if (consumerUnitParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(consumerUnitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    consumerUnitId = parsed.data;
  }
  const documentIdParam = url.searchParams.get('documentId');
  let documentId: string | undefined;
  if (documentIdParam !== null) {
    const parsed = z.uuid().safeParse(documentIdParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    documentId = parsed.data;
  }
  const roleParam = url.searchParams.get('role');
  let role: string | undefined;
  if (roleParam !== null) {
    const parsed = kfactoryWorkflowNameSchema.safeParse(roleParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    role = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listKFactoryArtifactsForOwner(admission.ownerId, taskId.data, {
      ...(producerUnitId !== undefined ? { producerUnitId } : {}),
      ...(consumerUnitId !== undefined ? { consumerUnitId } : {}),
      ...(documentId !== undefined ? { documentId } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      artifacts: result.artifacts,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryArtifactCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory artifacts read unavailable');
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

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_KFACTORY_ARTIFACT_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = publishKFactoryArtifactInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await publishKFactoryArtifactForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'wrong_producer') return kfactoryErrorResponse(409, 'wrong_producer');
    if (result.status === 'document_retired') {
      return kfactoryErrorResponse(409, 'document_retired');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory artifact write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
