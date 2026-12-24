import { z } from 'zod';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import { listKFactoryArtifactConsumptionsForOwner } from '@/lib/kfactory/handoff-runtime';
import {
  KFactoryConsumptionCursorError,
  MAX_KFACTORY_ARTIFACT_LIST_LIMIT,
} from '@/lib/kfactory/artifacts';

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_ARTIFACT_LIST_LIMIT);

export function HEAD(): Response {
  return kfactoryHeadNotAllowed('GET, OPTIONS');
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
  const publicationIdParam = url.searchParams.get('publicationId');
  let publicationId: string | undefined;
  if (publicationIdParam !== null) {
    const parsed = z.uuid().safeParse(publicationIdParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    publicationId = parsed.data;
  }
  const currentParam = url.searchParams.get('current');
  let currentOnly: boolean | undefined;
  if (currentParam !== null) {
    if (currentParam !== 'true' && currentParam !== 'false') {
      return kfactoryErrorResponse(400, 'invalid_request');
    }
    currentOnly = currentParam === 'true';
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listKFactoryArtifactConsumptionsForOwner(admission.ownerId, taskId.data, {
      ...(consumerUnitId !== undefined ? { consumerUnitId } : {}),
      ...(documentId !== undefined ? { documentId } : {}),
      ...(publicationId !== undefined ? { publicationId } : {}),
      ...(currentOnly !== undefined ? { currentOnly } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      consumptions: result.consumptions,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryConsumptionCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory artifact consumptions read unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
