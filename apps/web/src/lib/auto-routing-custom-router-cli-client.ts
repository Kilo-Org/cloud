import 'server-only';

import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  CustomRouterErrorResponseSchema,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  CustomRouterDecideResponseSchema,
  type ClientEvalCaseRequest,
  type ClientEvalCaseResponse,
  type ClientEvalPlanRequest,
  type ClientEvalPlanResponse,
  type ClientEvalResultResponse,
  type ClientEvalResultUpload,
  type CustomRouterDecideRequest,
  type CustomRouterDecideResponse,
  type CustomRouterErrorCode,
} from '@kilocode/auto-routing-contracts';
import { AUTO_ROUTING_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { RetryAfterError } from '@kilocode/web-shared/lib/trpc/transport';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { TRPCError } from '@trpc/server';
import type * as z from 'zod';

const REQUEST_TIMEOUT_MS = 30_000;

const ERROR_CODE_TRPC_CODES: Record<CustomRouterErrorCode, TRPCError['code']> = {
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  router_not_found: 'NOT_FOUND',
  invalid_request: 'BAD_REQUEST',
  insufficient_balance: 'PRECONDITION_FAILED',
  quota_exceeded: 'TOO_MANY_REQUESTS',
  custom_router_unavailable: 'PRECONDITION_FAILED',
  stale_engine_identity: 'CONFLICT',
  internal_error: 'INTERNAL_SERVER_ERROR',
};

const STATUS_TRPC_CODES: Record<number, TRPCError['code']> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  402: 'PRECONDITION_FAILED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'PRECONDITION_FAILED',
  429: 'TOO_MANY_REQUESTS',
};

export type CustomRouterCliCaller = {
  authorization: string | null;
  organizationId: string | null;
};

export type CustomRouterCliOptions = {
  workerUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function trpcCodeForWorkerError(
  status: number,
  code: CustomRouterErrorCode | undefined
): TRPCError['code'] {
  if (status === 408 || status === 504) return 'TIMEOUT';
  if (status === 502 || status === 503) return 'SERVICE_UNAVAILABLE';
  if (code !== undefined) return ERROR_CODE_TRPC_CODES[code];
  return STATUS_TRPC_CODES[status] ?? 'INTERNAL_SERVER_ERROR';
}

function retryAfterSecondsFromHeader(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function retryAfterSecondsUntil(retryAt: string | undefined, now = Date.now()): number | undefined {
  if (retryAt === undefined) return undefined;
  const at = Date.parse(retryAt);
  if (!Number.isFinite(at)) return undefined;
  const seconds = Math.ceil((at - now) / 1000);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function workerError(response: Response, value: unknown): TRPCError {
  const parsed = CustomRouterErrorResponseSchema.safeParse(value);
  const issue = parsed.success ? parsed.data.error : undefined;
  const retryAt = issue?.retryAt;
  const retryAfterSeconds =
    retryAfterSecondsFromHeader(response.headers.get('retry-after')) ??
    retryAfterSecondsUntil(retryAt);
  const cause =
    retryAfterSeconds === undefined && retryAt === undefined
      ? undefined
      : new RetryAfterError(retryAfterSeconds, retryAt);
  return new TRPCError({
    code: trpcCodeForWorkerError(response.status, issue?.code),
    message: issue?.message ?? `Auto routing worker request failed (${response.status})`,
    ...(cause === undefined ? {} : { cause }),
  });
}

function timeoutError(): TRPCError {
  return new TRPCError({ code: 'TIMEOUT', message: 'Auto routing worker request timed out' });
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

function withoutOrganizationId(body: object): object {
  if (!('organizationId' in body)) return body;
  const copy = { ...(body as Record<string, unknown>) };
  delete copy.organizationId;
  return copy;
}

async function postCustomRouterCli<T>(
  path: string,
  body: object,
  responseSchema: z.ZodType<T>,
  caller: CustomRouterCliCaller,
  options: CustomRouterCliOptions
): Promise<T> {
  if (extractBearerToken(caller.authorization) === null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  const endpoint = parseInternalServiceEndpoint(options.workerUrl ?? AUTO_ROUTING_WORKER_URL, path);
  if (endpoint === null || endpoint.username !== '' || endpoint.password !== '') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Auto routing worker is not configured',
    });
  }

  const organizationId = caller.organizationId?.toLowerCase() || null;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: caller.authorization ?? '',
    ...(organizationId === null ? {} : { [AUTO_ROUTING_ORGANIZATION_HEADER]: organizationId }),
  };

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(endpoint.toString(), {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(withoutOrganizationId(body)),
      signal: timeoutSignal,
    });
  } catch (error) {
    if (isTimeout(error)) throw timeoutError();
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Auto routing worker is unavailable',
    });
  }

  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    if (isTimeout(error) || timeoutSignal.aborted) throw timeoutError();
    value = undefined;
  }
  if (!response.ok) throw workerError(response, value);
  if (value === undefined) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Auto routing worker returned an invalid response',
    });
  }
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Auto routing worker returned an invalid response',
    });
  }
  return parsed.data;
}

export function customRouterDecideWithWorker(
  body: CustomRouterDecideRequest,
  caller: CustomRouterCliCaller,
  options: CustomRouterCliOptions = {}
): Promise<CustomRouterDecideResponse> {
  return postCustomRouterCli(
    CUSTOM_ROUTER_DECIDE_PATH,
    body,
    CustomRouterDecideResponseSchema,
    caller,
    options
  );
}

export function customRouterEvalPlanWithWorker(
  body: ClientEvalPlanRequest,
  caller: CustomRouterCliCaller,
  options: CustomRouterCliOptions = {}
): Promise<ClientEvalPlanResponse> {
  return postCustomRouterCli(
    CUSTOM_ROUTER_EVAL_PLAN_PATH,
    body,
    ClientEvalPlanResponseSchema,
    caller,
    options
  );
}

export function customRouterEvalCaseWithWorker(
  body: ClientEvalCaseRequest,
  caller: CustomRouterCliCaller,
  options: CustomRouterCliOptions = {}
): Promise<ClientEvalCaseResponse> {
  return postCustomRouterCli(
    CUSTOM_ROUTER_EVAL_CASE_PATH,
    body,
    ClientEvalCaseResponseSchema,
    caller,
    options
  );
}

export function customRouterEvalResultWithWorker(
  body: ClientEvalResultUpload,
  caller: CustomRouterCliCaller,
  options: CustomRouterCliOptions = {}
): Promise<ClientEvalResultResponse> {
  return postCustomRouterCli(
    CUSTOM_ROUTER_EVAL_RESULT_PATH,
    body,
    ClientEvalResultResponseSchema,
    caller,
    options
  );
}
