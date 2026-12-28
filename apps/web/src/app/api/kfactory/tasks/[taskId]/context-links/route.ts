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

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_CONTEXT_LINK_LIST_LIMIT);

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
    const result = await listKFactoryContextLinksForOwner(admission.ownerId, taskId.data, {
      ...(sourceUnitId !== undefined ? { sourceUnitId } : {}),
      ...(targetUnitId !== undefined ? { targetUnitId } : {}),
      ...(targetPublicationId !== undefined ? { targetPublicationId } : {}),
      ...(targetKind !== undefined ? { targetKind } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursorParam !== null ? { cursor: cursorParam } : {}),
    });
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
    console.warn('KFactory context links read unavailable');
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
    body = await readBoundedJson(request, MAX_KFACTORY_CONTEXT_LINK_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  const parsed = createKFactoryContextLinkInputSchema.safeParse(body);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await createKFactoryContextLinkForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'link_conflict') return kfactoryErrorResponse(409, 'link_conflict');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory context link write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
