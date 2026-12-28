import 'server-only';

import {
  BENCHMARK_ADMISSION_HEADER,
  BENCHMARK_CASE_INFERENCE_STS_PATH,
  BENCHMARK_MODEL_REQUEST_ID_HEADER,
  BENCHMARK_USAGE_ID_HEADER,
  BenchmarkInferenceApiSchema,
  type BenchmarkGatewayAssignment,
  type BenchmarkCaseInferenceMisconfigured,
  type BenchmarkInferenceApi,
} from '@kilocode/auto-routing-contracts';
import { NextRequest } from 'next/server';
import { STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE } from '@kilocode/sts-contracts';
import { BENCHMARK_BOT } from '@kilocode/uts-contracts';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import { LLM_PROXY_API_PATHS } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-request';
import type { BenchmarkCaseContext } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import {
  benchmarkRefusalResponse,
  readBenchmarkAssignment,
  type BenchmarkAssignmentVerification,
  verifyBenchmarkAssignment,
} from '@kilocode/web-shared/lib/ai-gateway/benchmark-case-admission';
import {
  INFERENCE_BODY_LIMIT,
  readRequestJson,
} from '@kilocode/web-shared/lib/ai-gateway/bounded-request-body';
import { requestTooLargeResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { platformForwardedFor } from '@kilocode/web-shared/lib/http/forwarded-hop';
import { productionStsRoute } from './production-sts-route';

export { BENCHMARK_CASE_INFERENCE_STS_PATH };

const route = productionStsRoute({
  scopeContract: STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE,
  path: BENCHMARK_CASE_INFERENCE_STS_PATH,
  observationLabel: 'benchmark_case_inference',
});
const { scope, metadataUrl } = route;

export function handleBenchmarkCaseInferenceMetadata(): Response {
  return route.metadata();
}

const API_PATH: Record<BenchmarkInferenceApi, string> = {
  'chat/completions': LLM_PROXY_API_PATHS.chat_completions,
  responses: LLM_PROXY_API_PATHS.responses,
  messages: LLM_PROXY_API_PATHS.messages,
};

function invalid(message: string): Response {
  return new Response(JSON.stringify({ error: { code: 'invalid_request', message } }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Stamp the benchmark headers onto the proxy's reply.
 *
 * The proxy can return a response whose headers are immutable (a pass-through of an upstream
 * body), so `headers.set` may throw. Copying into a fresh response is the only safe write; the
 * body stream is passed through untouched so streaming and cancellation still work.
 */
function stampBenchmarkHeaders(
  response: Response,
  assignment: BenchmarkGatewayAssignment,
  admitted: boolean
): Response {
  const headers = new Headers(response.headers);
  headers.set(BENCHMARK_ADMISSION_HEADER, admitted ? 'admitted' : 'refused');
  headers.set(BENCHMARK_USAGE_ID_HEADER, assignment.usageId);
  headers.set(BENCHMARK_MODEL_REQUEST_ID_HEADER, assignment.modelRequestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The internal request the normal LLM proxy receives for one signed case call.
 *
 * Exported as the seam the handler uses, so the rebuild is unit-testable without the whole
 * proxy chain. It carries the hop's own transport address and `host` and nothing else from the
 * inbound request: the proxy derives the client IP from the forwarding headers and refuses before
 * any admission work without one, while every identity fact belongs to the signed assignment.
 * `transportForwardedFor` comes from `platformForwardedFor`, so it fills the header the platform
 * itself sets as well. The firewall rate limit check resolves its host from the request, so the
 * transport `host` is forwarded too; both values are forwarded verbatim and never synthesized —
 * with no header the rebuilt request has none, and the proxy's ordinary missing-IP refusal
 * still applies.
 */
export function rebuildBenchmarkProxyRequest(
  api: BenchmarkInferenceApi,
  requestBody: unknown,
  transportForwardedFor: string | null,
  transportHost: string | null = null
): NextRequest {
  return new NextRequest(`https://ai-gateway.internal${API_PATH[api]}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(transportForwardedFor === null
        ? {}
        : {
            'x-forwarded-for': transportForwardedFor,
            'x-vercel-forwarded-for': transportForwardedFor,
          }),
      ...(transportHost === null ? {} : { host: transportHost }),
    },
    ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
  });
}

async function authenticateCaseInference(
  request: Request
): Promise<BenchmarkAssignmentVerification> {
  const unavailable = (): Response => benchmarkRefusalResponse('admission_unavailable', true);
  const refused = (status: 400 | 401 | 403 = 401, headers: Record<string, string> = {}): Response =>
    Response.json(
      {
        error: {
          code: status === 403 ? 'insufficient_scope' : 'benchmark_assignment_invalid',
          reason: 'assignment_invalid',
          retryable: false,
        },
      },
      { status, headers: { ...headers, [BENCHMARK_ADMISSION_HEADER]: 'refused' } }
    );
  const metadata = `resource_metadata="${metadataUrl}"`;
  const result = await route.authenticate(request, {
    workload: BENCHMARK_BOT.workload,
    legacy: async (authorization, mode) => {
      if (authorization?.includes(',')) return refused();
      try {
        const secret = await readInternalApiSecret();
        if (!secret) {
          return Response.json({ error: { code: 'not_configured' } }, { status: 503 });
        }
        const checked = await verifyBenchmarkAssignment(request.headers, secret);
        if (mode.sts && !checked.ok && checked.response.status === 401) {
          checked.response.headers.set(
            'www-authenticate',
            authorization ? `Bearer error="invalid_token", ${metadata}` : `Bearer ${metadata}`
          );
        }
        return checked.ok ? checked : checked.response;
      } catch {
        return unavailable();
      }
    },
    refuse: failure => {
      switch (failure.reason) {
        case 'misconfigured':
          console.error(
            JSON.stringify({
              event: 'internal_receiver_misconfigured',
              receiver: 'ai-gateway',
              route: 'benchmark_case_inference',
              reason: 'accept_mode',
            })
          );
          return Response.json(
            {
              error: {
                code: 'server_misconfigured',
                reason: 'server_misconfigured',
                retryable: false,
              },
            } satisfies BenchmarkCaseInferenceMisconfigured,
            {
              status: 500,
              headers: { 'cache-control': 'no-store', [BENCHMARK_ADMISSION_HEADER]: 'refused' },
            }
          );
        case 'no_credentials':
          return refused();
        case 'mixed':
          return refused(400, {
            'www-authenticate': `Bearer error="invalid_request", ${metadata}`,
          });
        case 'unavailable':
          return unavailable();
        case 'refused': {
          const { result } = failure;
          if (result.status >= 500) {
            // Keep the verifier's retry guidance: its 503 names the backoff the caller must honour.
            const response = benchmarkRefusalResponse('admission_unavailable', true);
            for (const name of ['retry-after', 'cache-control'] as const) {
              const value = result.headers[name];
              if (value !== undefined) response.headers.set(name, value);
            }
            return response;
          }
          const status = result.status === 403 ? 403 : result.status === 400 ? 400 : 401;
          return refused(status, result.headers);
        }
        case 'workload':
          return refused(403, {
            'cache-control': 'no-store',
            'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", ${metadata}`,
          });
      }
    },
    accept: () => {
      const read = readBenchmarkAssignment(request.headers);
      return read.ok ? read : read.response;
    },
  });
  return result instanceof Response ? { ok: false, response: result } : result;
}

/** The LLM proxy checks the assignment's persisted case and one-use admission before inference. */
export async function handleBenchmarkCaseInference(request: Request): Promise<Response> {
  const verified = await authenticateCaseInference(request);
  if (!verified.ok) return verified.response;
  const { assignment } = verified;

  const read = await readRequestJson(request, INFERENCE_BODY_LIMIT);
  if (!read.ok && read.reason === 'too_large') return requestTooLargeResponse();
  const body = (read.ok ? read.value : null) as { api?: unknown; request?: unknown } | null;
  const api = BenchmarkInferenceApiSchema.safeParse(body?.api);
  if (!api.success) return invalid('A benchmark case request needs an api.');
  // The api is signed, so a caller cannot move the case to another API shape.
  if (api.data !== assignment.api) return benchmarkRefusalResponse('payer_unavailable', false);
  if (!body?.request || typeof body.request !== 'object') {
    return invalid('A benchmark case request needs a request body.');
  }

  // The proxy requires a client IP before it does any admission work, and this route is called
  // server-to-server by the benchmark Worker, so the hop's own platform address and `host` are
  // the only transport facts carried into the rebuild. Nothing else from the inbound request is
  // copied, so a caller header cannot influence it — the signed assignment is its only identity.
  const rebuilt = rebuildBenchmarkProxyRequest(
    api.data,
    undefined,
    platformForwardedFor(request.headers),
    request.headers.get('host')
  );

  const benchmark: BenchmarkCaseContext = { assignment, state: { admitted: false } };
  const response = await handleLlmProxyRequest(rebuilt, {
    benchmark,
    parsedBody: body.request,
  });
  return stampBenchmarkHeaders(response, assignment, benchmark.state.admitted);
}

export { verifyBenchmarkAssignment };
export type { BenchmarkGatewayAssignment };
