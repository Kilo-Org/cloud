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
  KFactoryMessageCursorError,
  MAX_KFACTORY_MESSAGE_LIST_LIMIT,
  MAX_KFACTORY_MESSAGE_REQUEST_BYTES,
  createKFactoryMessageInputSchema,
  kfactoryMessageKindSchema,
  kfactoryMessageUnitIdSchema,
  type ListKFactoryMessagesInput,
} from '@/lib/kfactory/messages';
import {
  createKFactoryMessageForOwner,
  listKFactoryMessagesForOwner,
} from '@/lib/kfactory/runtime';

const TaskId = z.uuid();
const ListLimit = z.coerce.number().int().min(1).max(MAX_KFACTORY_MESSAGE_LIST_LIMIT);
const allowedQueryParameters = new Set([
  'kind',
  'sourceUnitId',
  'targetUnitId',
  'threadId',
  'replyToMessageId',
  'openQuestions',
  'limit',
  'cursor',
]);

type ParsedListQuery = { status: 'ok'; input: ListKFactoryMessagesInput } | { status: 'invalid' };

function parseListQuery(searchParams: URLSearchParams): ParsedListQuery {
  const values = new Map<string, string>();
  for (const key of searchParams.keys()) {
    if (!allowedQueryParameters.has(key)) return { status: 'invalid' };
    const entries = searchParams.getAll(key);
    if (entries.length !== 1) return { status: 'invalid' };
    values.set(key, entries[0] ?? '');
  }

  const input: ListKFactoryMessagesInput = {};
  const kindParam = values.get('kind');
  if (kindParam !== undefined) {
    const parsed = kfactoryMessageKindSchema.safeParse(kindParam);
    if (!parsed.success) return { status: 'invalid' };
    input.kind = parsed.data;
  }
  const sourceUnitIdParam = values.get('sourceUnitId');
  if (sourceUnitIdParam !== undefined) {
    const parsed = kfactoryMessageUnitIdSchema.safeParse(sourceUnitIdParam);
    if (!parsed.success) return { status: 'invalid' };
    input.sourceUnitId = parsed.data;
  }
  const targetUnitIdParam = values.get('targetUnitId');
  if (targetUnitIdParam !== undefined) {
    const parsed = kfactoryMessageUnitIdSchema.safeParse(targetUnitIdParam);
    if (!parsed.success) return { status: 'invalid' };
    input.targetUnitId = parsed.data;
  }
  const threadIdParam = values.get('threadId');
  if (threadIdParam !== undefined) {
    const parsed = z.uuid().safeParse(threadIdParam);
    if (!parsed.success) return { status: 'invalid' };
    input.threadId = parsed.data;
  }
  const replyToMessageIdParam = values.get('replyToMessageId');
  if (replyToMessageIdParam !== undefined) {
    const parsed = z.uuid().safeParse(replyToMessageIdParam);
    if (!parsed.success) return { status: 'invalid' };
    input.replyToMessageId = parsed.data;
  }
  const openQuestionsParam = values.get('openQuestions');
  if (openQuestionsParam !== undefined) {
    if (openQuestionsParam === 'true') input.openQuestions = true;
    else if (openQuestionsParam === 'false') input.openQuestions = false;
    else return { status: 'invalid' };
  }
  const limitParam = values.get('limit');
  if (limitParam !== undefined) {
    const parsed = ListLimit.safeParse(limitParam);
    if (!parsed.success) return { status: 'invalid' };
    input.limit = parsed.data;
  }
  const cursorParam = values.get('cursor');
  if (cursorParam !== undefined) input.cursor = cursorParam;
  return { status: 'ok', input };
}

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

  const query = parseListQuery(new URL(request.url).searchParams);
  if (query.status !== 'ok') return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await listKFactoryMessagesForOwner(admission.ownerId, taskId.data, query.input);
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    return kfactoryJsonResponse({
      messages: result.messages,
      nextCursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof KFactoryMessageCursorError) {
      return kfactoryErrorResponse(400, 'invalid_cursor');
    }
    console.warn('KFactory messages read unavailable');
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
    body = await readOptionalKFactoryJsonBody(request, MAX_KFACTORY_MESSAGE_REQUEST_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return kfactoryErrorResponse(413, 'payload_too_large');
    }
    throw error;
  }
  if (body.status !== 'json') return kfactoryErrorResponse(400, 'invalid_request');
  const parsed = createKFactoryMessageInputSchema.safeParse(body.value);
  if (!parsed.success) return kfactoryErrorResponse(400, 'invalid_request');

  try {
    const result = await createKFactoryMessageForOwner(
      admission.ownerId,
      admission.actorUserId,
      taskId.data,
      idempotencyKey.data,
      parsed.data
    );
    if (result.status === 'invalid_request') return kfactoryErrorResponse(400, 'invalid_request');
    if (result.status === 'not_found') return kfactoryErrorResponse(404, 'not_found');
    if (result.status === 'conflict') return kfactoryErrorResponse(409, 'idempotency_conflict');
    return kfactoryJsonResponse(result.response, {
      status: result.status === 'applied' ? 201 : 200,
    });
  } catch {
    console.warn('KFactory message write unavailable');
    return kfactoryErrorResponse(503, 'unavailable');
  }
}
