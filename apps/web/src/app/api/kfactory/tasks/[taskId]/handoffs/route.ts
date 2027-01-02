import { z } from 'zod';
import { kfactoryDocumentUnitIdSchema } from '@/lib/kfactory/documents';
import {
  kfactoryErrorResponse,
  kfactoryHeadNotAllowed,
  kfactoryJsonResponse,
} from '@/lib/kfactory/http';
import { kfactoryHandoffKindSchema } from '@/lib/kfactory/workflows';
import {
  KFactoryHandoffCursorError,
  MAX_KFACTORY_HANDOFF_LIST_LIMIT,
  MAX_KFACTORY_HANDOFF_REQUEST_BYTES,
  publishKFactoryHandoffInputSchema,
} from '@/lib/kfactory/handoffs';
import {
  listKFactoryHandoffsForOwner,
  publishKFactoryHandoffForOwner,
} from '@/lib/kfactory/handoff-runtime';
import {
  admitKFactoryRoute,
  kfactoryStorageUnavailable,
  parseKFactoryRouteIds,
  validateKFactoryWriteRequest,
} from '@/lib/kfactory/route-handlers';

const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_HANDOFF_LIST_LIMIT);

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
  const unitIdParam = url.searchParams.get('unitId');
  let unitId: string | undefined;
  if (unitIdParam !== null) {
    const parsed = kfactoryDocumentUnitIdSchema.safeParse(unitIdParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    unitId = parsed.data;
  }
  const kindParam = url.searchParams.get('kind');
  let kind: z.infer<typeof kfactoryHandoffKindSchema> | undefined;
  if (kindParam !== null) {
    const parsed = kfactoryHandoffKindSchema.safeParse(kindParam);
    if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');
    kind = parsed.data;
  }
  const cursorParam = url.searchParams.get('cursor');

  try {
    const result = await listKFactoryHandoffsForOwner(
      admitted.admission.ownerId,
      parsedIds.ids.taskId,
      {
        ...(unitId !== undefined ? { unitId } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam !== null ? { cursor: cursorParam } : {}),
      }
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      handoffs: result.handoffs,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryHandoffCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    return kfactoryStorageUnavailable('KFactory handoffs read unavailable');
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
    schema: publishKFactoryHandoffInputSchema,
    maxBytes: MAX_KFACTORY_HANDOFF_REQUEST_BYTES,
  });
  if (!validated.ok) return validated.response;

  try {
    const result = await publishKFactoryHandoffForOwner(
      validated.admission.ownerId,
      validated.admission.actorUserId,
      validated.ids.taskId,
      validated.idempotencyKey,
      validated.body
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'wrong_producer') return kfactoryErrorResponse(409, 'wrong_producer');
    if (result.status === 'stale_version') return kfactoryErrorResponse(409, 'stale_version');
    if (result.status === 'unverified_attempt') {
      return kfactoryErrorResponse(409, 'unverified_attempt');
    }
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    return kfactoryStorageUnavailable('KFactory handoff write unavailable');
  }
}
