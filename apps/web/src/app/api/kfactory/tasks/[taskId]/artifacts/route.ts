import { z } from 'zod';
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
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
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  parseKFactoryRouteIds,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';

const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_ARTIFACT_LIST_LIMIT);

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, POST, OPTIONS');
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted.response;

  const parsedIds = await parseKFactoryRouteIds(params, ['taskId']);
  if (!parsedIds.ok) return parsedIds.response;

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
    const result = await listKFactoryArtifactsForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId,
      {
        ...(producerUnitId !== undefined ? { producerUnitId } : {}),
        ...(consumerUnitId !== undefined ? { consumerUnitId } : {}),
        ...(documentId !== undefined ? { documentId } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam !== null ? { cursor: cursorParam } : {}),
      }
    );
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
    return kfactoryStorageUnavailable('KFactory artifacts read unavailable');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ taskId: string }> }
): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId'],
    schema: publishKFactoryArtifactInputSchema,
    maxBytes: MAX_KFACTORY_ARTIFACT_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await publishKFactoryArtifactForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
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
    return kfactoryStorageUnavailable('KFactory artifact write unavailable');
  }
}
