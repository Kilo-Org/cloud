import 'server-only';

import {
  BENCHMARK_ADMISSION_HEADER,
  BENCHMARK_CASE_INFERENCE_GATEWAY_PATH,
  BENCHMARK_MODEL_REQUEST_ID_HEADER,
  BENCHMARK_USAGE_ID_HEADER,
  BenchmarkInferenceApiSchema,
  type BenchmarkGatewayAssignment,
  type BenchmarkCaseInferenceMisconfigured,
  type BenchmarkInferenceApi,
} from '@kilocode/auto-routing-contracts';
import { NextRequest } from 'next/server';
import { timingSafeEqual } from '@kilocode/encryption';
import { STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE, STS_ISSUERS } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource, type Verifier } from '@kilocode/verify';
import { waitUntil } from '@vercel/functions';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import type { BenchmarkCaseContext } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import {
  benchmarkRefusalResponse,
  readBenchmarkAssignment,
  type BenchmarkAssignmentVerification,
  verifyBenchmarkAssignment,
} from '@kilocode/web-shared/lib/ai-gateway/benchmark-case-admission';

const { audience, scope } = STS_AI_GATEWAY_BENCHMARK_CASE_INFERENCE;
const issuer = STS_ISSUERS.production;
const routePath = `/api/v1${BENCHMARK_CASE_INFERENCE_GATEWAY_PATH}`;
const resource = `https://ai-gateway.kilo.ai${routePath}`;
const metadataUrl = `https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource${routePath}`;
const JWS_BEARER = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ *$/i;
let verifier: Verifier<false> | undefined;

export function handleBenchmarkCaseInferenceMetadata(): Response {
  const mode = internalCredentialAcceptance(credentialAcceptMode());
  if (!mode?.sts || process.env.VERCEL_ENV !== 'production') {
    return new Response(null, { status: 404 });
  }
  return Response.json({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [scope],
  });
}

const API_PATH: Record<BenchmarkInferenceApi, string> = {
  'chat/completions': '/api/v1/chat/completions',
  responses: '/api/v1/responses',
  messages: '/api/v1/messages',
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
 * The credential families this route admits, from `BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT`.
 * A confirmed Vercel production deployment defaults to `legacy-and-sts`: the Benchmark Worker's
 * sender switch can move to `sts` in its own step with no Gateway environment edit, and the
 * shared secret stays available until it does. Staging, previews and local development keep the
 * `legacy-only` default, so their rollback is the configured value.
 */
function credentialAcceptMode(): string | undefined {
  const configured = process.env.BENCHMARK_CASE_INFERENCE_CREDENTIAL_ACCEPT;
  if (configured !== undefined && configured !== '') return configured;
  return process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production'
    ? 'legacy-and-sts'
    : undefined;
}

/**
 * The internal request the normal LLM proxy receives for one signed case call.
 *
 * Exported as the seam the handler uses, so the rebuild is unit-testable without the whole
 * proxy chain. It carries the hop's own transport `x-forwarded-for` and nothing else from the
 * inbound request: the proxy derives the client IP from that header only and refuses before
 * any admission work without it, while every identity fact belongs to the signed assignment.
 * The value is forwarded verbatim and never synthesized — with no header the rebuilt request
 * has none, and the proxy's ordinary missing-IP refusal still applies.
 */
export function rebuildBenchmarkProxyRequest(
  api: BenchmarkInferenceApi,
  requestBody: unknown,
  transportForwardedFor: string | null
): NextRequest {
  return new NextRequest(`https://ai-gateway.internal${API_PATH[api]}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(transportForwardedFor === null ? {} : { 'x-forwarded-for': transportForwardedFor }),
    },
    body: JSON.stringify(requestBody),
  });
}

async function authenticateCaseInference(
  request: Request
): Promise<BenchmarkAssignmentVerification> {
  const unavailable = (): BenchmarkAssignmentVerification => ({
    ok: false,
    response: benchmarkRefusalResponse('admission_unavailable', true),
  });
  const refused = (
    status: 400 | 401 | 403 = 401,
    headers: Record<string, string> = {}
  ): BenchmarkAssignmentVerification => ({
    ok: false,
    response: Response.json(
      {
        error: {
          code: status === 403 ? 'insufficient_scope' : 'benchmark_assignment_invalid',
          reason: 'assignment_invalid',
          retryable: false,
        },
      },
      { status, headers: { ...headers, 'x-kilo-benchmark-admission': 'refused' } }
    ),
  });
  const mode = internalCredentialAcceptance(credentialAcceptMode());
  if (mode === null) {
    console.error(
      JSON.stringify({
        event: 'internal_receiver_misconfigured',
        receiver: 'ai-gateway',
        route: 'benchmark_case_inference',
        reason: 'accept_mode',
      })
    );
    return {
      ok: false,
      response: Response.json(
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
      ),
    };
  }
  if (!mode.legacy && !mode.sts) return refused();
  const authorization = request.headers.get('authorization');
  const metadata = `resource_metadata="${metadataUrl}"`;
  if (authorization?.includes(',')) {
    if (!mode.sts) return refused();
    return refused(400, { 'www-authenticate': `Bearer error="invalid_request", ${metadata}` });
  }
  if (mode.legacy && (!mode.sts || !authorization || !JWS_BEARER.test(authorization))) {
    try {
      const secret = await readInternalApiSecret();
      if (!secret) {
        return {
          ok: false,
          response: Response.json({ error: { code: 'not_configured' } }, { status: 503 }),
        };
      }
      const checked = await verifyBenchmarkAssignment(request.headers, secret);
      if (mode.sts && !checked.ok && checked.response.status === 401) {
        checked.response.headers.set(
          'www-authenticate',
          authorization ? `Bearer error="invalid_token", ${metadata}` : `Bearer ${metadata}`
        );
      }
      return checked;
    } catch {
      return unavailable();
    }
  }
  if (process.env.VERCEL_ENV !== 'production') return unavailable();
  verifier ??= createVerifier({
    audience,
    environment: 'production',
    sts: { issuer, jwks: httpJwksSource(issuer) },
    resourceMetadataUrl: metadataUrl,
  });
  const result = await verifier.verify(authorization, { issuer: 'sts', scope }, { waitUntil });
  if (!result.ok) {
    if (result.status >= 500) return unavailable();
    const status = result.status === 403 ? 403 : result.status === 400 ? 400 : 401;
    return refused(status, result.headers);
  }
  if (result.caller.kind !== 'service' || result.caller.workload !== 'auto-routing-benchmark') {
    return refused(403, {
      'cache-control': 'no-store',
      'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", ${metadata}`,
    });
  }
  const read = readBenchmarkAssignment(request.headers);
  if (read.ok) {
    observeInternalAuth('ai-gateway', 'benchmark_case_inference', 'sts', result.caller.workload);
  }
  return read;
}

