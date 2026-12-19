import {
  AutoRoutingClassifierAnalyticsResponseSchema,
  AutoRoutingClassifierModelResponseSchema,
  AutoRoutingModeResponseSchema,
  ClientEvalCaseResponseSchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  CUSTOM_ROUTER_ADMIN_DECIDE_PATH,
  CUSTOM_ROUTER_ADMIN_EVAL_CASE_PATH,
  CUSTOM_ROUTER_ADMIN_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_ADMIN_EVAL_RESULT_PATH,
  CustomRouterDecideResponseSchema,
  CustomRouterErrorResponseSchema,
  type AutoRoutingModeOwnerQuery,
  type ClientEvalCaseRequest,
  type ClientEvalPlanRequest,
  type ClientEvalResultUpload,
  type CustomRouterAdminCaller,
  type CustomRouterDecideRequest,
  type CustomRouterErrorCode,
  type UpdateAutoRoutingModeRequest,
  type AutoRoutingAnalyticsPeriod,
} from '@kilocode/auto-routing-contracts';
import { AUTO_ROUTING_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import type * as z from 'zod';
import {
  createWorkerAdminFetch,
  ErrorBodySchema,
  parseRetryAfterSeconds,
  workerAdminCredential,
  WORKER_ADMIN_TIMEOUT_MS,
} from './worker-admin-fetch';

/**
 * Only the web app calls these. Its installed sender (`auto-routing-sender.ts`) sends the route's
 * `auto-routing:admin.read` (GET) or `auto-routing:admin.write` (PUT) STS token.
 */
const fetchAutoRoutingAdmin = createWorkerAdminFetch({
  workerUrl: AUTO_ROUTING_WORKER_URL,
  unconfiguredError: 'Auto routing worker is not configured',
});

export function getAutoRoutingClassifierModel() {
  return fetchAutoRoutingAdmin(
    'adminRead',
    '/admin/classifier-model',
    {
      method: 'GET',
    },
    AutoRoutingClassifierModelResponseSchema
  );
}

export function updateAutoRoutingClassifierModel(model: string | null) {
  return fetchAutoRoutingAdmin(
    'adminWrite',
    '/admin/classifier-model',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
    },
    AutoRoutingClassifierModelResponseSchema
  );
}

export function getAutoRoutingClassifierAnalytics(period: AutoRoutingAnalyticsPeriod) {
  return fetchAutoRoutingAdmin(
    'adminRead',
    `/admin/classifier-analytics?period=${period}`,
    {
      method: 'GET',
    },
    AutoRoutingClassifierAnalyticsResponseSchema
  );
}

export function getAutoRoutingMode(owner: AutoRoutingModeOwnerQuery) {
  const searchParams = new URLSearchParams(owner);
  return fetchAutoRoutingAdmin(
    'adminRead',
    `/admin/routing-mode?${searchParams}`,
    {
      method: 'GET',
    },
    AutoRoutingModeResponseSchema
  );
}

export function updateAutoRoutingMode(owner: UpdateAutoRoutingModeRequest) {
  return fetchAutoRoutingAdmin(
    'adminWrite',
    '/admin/routing-mode',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(owner),
    },
    AutoRoutingModeResponseSchema
  );
}

export type CustomRouterCliFailure = {
  status: number;
  code: CustomRouterErrorCode | null;
  message: string;
  retryAfterSeconds?: number;
};

export type CustomRouterCliResult<T> =
  | { ok: true; body: T }
  | { ok: false; error: CustomRouterCliFailure };

async function postCustomRouterCli<T>(
  route: 'adminRead' | 'adminWrite',
  path: string,
  body: unknown,
  schema: z.ZodType<T>
): Promise<CustomRouterCliResult<T>> {
  const endpoint = parseInternalServiceEndpoint(AUTO_ROUTING_WORKER_URL, path);
  if (!endpoint) {
    return {
      ok: false,
      error: { status: 500, code: null, message: 'Auto routing worker is not configured' },
    };
  }
  const signal = AbortSignal.timeout(WORKER_ADMIN_TIMEOUT_MS);
  const credential = await workerAdminCredential(endpoint, route, signal);
  if (credential.kind !== 'ready') {
    if (signal.aborted) {
      return { ok: false, error: { status: 504, code: null, message: 'Worker request timed out' } };
    }
    return credential.kind === 'unconfigured'
      ? {
          ok: false,
          error: { status: 500, code: null, message: 'Auto routing worker is not configured' },
        }
      : {
          ok: false,
          error: {
            status: 503,
            code: null,
            message: 'No service token for the worker; try again',
          },
        };
  }
  try {
    const response = await fetch(endpoint.toString(), {
      method: 'POST',
      signal,
      headers: {
        authorization: credential.authorization,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      ...(credential.redirect ? { redirect: credential.redirect } : {}),
    });
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers);
    if (!response.ok) {
      const raw: unknown = await response.json().catch((error: unknown) => {
        if (signal.aborted) throw error;
        return undefined;
      });
      const customRouterError = CustomRouterErrorResponseSchema.safeParse(raw);
      if (customRouterError.success) {
        return {
          ok: false,
          error: {
            status: response.status,
            code: customRouterError.data.error.code,
            message: customRouterError.data.error.message,
            ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
          },
        };
      }
      const errorBody = ErrorBodySchema.safeParse(raw);
      return {
        ok: false,
        error: {
          status: response.status,
          code: null,
          message: errorBody.success
            ? [errorBody.data.error, errorBody.data.message].filter(Boolean).join(': ')
            : `Request failed: ${response.status}`,
          ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        },
      };
    }
    return { ok: true, body: schema.parse(await response.json()) };
  } catch (error) {
    if (signal.aborted) {
      return { ok: false, error: { status: 504, code: null, message: 'Worker request timed out' } };
    }
    throw error;
  }
}

export function customRouterCliDecide(
  caller: CustomRouterAdminCaller,
  request: CustomRouterDecideRequest
): Promise<CustomRouterCliResult<z.infer<typeof CustomRouterDecideResponseSchema>>> {
  return postCustomRouterCli(
    'adminWrite',
    CUSTOM_ROUTER_ADMIN_DECIDE_PATH,
    { ...request, caller },
    CustomRouterDecideResponseSchema
  );
}

export function customRouterCliEvalPlan(
  caller: CustomRouterAdminCaller,
  request: ClientEvalPlanRequest
): Promise<CustomRouterCliResult<z.infer<typeof ClientEvalPlanResponseSchema>>> {
  return postCustomRouterCli(
    'adminRead',
    CUSTOM_ROUTER_ADMIN_EVAL_PLAN_PATH,
    { ...request, caller },
    ClientEvalPlanResponseSchema
  );
}

export function customRouterCliEvalCase(
  caller: CustomRouterAdminCaller,
  request: ClientEvalCaseRequest
): Promise<CustomRouterCliResult<z.infer<typeof ClientEvalCaseResponseSchema>>> {
  return postCustomRouterCli(
    'adminRead',
    CUSTOM_ROUTER_ADMIN_EVAL_CASE_PATH,
    { ...request, caller },
    ClientEvalCaseResponseSchema
  );
}

export function customRouterCliEvalResult(
  caller: CustomRouterAdminCaller,
  upload: ClientEvalResultUpload
): Promise<CustomRouterCliResult<z.infer<typeof ClientEvalResultResponseSchema>>> {
  return postCustomRouterCli(
    'adminWrite',
    CUSTOM_ROUTER_ADMIN_EVAL_RESULT_PATH,
    { ...upload, caller },
    ClientEvalResultResponseSchema
  );
}
