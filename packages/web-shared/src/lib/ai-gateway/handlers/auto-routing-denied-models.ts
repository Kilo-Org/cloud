import {
  AUTO_ROUTING_DENIED_MODELS_PATH,
  AutoRoutingDeniedModelsRequestSchema,
  type AutoRoutingDeniedModelsResponse,
} from '@kilocode/auto-routing-contracts';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import { TRPCError } from '@trpc/server';
import { waitUntil } from '@vercel/functions';
import { NextResponse, type NextRequest } from 'next/server';
import { deniedAutoRoutingModelIdsForMember } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';

const { audience, scope } = STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ;
const issuer = STS_ISSUERS.production;
const resource = `https://ai-gateway.kilo.ai${AUTO_ROUTING_DENIED_MODELS_PATH}`;
const metadataUrl = `https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource${AUTO_ROUTING_DENIED_MODELS_PATH}`;
const JWS_BEARER = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ *$/i;
let verifier: Verifier<false> | undefined;

/**
 * The credential families this route admits. A Vercel production deployment is pinned to
 * `sts-only` whatever `AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT` says: the Auto Routing
 * Worker has sent only its scoped token since the sender switch, so a stale, missing or invalid
 * value must not re-open the shared secret. Staging, previews, local development and tests keep
 * the configured value, so they still exercise the rollback.
 */
function credentialAcceptMode(): string | undefined {
  return process.env.VERCEL_ENV === 'production'
    ? 'sts-only'
    : process.env.AUTO_ROUTING_DENIED_MODELS_CREDENTIAL_ACCEPT;
}

export function handleAutoRoutingDeniedModelsMetadata(): Response {
  const mode = internalCredentialAcceptance(credentialAcceptMode());
  if (!mode?.sts || process.env.VERCEL_ENV !== 'production')
    return new Response(null, { status: 404 });
  return Response.json(
    {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [scope],
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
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
  const mode = internalCredentialAcceptance(credentialAcceptMode());
  if (mode === null) return Response.json({ error: 'server_misconfigured' }, { status: 500 });
  if (!mode.legacy && !mode.sts) return unauthorized();
  const authorization = request.headers.get('authorization');
  if (mode.sts && authorization?.includes(',')) {
    return Response.json({ error: 'invalid_request' }, { status: 400 });
  }
  if (mode.legacy && (!mode.sts || authorization === null || !JWS_BEARER.test(authorization))) {
    return legacyCheck(request, authorization);
  }
  if (process.env.VERCEL_ENV !== 'production') {
    return Response.json({ error: 'server_misconfigured' }, { status: 500 });
  }
  verifier ??= createVerifier({
    audience,
    environment: 'production',
    sts: { issuer, jwks: httpJwksSource(issuer) },
    resourceMetadataUrl: metadataUrl,
  });
  const result = await verifier.verify(authorization, { issuer: 'sts', scope }, { waitUntil });
  if (!result.ok) {
    console.warn('Auto Routing policy service token refused', {
      status: result.status,
      reason: result.reason,
    });
    return failureResponse(result);
  }
  if (result.caller.kind !== 'service' || result.caller.workload !== 'auto-routing') {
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
  observeInternalAuth('ai-gateway', 'auto_routing_denied_models', 'sts', result.caller.workload);
  return null;
}

// Internal: apply the gateway's organization model policy to a custom router's gateway entries.
export async function handleAutoRoutingDeniedModelsRequest(
  request: NextRequest
): Promise<Response> {
  const refusal = await authorize(request);
  if (refusal !== null) return refusal;
  const parsed = AutoRoutingDeniedModelsRequestSchema.safeParse(
    await request.json().catch(() => undefined)
  );
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  try {
    const deniedModelIds = await deniedAutoRoutingModelIdsForMember(parsed.data);
    return NextResponse.json({ deniedModelIds } satisfies AutoRoutingDeniedModelsResponse);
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
