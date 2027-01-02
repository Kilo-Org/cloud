import { z } from 'zod';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitKFactoryApiRequest, type KFactoryApiAdmission } from '@/lib/kfactory/api-access';
import { kfactorySafeErrorFields } from '@/lib/kfactory/database';
import {
  kfactoryBrowserWriteRefusal,
  kfactoryErrorResponse,
  kfactoryJsonResponse,
  readOptionalKFactoryJsonBody,
} from '@/lib/kfactory/http';
import { kfactoryIdempotencyKeySchema } from '@/lib/kfactory/idempotency';

export type KFactoryAdmittedRequest = Extract<KFactoryApiAdmission, { allowed: true }>;

export type KFactoryRouteFailure = { ok: false; response: Response };

type KFactoryBodyMode = 'required' | 'optional-json' | 'optional-or-empty';

const KFactoryRouteUuid = z.uuid();

export async function admitKFactoryRoute(
  request: Request
): Promise<{ ok: true; admission: KFactoryAdmittedRequest } | KFactoryRouteFailure> {
  const admission = await admitKFactoryApiRequest(request);
  if (!admission.allowed) return { ok: false, response: admission.response };
  return { ok: true, admission };
}

export async function admitKFactoryWriteRoute(
  request: Request
): Promise<{ ok: true; admission: KFactoryAdmittedRequest } | KFactoryRouteFailure> {
  const admitted = await admitKFactoryRoute(request);
  if (!admitted.ok) return admitted;
  const writeRefusal = kfactoryBrowserWriteRefusal(request, admitted.admission.credential);
  if (writeRefusal) return { ok: false, response: writeRefusal };
  return admitted;
}

export async function parseKFactoryRouteIds<const K extends string>(
  params: Promise<Record<string, string>>,
  keys: readonly K[]
): Promise<{ ok: true; ids: Record<K, string> } | KFactoryRouteFailure> {
  const resolved = await params;
  const ids = {} as Record<K, string>;
  for (const key of keys) {
    const parsed = KFactoryRouteUuid.safeParse(resolved[key]);
    if (!parsed.success) return { ok: false, response: kfactoryErrorResponse(404, 'not_found') };
    ids[key] = parsed.data;
  }
  return { ok: true, ids };
}

export async function validateKFactoryWriteRequest<
  const K extends string = never,
  TSchema extends z.ZodType = z.ZodType,
  TIdempotency extends 'required' | 'none' = 'required',
>({
  request,
  params,
  paramKeys = [] as readonly K[],
  schema,
  maxBytes,
  bodyMode = 'required',
  emptyValue,
  idempotency,
}: {
  request: Request;
  params?: Promise<Record<string, string>>;
  paramKeys?: readonly K[];
  schema: TSchema;
  maxBytes: number;
  bodyMode?: KFactoryBodyMode;
  emptyValue?: unknown;
  idempotency?: TIdempotency;
}): Promise<
  | {
      ok: true;
      admission: KFactoryAdmittedRequest;
      ids: Record<K, string>;
      idempotencyKey: TIdempotency extends 'required' ? string : undefined;
      body: z.infer<TSchema>;
    }
  | KFactoryRouteFailure
> {
  const admitted = await admitKFactoryWriteRoute(request);
  if (!admitted.ok) return admitted;

  let ids = {} as Record<K, string>;
  if (params) {
    const parsedIds = await parseKFactoryRouteIds(params, paramKeys);
    if (!parsedIds.ok) return parsedIds;
    ids = parsedIds.ids;
  }

  let idempotencyKey: string | undefined;
  if (idempotency !== 'none') {
    const parsedKey = kfactoryIdempotencyKeySchema.safeParse(
      request.headers.get('idempotency-key')
    );
    if (!parsedKey.success) {
      return { ok: false, response: kfactoryErrorResponse(400, 'invalid_idempotency_key') };
    }
    idempotencyKey = parsedKey.data;
  }

  let rawBody: unknown;
  if (bodyMode === 'required') {
    try {
      rawBody = await readBoundedJson(request, maxBytes);
    } catch (error) {
      if (error instanceof BoundedJsonTooLargeError) {
        return { ok: false, response: kfactoryErrorResponse(413, 'payload_too_large') };
      }
      throw error;
    }
  } else {
    let optionalBody: Awaited<ReturnType<typeof readOptionalKFactoryJsonBody>>;
    try {
      optionalBody = await readOptionalKFactoryJsonBody(request, maxBytes);
    } catch (error) {
      if (error instanceof BoundedJsonTooLargeError) {
        return { ok: false, response: kfactoryErrorResponse(413, 'payload_too_large') };
      }
      throw error;
    }
    if (optionalBody.status === 'invalid') {
      return { ok: false, response: kfactoryErrorResponse(400, 'invalid_request') };
    }
    if (optionalBody.status === 'empty') {
      if (bodyMode === 'optional-or-empty') {
        const parsedEmpty = schema.safeParse(emptyValue);
        if (!parsedEmpty.success) {
          return { ok: false, response: kfactoryErrorResponse(400, 'invalid_request') };
        }
        return {
          ok: true,
          admission: admitted.admission,
          ids,
          idempotencyKey: idempotencyKey as TIdempotency extends 'required' ? string : undefined,
          body: parsedEmpty.data,
        };
      }
      return { ok: false, response: kfactoryErrorResponse(400, 'invalid_request') };
    }
    rawBody = optionalBody.value;
  }

  const parsedBody = schema.safeParse(rawBody);
  if (!parsedBody.success) {
    return { ok: false, response: kfactoryErrorResponse(400, 'invalid_request') };
  }

  return {
    ok: true,
    admission: admitted.admission,
    ids,
    idempotencyKey: idempotencyKey as TIdempotency extends 'required' ? string : undefined,
    body: parsedBody.data,
  };
}

export function kfactoryStorageUnavailable(
  warning: string,
  options?: { route: string; operation: 'read' | 'write'; error: unknown }
): Response {
  if (options) {
    console.warn(warning, {
      route: options.route,
      operation: options.operation,
      ...kfactorySafeErrorFields(options.error),
    });
  } else {
    console.warn(warning);
  }
  return kfactoryErrorResponse(503, 'unavailable');
}

type KFactoryArtifactDecisionOutcome =
  | { status: 'not_found' }
  | { status: 'stale_acceptance' }
  | { status: 'already_accepted' }
  | { status: 'not_accepted' }
  | { status: 'conflict' }
  | { status: 'applied' | 'replayed'; response: unknown };

export async function handleKFactoryArtifactDecision<TSchema extends z.ZodType>({
  request,
  params,
  schema,
  maxBytes,
  warning,
  decide,
}: {
  request: Request;
  params: Promise<{ taskId: string; publicationId: string }>;
  schema: TSchema;
  maxBytes: number;
  warning: string;
  decide: (context: {
    ownerId: string;
    actorUserId: string;
    taskId: string;
    publicationId: string;
    idempotencyKey: string;
    input: z.infer<TSchema>;
  }) => Promise<KFactoryArtifactDecisionOutcome>;
}): Promise<Response> {
  const validated = await validateKFactoryWriteRequest({
    request,
    params,
    paramKeys: ['taskId', 'publicationId'],
    schema,
    maxBytes,
  });
  if (!validated.ok) return validated.response;

  const { admission, ids, idempotencyKey, body } = validated;
  try {
    const result = await decide({
      ownerId: admission.ownerId,
      actorUserId: admission.actorUserId,
      taskId: ids.taskId,
      publicationId: ids.publicationId,
      idempotencyKey,
      input: body,
    });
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
    return kfactoryStorageUnavailable(warning);
  }
}
