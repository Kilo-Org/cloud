import 'server-only';

import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  CustomRouterDecideResponseSchema,
  CustomRouterErrorResponseSchema,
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
import type { ZodType } from 'zod';

export type CustomRouterCliErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'PRECONDITION_FAILED'
  | 'TOO_MANY_REQUESTS'
  | 'CONFLICT'
  | 'INTERNAL_SERVER_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'BAD_GATEWAY';

export class CustomRouterCliError extends Error {
  readonly code: CustomRouterCliErrorCode;

  constructor(code: CustomRouterCliErrorCode, message: string) {
    super(message);
    this.name = 'CustomRouterCliError';
    this.code = code;
  }
}

export type CustomRouterCliContext = {
  authorization: string;
  organizationId?: string;
};

const WORKER_ERROR_CODES: Record<CustomRouterErrorCode, CustomRouterCliErrorCode> = {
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

const UNEXPECTED_RESPONSE = 'Unexpected response from the auto-routing worker';

function requireBearerAuthorization(authorization: string): void {
  if (!/^Bearer\s+\S+$/i.test(authorization.trim())) {
    throw new CustomRouterCliError(
      'UNAUTHORIZED',
      'A non-empty Authorization bearer token is required'
    );
  }
}

async function postToWorker<T>(
  context: CustomRouterCliContext,
  path: string,
  request: unknown,
  responseSchema: ZodType<T>
): Promise<T> {
  requireBearerAuthorization(context.authorization);
  const endpoint = parseInternalServiceEndpoint(AUTO_ROUTING_WORKER_URL, path);
  if (!endpoint) {
    throw new CustomRouterCliError('SERVICE_UNAVAILABLE', 'Auto-routing worker is not configured');
  }

  const headers: Record<string, string> = {
    authorization: context.authorization,
    'content-type': 'application/json',
  };
  const organizationId = context.organizationId?.toLowerCase();
  if (organizationId) headers[AUTO_ROUTING_ORGANIZATION_HEADER] = organizationId;

  let response: Response;
  try {
    response = await fetch(endpoint.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      redirect: 'error',
    });
  } catch {
    throw new CustomRouterCliError('SERVICE_UNAVAILABLE', 'Auto-routing worker is unavailable');
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CustomRouterCliError('BAD_GATEWAY', UNEXPECTED_RESPONSE);
  }

  if (!response.ok) {
    const parsedError = CustomRouterErrorResponseSchema.safeParse(body);
    if (!parsedError.success) {
      throw new CustomRouterCliError('BAD_GATEWAY', UNEXPECTED_RESPONSE);
    }
    throw new CustomRouterCliError(
      WORKER_ERROR_CODES[parsedError.data.error.code],
      parsedError.data.error.message
    );
  }

  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) {
    throw new CustomRouterCliError('BAD_GATEWAY', UNEXPECTED_RESPONSE);
  }
  return parsed.data;
}

export function customRouterDecide(
  context: CustomRouterCliContext,
  request: CustomRouterDecideRequest
): Promise<CustomRouterDecideResponse> {
  return postToWorker(
    context,
    CUSTOM_ROUTER_DECIDE_PATH,
    request,
    CustomRouterDecideResponseSchema
  );
}

export function customRouterEvalPlan(
  context: CustomRouterCliContext,
  request: ClientEvalPlanRequest
): Promise<ClientEvalPlanResponse> {
  return postToWorker(context, CUSTOM_ROUTER_EVAL_PLAN_PATH, request, ClientEvalPlanResponseSchema);
}

export function customRouterEvalCase(
  context: CustomRouterCliContext,
  request: ClientEvalCaseRequest
): Promise<ClientEvalCaseResponse> {
  return postToWorker(context, CUSTOM_ROUTER_EVAL_CASE_PATH, request, ClientEvalCaseResponseSchema);
}

export function customRouterEvalResult(
  context: CustomRouterCliContext,
  request: ClientEvalResultUpload
): Promise<ClientEvalResultResponse> {
  return postToWorker(
    context,
    CUSTOM_ROUTER_EVAL_RESULT_PATH,
    request,
    ClientEvalResultResponseSchema
  );
}
