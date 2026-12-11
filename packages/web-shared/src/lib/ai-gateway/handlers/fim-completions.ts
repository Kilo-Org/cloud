import {
  reportCompatHack,
  withCompatHackScope,
} from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import {
  isOrganizationBot,
  organizationBotUsageUserId,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import z from 'zod';
import { setTag, startInactiveSpan } from '@sentry/nextjs';
import type { MicrodollarUsageContext } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { validateFeatureHeader, FEATURE_HEADER } from '@kilocode/web-shared/lib/feature-detection';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { sentryRootSpan } from '@kilocode/web-shared/lib/getRootSpan';
import { applyUpstreamErrorPolicy } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-policy';
import { getGatewayUserFromAuth } from './gateway-bearer';
import { withGatewayOAuthChallenge } from '@kilocode/web-shared/lib/ai-gateway/oauth-discovery';
import {
  invalidRequestResponse,
  malformedJsonResponse,
  temporarilyUnavailableResponse,
} from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import {
  byokKiloCreditsFallbackRefusedResponse,
  credentialUnreadableResponse,
  kiloCreditsFallbackHint,
} from '@kilocode/web-shared/lib/ai-gateway/byok-error-responses';
import { archivedResponseIds } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import { rewriteModelResponse_Fim } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.fim';
import { countAndStoreFimUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import { extractHeaderAndLimitLength } from '@kilocode/web-shared/lib/ai-gateway/request-headers';
import { extractFimPromptInfo } from '@kilocode/web-shared/lib/ai-gateway/request-body-signals';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { debugSaveProxyRequest } from '@kilocode/web-shared/lib/debugUtils';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { byokOwner, getStoredByokKeys } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { resolveByokKiloCreditsFallback } from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';
import type { ByokUnservableReason } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import type { BYOKResult } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { checkDirectProviderAccess } from '@kilocode/web-shared/lib/ai-gateway/direct-provider-access';
import {
  gatewayUsageContextBase,
  resolveGatewayCaller,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import {
  findSupportedFimModel,
  type FimProvider,
} from '@kilocode/web-shared/lib/ai-gateway/supported-fim-models';
import {
  emitApiMetricsForResponse,
  emitGatewayApiMetrics,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import {
  bareIpLiteral,
  bouncerDecideTier,
  rawClientIp,
} from '@kilocode/web-shared/lib/bouncer/inference';
import { signedInBouncerRequest } from '@kilocode/web-shared/lib/bouncer/request';
import {
  fetchUpstream,
  UPSTREAM_DURATION_BUDGET_MS,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';

// Mistral exposes FIM on two separate, key-incompatible endpoints:
//   - https://api.mistral.ai          (La Plateforme, paid tier keys)
//   - https://codestral.mistral.ai    (Codestral free tier, "Codestral" keys from
//                                      https://console.mistral.ai/codestral)
// A Codestral key is rejected by api.mistral.ai, so BYOK keys stored as `codestral`
// must be routed to codestral.mistral.ai instead.
const MISTRAL_LA_PLATEFORME_FIM_URL = 'https://api.mistral.ai/v1/fim/completions';
const MISTRAL_CODESTRAL_FIM_URL = 'https://codestral.mistral.ai/v1/fim/completions';
const FIM_MAX_TOKENS_LIMIT = 1000;

function resolveFimProvider(model: string): {
  provider: FimProvider;
  upstreamModel: string;
} | null {
  const supportedModel = findSupportedFimModel(model);
  if (!supportedModel) return null;
  return {
    provider: supportedModel.provider,
    upstreamModel: supportedModel.upstreamModel,
  };
}

function resolveFimUpstreamUrl(usingCodestralByok: boolean): string {
  return usingCodestralByok ? MISTRAL_CODESTRAL_FIM_URL : MISTRAL_LA_PLATEFORME_FIM_URL;
}

const FIM_KNOWN_UNSUPPORTED_FIELDS = ['temperature', 'top_p', 'random_seed'];

const FIMRequestBody = z.object({
  //ref: https://docs.mistral.ai/api/endpoint/fim#operation-fim_completion_v1_fim_completions_post
  model: z.string(),
  prompt: z.string(),
  suffix: z.string().optional(),
  max_tokens: z.number().optional(),
  min_tokens: z.number().optional(),
  stop: z.string().array().optional(),
  stream: z.boolean().optional(),
});

export async function handleFimCompletionsRequest(request: NextRequest) {
  return await withCompatHackScope(() => handleFimCompletionsRequestInScope(request));
}

async function handleFimCompletionsRequestInScope(request: NextRequest) {
  const requestStartedAt = performance.now();
  const requestStartedAtMs = Date.now();
  const requesBodyTextPromise = request.text();

  const authSpan = startInactiveSpan({ name: 'auth-check' });
  const caller = resolveGatewayCaller(await getGatewayUserFromAuth(request.headers), {
    allowAnonymous: false,
    passThroughAuthFailure: true,
  });
  authSpan.end();
  if (caller.kind === 'rejected') return withGatewayOAuthChallenge(request, caller.response);
  const { user, organizationId } = caller;
  const requestBodyText = await requesBodyTextPromise;
  debugSaveProxyRequest(requestBodyText);

  let requestJson: unknown;
  try {
    requestJson = JSON.parse(requestBodyText);
  } catch (e) {
    return malformedJsonResponse(e);
  }
  const { success, data: requestBody, error } = FIMRequestBody.safeParse(requestJson);
  if (!success) {
    sentryLogger('fim-proxy')('request failed to parse', {
      extra: { kiloUserId: user.id, error, organizationId },
      tags: { source: 'fim-proxy' },
      user: { id: user.id },
    });
    return invalidRequestResponse();
  }

  // Resolve provider from model name
  const resolved = resolveFimProvider(requestBody.model);
  if (!resolved) {
    return NextResponse.json(
      {
        error: requestBody.model + ' is not a supported FIM model',
        error_type: ProxyErrorType.unsupported_fim_model,
      },
      { status: 400 }
    );
  }

  const strippedFields = Object.keys(requestJson as object).filter(
    field => !Object.hasOwn(FIMRequestBody.shape, field)
  );
  if (strippedFields.length > 0) {
    reportCompatHack('fim-unknown-fields-stripped', {
      model: requestBody.model,
      strippedCount: strippedFields.length,
      knownFields: strippedFields.filter(field => FIM_KNOWN_UNSUPPORTED_FIELDS.includes(field)),
    });
  }
  const { provider: fimProvider, upstreamModel } = resolved;

  // Validate max_tokens
  if (!requestBody.max_tokens || requestBody.max_tokens > FIM_MAX_TOKENS_LIMIT) {
    console.warn(`SECURITY: FIM Max tokens limit exceeded or missing: ${user.id}`, {
      maxTokens: requestBody.max_tokens,
    });
    return temporarilyUnavailableResponse();
  }

  const usageBase = gatewayUsageContextBase(request, caller, { requestStartedAt });
  const feature = validateFeatureHeader(request.headers.get(FEATURE_HEADER));

  const bouncer = signedInBouncerRequest({
    ip: bareIpLiteral(rawClientIp(request)),
    ja4Digest: usageBase.context.fraudHeaders.http_x_vercel_ja4_digest,
    userId:
      isOrganizationBot(caller.botId) && organizationId
        ? organizationBotUsageUserId(organizationId)
        : user.id,
    organizationId,
    feature,
  });

  // Extract properties for usage context
  const promptInfo = extractFimPromptInfo(requestBody);

  const byokProviderKeys: UserByokProviderId[] = ['codestral', 'mistral'];

  const storedKeys = await getStoredByokKeys(readDb, byokOwner(user.id, organizationId));
  // Keys arrive in `BYOK_KEY_ORDER`, so the key the owner ranked first serves the model; its
  // provider also selects the upstream host. A key the KMS service does not open yields to the next.
  const fimKeys = storedKeys.keys.filter(key => byokProviderKeys.includes(key.providerId));
  const byokUnservable: ByokUnservableReason[] = [];
  let userByokEntry: BYOKResult | undefined;
  let firstKeyError: { error: unknown } | undefined;
  for (const key of fimKeys) {
    // A key the owner turned off does not count as configured.
    if (!key.isEnabled) continue;
    try {
      const decryption = await storedKeys.decrypt(key.providerId);
      if (decryption.kind === 'decrypted') {
        userByokEntry = decryption.credential;
        break;
      }
      byokUnservable.push({
        route: 'byok-key',
        provider_id: key.providerId,
        reason: 'unreadable-credential',
      });
    } catch (error) {
      firstKeyError ??= { error };
      byokUnservable.push({
        route: 'byok-key',
        provider_id: key.providerId,
        reason: 'unusable-credential',
      });
    }
  }
  /**
   * Without a key that serves, Kilo's own Mistral key serves the request. An enabled key that could
   * not be used makes that a Kilo-credits fallback, which only the owner's setting allows.
   * Autocomplete has no upstream failover, so a failing key's upstream error is returned as is.
   */
  const byokRefusal = (account: { settings?: OrganizationSettings }) => {
    if (userByokEntry || byokUnservable.length === 0) return null;
    const fallback = resolveByokKiloCreditsFallback(
      organizationId ? { kind: 'organization', settings: account.settings } : { kind: 'user', user }
    );
    if (fallback) return null;
    if (firstKeyError && byokUnservable.every(reason => reason.reason === 'unusable-credential')) {
      throw firstKeyError.error;
    }
    return byokUnservable.every(reason => reason.reason === 'unreadable-credential')
      ? credentialUnreadableResponse('byok', kiloCreditsFallbackHint(organizationId))
      : byokKiloCreditsFallbackRefusedResponse(byokUnservable, organizationId);
  };

  // The one usage row of this request, which the response reports as its id.
  const usageId = createUsageId();
  const usageContext: MicrodollarUsageContext = {
    ...usageBase.context,
    usageId,
    api_kind: 'fim_completions',
    provider: fimProvider,
    requested_model: requestBody.model,
    is_free: await isFreeModel(requestBody.model),
    promptInfo,
    max_tokens: requestBody.max_tokens ?? null,
    isStreaming: requestBody.stream === true,
    user_byok: !!userByokEntry,
    has_tools: false,
    feature,
  };
  const bouncerUsageFields = {
    occurredAt: new Date(requestStartedAtMs),
    clientAttributed: usageBase.clientAttributed,
    requestedLogprobs: false,
    samples: null,
    // FIM feeds volume rules only, which do not read a prompt hash.
    promptSimHash: null,
  };

  setTag('ui.ai_model', requestBody.model);
  // This one call is the route's whole access decision. It answers the paid-usage gate, then
  // the caller's organization model-access policy: the member grant, the enterprise
  // organization's model deny list, and its provider allow-list, matched against the provider
  // this route selected for the model. A denial returns `modelNotAllowedResponse` before any
  // upstream request. Do not resolve that policy again here; `direct-provider-access.ts` is the
  // single source, so a second resolution can only disagree with it.
  const accessResult = await checkDirectProviderAccess({
    user,
    organizationId,
    model: requestBody.model,
    provider: fimProvider,
    isFreeUsage: usageContext.is_free,
    hasByok: !!userByokEntry,
    organizationBot: isOrganizationBot(caller.botId),
    byokRefusal,
  });
  if (accessResult.rejection) return accessResult.rejection;
  const { balance, plan, payer } = accessResult.access;

  // The usage row reports the payer the balance check resolved: the root organization for an
  // organization member.
  usageContext.bouncer = await bouncer.usage(bouncerUsageFields, payer);

  // Data-use contract for this route: FIM goes straight to the provider, and the supported
  // providers are classified by the gateway's provider data policy as not training on prompts
  // (https://openrouter.ai/docs/guides/privacy/provider-logging). A new supported model must
  // carry the same classification.

  let apiKey: string;
  try {
    apiKey = providerApiKeyHeaderValue(
      userByokEntry?.decryptedAPIKey ?? (await readServerSecret('MISTRAL_API_KEY')),
      'raw'
    );
  } catch {
    return temporarilyUnavailableResponse();
  }
  const upstreamUrl = resolveFimUpstreamUrl(userByokEntry?.providerId === 'codestral');

  if (!apiKey) {
    return NextResponse.json(
      {
        error: 'This model requires a BYOK API key. Please configure your API key in settings.',
        error_type: ProxyErrorType.byok_key_required,
      },
      { status: 400 }
    );
  }

  // The one decide for this request, awaited before the upstream call within its 500 ms budget.
  // Only an enforced verdict rejects; every other outcome sends the request.
  const bouncerVerdictPromise = bouncer.decide({
    tier: bouncerDecideTier(organizationId, plan, balance),
    payer,
  });
  const bouncerVerdict = await bouncerVerdictPromise;
  const bouncerRejection = bouncer.apply(bouncerVerdict, usageContext.bouncer);
  if (bouncerRejection) return bouncerRejection;

  sentryRootSpan()?.setAttribute(
    'fim.time_to_request_start_ms',
    performance.now() - requestStartedAt
  );

  const fimRequestSpan = startInactiveSpan({
    name: 'fim-request-start',
    op: 'http.client',
  });

  const bodyForUpstream = {
    ...requestBody,
    model: upstreamModel,
    // Mistral reports usage in a stream without being asked, and accepts the option.
    ...(requestBody.stream ? { stream_options: { include_usage: true } } : {}),
  };

  const vercelRequestId = extractHeaderAndLimitLength(request, 'x-vercel-id');
  // Make upstream request to the resolved provider
  const upstream = await fetchUpstream({
    provider: { type: fimProvider, apiUrl: upstreamUrl, apiKey, apiKeyHeader: null },
    path: '',
    method: 'POST',
    body: bodyForUpstream,
    signal: request.signal,
    vercelRequestId,
    requestErrorMessage: 'FIM provider request failed',
    durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
  });
  const ttfbMs = Math.max(0, Math.round(performance.now() - requestStartedAt));
  usageContext.status_code = upstream.response.status;

  const metricsParams = {
    kiloUserId: user.id,
    organizationId,
    isAnonymous: false,
    isStreaming: requestBody.stream === true,
    userByok: !!userByokEntry,
    provider: fimProvider,
    requestedModel: requestBody.model,
    resolvedModel: requestBody.model,
    toolsAvailable: [],
    toolsUsed: [],
    ttfbMs,
    statusCode: upstream.response.status,
    mode: usageContext.mode || undefined,
  };

  if (upstream.type === 'error') {
    fimRequestSpan.end();
    emitGatewayApiMetrics({ ...metricsParams, completeRequestMs: ttfbMs });
    return upstream.response;
  }
  const proxyRes = upstream.response;

  if (!proxyRes.body) {
    emitGatewayApiMetrics({ ...metricsParams, completeRequestMs: ttfbMs });
    return NextResponse.json(
      {
        error: 'No body returned from upstream',
        error_type: ProxyErrorType.upstream_error,
      },
      { status: 500 }
    );
  }

  const upstreamErrorResponse = await applyUpstreamErrorPolicy({
    response: proxyRes,
    providerId: fimProvider,
    isUserByok: !!userByokEntry,
    user,
    request: bodyForUpstream,
    organizationId,
    model: requestBody.model,
  });

  const clonedResponse = proxyRes.clone(); // reading from body is side-effectful

  const accounting = countAndStoreFimUsage(clonedResponse, usageContext, fimRequestSpan);
  emitApiMetricsForResponse(metricsParams, accounting.statsPromise, requestStartedAt);

  return (
    upstreamErrorResponse ??
    (await rewriteModelResponse_Fim({
      response: proxyRes,
      responseIds: archivedResponseIds(
        usageId,
        vercelRequestId,
        accounting.statsPromise.then(stats => stats.messageId)
      ),
    }))
  );
}
