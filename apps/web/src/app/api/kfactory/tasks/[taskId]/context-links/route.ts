import { z } from 'zod';
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import {
  createKFactoryContextLinkInputSchema,
  kfactoryContextLinkTargetKindSchema,
  KFactoryContextLinkCursorError,
  MAX_KFACTORY_CONTEXT_LINK_LIST_LIMIT,
  MAX_KFACTORY_CONTEXT_LINK_REQUEST_BYTES,
} from '@/lib/kfactory/context-links';
import {
  createKFactoryContextLinkForOwner,
  listKFactoryContextLinksForOwner,
} from '@/lib/kfactory/handoff-runtime';
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  parseKFactoryRouteIds,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';

const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_CONTEXT_LINK_LIST_LIMIT);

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
  const sourceUnitParam = url.searchParams.get('sourceUnitId');
  let sourceUnitId: string | undefined;
  if (sourceUnitParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(sourceUnitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    sourceUnitId = parsed.data;
  }
  const targetUnitParam = url.searchParams.get('targetUnitId');
  let targetUnitId: string | undefined;
  if (targetUnitParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(targetUnitParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    targetUnitId = parsed.data;
  }
  const targetPublicationParam = url.searchParams.get('targetPublicationId');
  let targetPublicationId: string | undefined;
  if (targetPublicationParam !== null) {
    const parsed = z.uuid().safeParse(targetPublicationParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    targetPublicationId = parsed.data;
  }
  const targetKindParam = url.searchParams.get('targetKind');
  let targetKind: z.infer<typeof kfactoryContextLinkTargetKindSchema> | undefined;
  if (targetKindParam !== null) {
    const parsed = kfactoryContextLinkTargetKindSchema.safeParse(targetKindParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    targetKind = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listKFactoryContextLinksForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId,
      {
        ...(sourceUnitId !== undefined ? { sourceUnitId } : {}),
        ...(targetUnitId !== undefined ? { targetUnitId } : {}),
        ...(targetPublicationId !== undefined ? { targetPublicationId } : {}),
        ...(targetKind !== undefined ? { targetKind } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam !== null ? { cursor: cursorParam } : {}),
      }
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      contextLinks: result.contextLinks,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryContextLinkCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    return kfactoryStorageUnavailable('KFactory context links read unavailable');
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
    schema: createKFactoryContextLinkInputSchema,
    maxBytes: MAX_KFACTORY_CONTEXT_LINK_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await createKFactoryContextLinkForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'link_conflict') return kfactoryErrorResponse(409, 'link_conflict');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    return kfactoryStorageUnavailable('KFactory context link write unavailable');
  }
}
