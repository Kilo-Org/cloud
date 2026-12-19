import 'server-only';
import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  ClientEvalCaseRequestSchema,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanRequestSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  ClientEvalResultUploadSchema,
  CustomRouterDecideRequestSchema,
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
import type { User } from '@kilocode/db/schema';
import { AUTO_ROUTING_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { untilAborted } from '@/lib/bounded-service-fetch';
import type * as z from 'zod';

const REQUEST_TIMEOUT_MS = 60_000;

export type AutoRoutingCliFailure = 'timeout' | 'unavailable' | 'invalid_response' | 'worker';

/** A failure from the auto-routing worker or its transport, before it becomes a TRPCError. */
export class AutoRoutingCliError extends Error {
  readonly failure: AutoRoutingCliFailure;
  readonly workerCode: CustomRouterErrorCode | undefined;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    options: {
      failure: AutoRoutingCliFailure;
      workerCode?: CustomRouterErrorCode;
      status?: number;
      retryAfterSeconds?: number;
    }
  ) {
    super(message);
    this.name = 'AutoRoutingCliError';
    this.failure = options.failure;
    this.workerCode = options.workerCode;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export type AutoRoutingCliRequestOptions = {
  user: User;
  organizationId?: string;
};

function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function workerEndpoint(path: string): URL {
  const endpoint = parseInternalServiceEndpoint(AUTO_ROUTING_WORKER_URL, path);
  if (endpoint === null) {
    throw new AutoRoutingCliError('Auto-routing worker is not configured', {
      failure: 'unavailable',
    });
  }
  return endpoint;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function timeoutError(): AutoRoutingCliError {
  return new AutoRoutingCliError('Auto-routing worker timed out. Try again.', {
    failure: 'timeout',
  });
}

async function readWorkerError(
  response: Response,
  signal: AbortSignal
): Promise<AutoRoutingCliError> {
  const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'));
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (isTimeoutError(error) || signal.aborted) return timeoutError();
    payload = undefined;
  }
  const parsed = CustomRouterErrorResponseSchema.safeParse(payload);
  if (parsed.success) {
    return new AutoRoutingCliError(parsed.data.error.message, {
      failure: 'worker',
      workerCode: parsed.data.error.code,
      status: response.status,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    });
  }
  return new AutoRoutingCliError(`Auto-routing worker returned HTTP ${response.status}`, {
    failure: 'worker',
    status: response.status,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
}

async function postJson<T>(
  path: string,
  body: unknown,
  responseSchema: z.ZodType<T>,
  options: AutoRoutingCliRequestOptions
): Promise<T> {
  const url = workerEndpoint(path);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let token: string;
  try {
    token = await untilAborted(
      generateApiToken(
        options.user,
        options.organizationId ? { organizationId: options.organizationId } : undefined,
        { expiresIn: TOKEN_EXPIRY.fiveMinutes }
      ),
      signal
    );
  } catch (error) {
    if (isTimeoutError(error) || signal.aborted) throw timeoutError();
    throw new AutoRoutingCliError('Could not authenticate with the auto-routing worker', {
      failure: 'unavailable',
    });
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(options.organizationId === undefined
          ? {}
          : { [AUTO_ROUTING_ORGANIZATION_HEADER]: options.organizationId }),
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
  } catch (error) {
    if (isTimeoutError(error) || signal.aborted) throw timeoutError();
    throw new AutoRoutingCliError('Auto-routing worker is unavailable. Try again.', {
      failure: 'unavailable',
    });
  }

  if (!response.ok) throw await readWorkerError(response, signal);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (isTimeoutError(error) || signal.aborted) throw timeoutError();
    throw new AutoRoutingCliError('Auto-routing worker returned an invalid response', {
      failure: 'invalid_response',
      status: response.status,
    });
  }
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AutoRoutingCliError('Auto-routing worker returned an invalid response', {
      failure: 'invalid_response',
      status: response.status,
    });
  }
  return parsed.data;
}

export async function decideCustomRouterCli(
  request: CustomRouterDecideRequest,
  options: AutoRoutingCliRequestOptions
): Promise<CustomRouterDecideResponse> {
  return postJson(
    CUSTOM_ROUTER_DECIDE_PATH,
    CustomRouterDecideRequestSchema.parse(request),
    CustomRouterDecideResponseSchema,
    options
  );
}

export async function planCustomRouterCliEval(
  request: ClientEvalPlanRequest,
  options: AutoRoutingCliRequestOptions
): Promise<ClientEvalPlanResponse> {
  return postJson(
    CUSTOM_ROUTER_EVAL_PLAN_PATH,
    ClientEvalPlanRequestSchema.parse(request),
    ClientEvalPlanResponseSchema,
    options
  );
}

export async function getCustomRouterCliEvalCase(
  request: ClientEvalCaseRequest,
  options: AutoRoutingCliRequestOptions
): Promise<ClientEvalCaseResponse> {
  return postJson(
    CUSTOM_ROUTER_EVAL_CASE_PATH,
    ClientEvalCaseRequestSchema.parse(request),
    ClientEvalCaseResponseSchema,
    options
  );
}

export async function uploadCustomRouterCliEvalResult(
  request: ClientEvalResultUpload,
  options: AutoRoutingCliRequestOptions
): Promise<ClientEvalResultResponse> {
  return postJson(
    CUSTOM_ROUTER_EVAL_RESULT_PATH,
    ClientEvalResultUploadSchema.parse(request),
    ClientEvalResultResponseSchema,
    options
  );
}
