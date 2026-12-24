import {
  AUTO_ROUTING_DENIED_MODELS_PATH,
  AutoRoutingDeniedModelsRequestSchema,
} from '@kilocode/auto-routing-contracts';
import { timingSafeEqual } from '@kilocode/encryption';
import { STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ } from '@kilocode/sts-contracts';
import { failureResponse } from '@kilocode/verify';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { TRPCError } from '@trpc/server';
import { NextResponse, type NextRequest } from 'next/server';
import { autoRoutingPolicyForMember } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-classifier-policy';
import {
  MAX_CONTROL_REQUEST_BYTES,
  readRequestJson,
} from '@kilocode/web-shared/lib/ai-gateway/bounded-request-body';
import { requestTooLargeResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { productionStsRoute } from './production-sts-route';

const route = productionStsRoute({
  scopeContract: STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  path: AUTO_ROUTING_DENIED_MODELS_PATH,
  observationLabel: 'auto_routing_denied_models',
});
const { scope, metadataUrl } = route;

export function handleAutoRoutingDeniedModelsMetadata(): Response {
  return route.metadata();
}

function unauthorized(): Response {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

async function legacyCheck(
  request: NextRequest,
  authorization: string | null
): Promise<Response | null> {
  const token = extractBearerToken(authorization);
  if (!token) return unauthorized();
  let expected: string;
  try {
    expected = await readInternalApiSecret();
  } catch {
    // The secret source is unavailable, not the credential wrong: the caller retries a 5xx. The
    // error is neither logged nor returned.
    return NextResponse.json({ error: 'Unavailable' }, { status: 503 });
  }
  if (!expected || !timingSafeEqual(token, expected)) {
    return unauthorized();
  }
  observeInternalAuth(
    'ai-gateway',
    'auto_routing_denied_models',
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

async function authorize(request: NextRequest): Promise<Response | null> {
  return await route.authenticate(request, {
    workload: 'auto-routing',
    legacy: authorization => legacyCheck(request, authorization),
    refuse: failure => {
      switch (failure.reason) {
        case 'misconfigured':
        case 'unavailable':
          return Response.json({ error: 'server_misconfigured' }, { status: 500 });
        case 'no_credentials':
          return unauthorized();
        case 'mixed':
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        case 'refused':
          console.warn('Auto Routing policy service token refused', {
            status: failure.result.status,
            reason: failure.result.reason,
          });
          return failureResponse(failure.result);
        case 'workload':
          return Response.json(
            { error: 'insufficient_scope', scope },
            {
              status: 403,
              headers: {
                'cache-control': 'no-store',
                'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${metadataUrl}"`,
              },
            }
          );
      }
    },
    accept: () => null,
  });
}

// Internal: the gateway's organization policy for a custom router's gateway entries and classifier.
export async function handleAutoRoutingDeniedModelsRequest(
  request: NextRequest
): Promise<Response> {
  const refusal = await authorize(request);
  if (refusal !== null) return refusal;
  const body = await readRequestJson(request, MAX_CONTROL_REQUEST_BYTES);
  if (!body.ok && body.reason === 'too_large') return requestTooLargeResponse();
  const parsed = AutoRoutingDeniedModelsRequestSchema.safeParse(body.ok ? body.value : undefined);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  try {
    return NextResponse.json(await autoRoutingPolicyForMember(parsed.data));
  } catch (error) {
    if (
      error instanceof TRPCError &&
      (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED')
    ) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    throw error;
  }
}