/** The LLM proxy checks the assignment's persisted case and one-use admission before inference. */
export async function handleBenchmarkCaseInference(request: Request): Promise<Response> {
  const verified = await authenticateCaseInference(request);
  if (!verified.ok) return verified.response;
  const { assignment } = verified;

  const body = (await request.json().catch(() => null)) as {
    api?: unknown;
    request?: unknown;
  } | null;
  const api = BenchmarkInferenceApiSchema.safeParse(body?.api);
  if (!api.success) return invalid('A benchmark case request needs an api.');
  // The api is signed, so a caller cannot move the case to another API shape.
  if (api.data !== assignment.api) return benchmarkRefusalResponse('payer_unavailable', false);
  if (!body?.request || typeof body.request !== 'object') {
    return invalid('A benchmark case request needs a request body.');
  }

  // The proxy requires a client IP before it does any admission work, and this route is called
  // server-to-server by the benchmark Worker, so the hop's own `x-forwarded-for` is the only
  // transport fact carried into the rebuild. Nothing else from the inbound request is copied,
  // so a caller header cannot influence it — the signed assignment is its only identity.
  const rebuilt = rebuildBenchmarkProxyRequest(
    api.data,
    body.request,
    request.headers.get('x-forwarded-for')
  );

  const benchmark: BenchmarkCaseContext = { assignment, state: { admitted: false } };
  const response = await handleLlmProxyRequest(rebuilt, { benchmark });
  return stampBenchmarkHeaders(response, assignment, benchmark.state.admitted);
}

/** Kept so the route's own auth test and any facade share one comparison. */
export async function internalSecretMatches(presented: string | null): Promise<boolean> {
  // A request without a credential is refused without reading the expected value; a failed read
  // is the same refusal.
  const expected = presented ? await readInternalApiSecret().catch(() => '') : '';
  return Boolean(expected && presented && timingSafeEqual(presented, expected));
}

export { verifyBenchmarkAssignment };
export type { BenchmarkGatewayAssignment };
