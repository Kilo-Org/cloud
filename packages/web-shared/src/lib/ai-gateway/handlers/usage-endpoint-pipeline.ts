import {
  isOrganizationBot,
  resolveGatewayPrincipalUserId as resolveGatewayPrincipal,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { NextResponse, type NextRequest, type NextResponse as NextResponseType } from 'next/server';
import { setTag, startInactiveSpan, type Span } from '@sentry/nextjs';
import type { User } from '@kilocode/db/schema';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getGatewayUserFromAuth, resolveGatewayBearer } from './gateway-bearer';
import { primeBouncerDecide, type DecideResponse } from '@kilocode/web-shared/lib/bouncer/client';
import { withGatewayOAuthChallenge } from '@kilocode/web-shared/lib/ai-gateway/oauth-discovery';
import { sentryRootSpan } from '@kilocode/web-shared/lib/getRootSpan';
import { validateFeatureHeader, FEATURE_HEADER } from '@kilocode/web-shared/lib/feature-detection';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import type { AnonymousUserContext } from '@kilocode/web-shared/lib/anonymous';
import type {
  JustTheCostsUsageStats,
  MicrodollarUsageContext,
  MicrodollarUsageStats,
} from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { ReadResponseBody } from '@kilocode/web-shared/lib/ai-gateway/processUsage.shared';
import type { BYOKResult, Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { ByokKeysUnreadable } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { resolveByokKiloCreditsFallback } from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';
import type { NonChatKiloCreditsFallbackRefused } from '@kilocode/web-shared/lib/ai-gateway/providers/non-chat-routes';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { withOpenRouterTrainingPolicy } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/training-policy';
import type {
  OrganizationPlan,
  OrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import type { BalancePayer } from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  resolveOrganizationDefaultModelDecision,
  resolveOrganizationMemberModelDecision,
  type EffectiveModelDecision,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { generateProviderSpecificHash } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { applyUpstreamErrorPolicy } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-policy';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { isByokPrivateModelId } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { modelDoesNotExistResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import {
  credentialUnreadableResponse,
  byokKiloCreditsFallbackRefusedResponse,
  kiloCreditsFallbackHint,
} from '@kilocode/web-shared/lib/ai-gateway/byok-error-responses';
import { makeErrorReadable } from '@kilocode/web-shared/lib/ai-gateway/upstream-error-rewrite';
import { extractHeaderAndLimitLength } from '@kilocode/web-shared/lib/ai-gateway/request-headers';
import {
  freeModelRateLimitRejection,
  gatewayAccountRateLimitRejection,
  gatewaySettingsRejection,
  gatewayUsageContextBase,
  organizationProviderPreferences,
  paidUsageRejection,
  readGatewayBalance,
  resolveGatewayCaller,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import {
  getOrganizationGatewaySettings,
  getRouteInferenceRegion,
  type OrganizationGatewaySettings,
} from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import {
  bareIpLiteral,
  bouncerDecideTier,
  rawClientIp,
} from '@kilocode/web-shared/lib/bouncer/inference';
import {
  anonymousBouncerRequest,
  signedInBouncerRequest,
} from '@kilocode/web-shared/lib/bouncer/request';
import {
  emitApiMetricsForResponse,
  emitGatewayApiMetrics,
  type ApiMetricsParams,
} from '@kilocode/web-shared/lib/ai-gateway/o11y/api-metrics.server';
import {
  responseUsageContext,
  rewriteBilledResponse_UsageEndpoint,
  rewriteModelResponse_UsageEndpoint,
} from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.usageEndpoints';
import { archivedResponseIds } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { fetchUpstream } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import { parseTraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';

type RequestProviderPrivacy = Pick<OpenRouterProviderConfig, 'data_collection' | 'zdr' | 'ignore'>;

export type ParsedUsageRequest<Body> = {
  kind: 'parsed';
  body: Body;
  /** The requested model, trimmed but not lowercased. */
  model: string;
  /** The request's validated provider preferences. */
  requestProvider: RequestProviderPrivacy | undefined;
};

type UsageEndpointUpstreamBodyInput<Body> = {
  body: Body;
  requestedModel: string;
  requestedModelLowerCased: string;
  provider: Provider;
  userByok: BYOKResult[] | null;
  safetyIdentifier: string;
  requestProvider: RequestProviderPrivacy | undefined;
  /** Provider overrides after organization restrictions and the selected gateway's policy. */
  providerOverrides: OpenRouterProviderConfig | undefined;
  organizationSettings: OrganizationSettings | undefined;
  /** The region to pin the route's inference to: set only for Kilo's Vercel AI Gateway route. */
  dataRegion: OrganizationDataRegion | null;
};

type UsageEndpointUpstreamResponse = {
  response: Response;
  usageContext: MicrodollarUsageContext;
  /** The `microdollar_usage.id` the request records, which the response reports as its id. */
  usageId: string;
  requestSpan: Span;
  provider: Provider;
  userByok: BYOKResult[] | null;
  requestedModelLowerCased: string;
  metricsParams: Omit<ApiMetricsParams, 'completeRequestMs'>;
  requestStartedAt: number;
  vercelRequestId: string | null;
};

export type UsageEndpoint<Body> = {
  apiKind: 'embeddings' | 'audio_transcriptions';
  /** Prefix of the Sentry request span and root span attribute. */
  spanPrefix: 'embedding' | 'transcription';
  path: string;
  durationBudgetMs: number;
  /** Validated as the feature when the request has no feature header. */
  defaultFeature: string;
  /**
   * Free models serve callers without credentials. Otherwise a failed authentication answers with
   * its own response.
   */
  allowAnonymousFreeModels: boolean;
  parse(
    request: NextRequest
  ): Promise<ParsedUsageRequest<Body> | { kind: 'rejected'; response: NextResponse }>;
  /**
   * Picks the upstream provider. `organizationDecision` resolves the member's model decision once;
   * the pipeline resolves it later, before applying provider preferences, if this does not.
   */
  resolveProvider(input: {
    requestedModelLowerCased: string;
    user: User | AnonymousUserContext;
    organizationId: string | undefined;
    organizationDecision: () => Promise<EffectiveModelDecision | undefined>;
    /** The organization's gateway settings; the pipeline checks the chosen route against them. */
    gatewaySettings: OrganizationGatewaySettings;
    /** The owner's `resolveByokKiloCreditsFallback` setting. */
    kiloCreditsFallback: boolean;
  }): Promise<
    | { provider: Provider; userByok: BYOKResult[] | null; isFree: boolean }
    | ByokKeysUnreadable
    | NonChatKiloCreditsFallbackRefused
  >;
  /**
   * Whether bouncer decides may start before organization policy and upstream body preparation.
   * Only set when {@link buildUpstreamBody} cannot reject.
   */
  startBouncerBeforeBody?: boolean;
  /** A request rejection after the account checks, before bouncer decides. */
  validate?(body: Body, requestedModelLowerCased: string): NextResponse | null;
  buildUpstreamBody(input: UsageEndpointUpstreamBodyInput<Body>): Promise<
    | {
        body: Record<string, unknown> | FormData;
        /** The data region the upstream request pins inference to, if any. */
        inferenceRegion?: OrganizationDataRegion | null;
      }
    /** The route cannot serve the request, such as when no eligible provider remains. */
    | { rejection: NextResponse }
  >;
  /** Accounts for a response the upstream error policy let through, and answers the client. */
  accountAndRespond(upstream: UsageEndpointUpstreamResponse): Promise<NextResponseType<unknown>>;
};

/**
 * Serves a non-streaming usage endpoint, such as embeddings or transcriptions, through the same
 * admission, bouncer, upstream, metrics, and error steps as chat.
 */
export async function handleUsageEndpointRequest<Body>(
  request: NextRequest,
  endpoint: UsageEndpoint<Body>
): Promise<NextResponseType<unknown>> {
  const requestStartedAt = performance.now();
  const requestStartedAtMs = Date.now();

  primeBouncerDecide();
  const ipAddress = rawClientIp(request);
  // Like chat, cap the account before reading the body or resolving the account.
  const gatewayBearer = await resolveGatewayBearer(request.headers);
  const accountRateLimited = await gatewayAccountRateLimitRejection(
    request,
    ipAddress,
    gatewayBearer
  );
  if (accountRateLimited) return accountRateLimited;

  const parsed = await endpoint.parse(request);
  if (parsed.kind === 'rejected') return parsed.response;
  const requestedModel = parsed.model;
  const requestedModelLowerCased = requestedModel.toLowerCase();

  if (!ipAddress) {
    return NextResponse.json(
      {
        error: 'Unable to determine client IP',
        error_type: ProxyErrorType.missing_client_ip,
      },
      { status: 400 }
    );
  }

  const authSpan = startInactiveSpan({ name: 'auth-check' });
  const auth = await getGatewayUserFromAuth(request.headers, gatewayBearer);
  const requestedModelIsFree = await isFreeModel(requestedModelLowerCased);
  const caller = endpoint.allowAnonymousFreeModels
    ? resolveGatewayCaller(auth, {
        allowAnonymous: requestedModelIsFree,
        ipAddress,
      })
    : resolveGatewayCaller(auth, { allowAnonymous: false, passThroughAuthFailure: true });
  authSpan.end();
  if (caller.kind === 'rejected') return withGatewayOAuthChallenge(request, caller.response);
  const { user } = caller;
  const organizationId = caller.kind === 'signed-in' ? caller.organizationId : undefined;

  // Custom LLMs and private providers are served only through chat routes; never forward their ids
  // elsewhere. Checked after auth so anonymous callers cannot probe for them.
  if (
    isByokPrivateModelId(requestedModelLowerCased) ||
    (await isCustomLlm(requestedModelLowerCased))
  ) {
    return modelDoesNotExistResponse();
  }

  const feature = validateFeatureHeader(
    request.headers.get(FEATURE_HEADER) || endpoint.defaultFeature
  );
  if (requestedModelIsFree) {
    const rateLimited = await freeModelRateLimitRejection({
      request,
      caller,
      model: requestedModelLowerCased,
      feature,
    });
    if (rateLimited) return rateLimited;
  }

  const usageBase = gatewayUsageContextBase(request, caller, { requestStartedAt });

  const botId = caller.kind === 'signed-in' ? caller.botId : undefined;
  const organizationBot = isOrganizationBot(botId);
  const principalKiloUserId = resolveGatewayPrincipal({ userId: user.id, organizationId, botId });
  // Start the organization model-policy read alongside the balance read instead of waiting for it
  // to finish first. Keep a handled branch so an early rejection return cannot surface a later
  // policy failure as an unhandled rejection.
  const organizationDecisionPromise: Promise<EffectiveModelDecision | undefined> | undefined =
    caller.kind === 'signed-in' && organizationId
      ? organizationBot
        ? resolveOrganizationDefaultModelDecision({
            organizationId,
            modelId: requestedModelLowerCased,
          })
        : resolveOrganizationMemberModelDecision({
            organizationId,
            kiloUserId: user.id,
            modelId: requestedModelLowerCased,
            fromDb: readDb,
          }).then(({ decision }) => decision)
      : undefined;
  organizationDecisionPromise?.catch(() => {});
  const organizationDecision = () => organizationDecisionPromise ?? Promise.resolve(undefined);

  // Anonymous callers can only use free models, so they have no balance or organization to check.
  const account =
    caller.kind === 'signed-in'
      ? await readGatewayBalance(caller.user, organizationId, requestedModelLowerCased, {
          organizationBot: isOrganizationBot(caller.botId),
        })
      : undefined;
  const gatewaySettings = getOrganizationGatewaySettings({
    id: organizationId,
    plan: account?.plan,
    settings: account?.settings,
  });

  const resolved = await endpoint.resolveProvider({
    requestedModelLowerCased,
    user,
    organizationId,
    organizationDecision,
    gatewaySettings,
    kiloCreditsFallback:
      caller.kind === 'signed-in' &&
      resolveByokKiloCreditsFallback(
        organizationId
          ? { kind: 'organization', settings: account?.settings }
          : { kind: 'user', user: caller.user }
      ),
  });
  if ('kind' in resolved) {
    return resolved.kind === 'unreadable'
      ? credentialUnreadableResponse('byok', kiloCreditsFallbackHint(organizationId))
      : byokKiloCreditsFallbackRefusedResponse(resolved.reasons, organizationId);
  }
  const { provider, userByok, isFree } = resolved;

  const bouncerIp = bareIpLiteral(ipAddress);
  const ja4Digest = usageBase.context.fraudHeaders.http_x_vercel_ja4_digest;
  const bouncer =
    caller.kind === 'signed-in'
      ? signedInBouncerRequest({
          ip: bouncerIp,
          ja4Digest,
          userId: principalKiloUserId,
          organizationId,
          feature,
        })
      : anonymousBouncerRequest({ ip: bouncerIp, ja4Digest });

  // The one usage row of this request: a request that never reaches accounting returns before
  // `accountAndRespond`, and the accounting writes a single row for its context.
  const usageId = createUsageId();
  const usageContext: MicrodollarUsageContext = {
    ...usageBase.context,
    usageId,
    api_kind: endpoint.apiKind,
    provider: provider.type,
    requested_model: requestedModelLowerCased,
    is_free: isFree,
    isStreaming: false,
    user_byok: !!userByok,
    has_tools: false,
    feature,
  };
  const bouncerUsageFields = {
    occurredAt: new Date(requestStartedAtMs),
    clientAttributed: usageBase.clientAttributed,
    requestedLogprobs: false,
    samples: null,
    // No bouncer rule reads embedding input or audio, so no prompt hash is computed.
    promptSimHash: null,
  };

  setTag('ui.ai_model', requestedModel);

  let organizationSettings: OrganizationSettings | undefined;
  let organizationProvider: OpenRouterProviderConfig | undefined;
  let accountBalance = 0;
  let accountPlan: OrganizationPlan | undefined;
  let accountPayer: BalancePayer | undefined;
  let dataRegion: OrganizationDataRegion | null = null;

  // The one decide for this request, awaited just before the upstream call within its 500 ms
  // budget. Only an enforced verdict rejects; every other outcome sends the request.
  let bouncerVerdictPromise: Promise<DecideResponse | null> | undefined;
  const getBouncerVerdict = () =>
    (bouncerVerdictPromise ??=
      bouncer.kind === 'signed-in'
        ? bouncer.decide({
            tier: bouncerDecideTier(organizationId, accountPlan, accountBalance),
            payer: accountPayer,
          })
        : bouncer.decide());

  if (caller.kind === 'signed-in' && account) {
    const { balance, settings, plan, payer } = account;
    accountBalance = balance;
    accountPlan = plan;
    accountPayer = payer;
    organizationSettings = settings;

    const gatewayRejection = gatewaySettingsRejection(gatewaySettings, { provider, userByok });
    if (gatewayRejection) return gatewayRejection;
    dataRegion = getRouteInferenceRegion(gatewaySettings, { provider, userByok });

    // Free models are Kilo- or partner-funded: a zero balance never blocks them.
    const creditsBlocked = paidUsageRejection({
      user: caller.user,
      organizationId,
      account,
      exempt: usageContext.is_free || !!userByok,
      organizationBot: caller.botId !== undefined && isOrganizationBot(caller.botId),
    });
    if (creditsBlocked) return await creditsBlocked();

    // Endpoints whose body preparation cannot reject can overlap the bouncer decision with the
    // organization policy lookup, training-policy lookup, and body preparation.
    if (endpoint.startBouncerBeforeBody) void getBouncerVerdict().catch(() => {});

    const preferences = organizationProviderPreferences({
      decision: await organizationDecision(),
      settings,
      requestProvider: parsed.requestProvider,
    });
    if (preferences.kind === 'rejected') return preferences.response;
    organizationProvider = preferences.provider;
  }

  // Bouncer uses the root payer; the usage row keeps the requesting organization.
  usageContext.bouncer = await (bouncer.kind === 'signed-in'
    ? bouncer.usage(bouncerUsageFields, accountPayer)
    : bouncer.usage(bouncerUsageFields));

  sentryRootSpan()?.setAttribute(
    `${endpoint.spanPrefix}.time_to_request_start_ms`,
    performance.now() - requestStartedAt
  );

  const validationError = endpoint.validate?.(parsed.body, requestedModelLowerCased);
  if (validationError) return validationError;

  // Built before bouncer decides, so a request the route cannot serve is rejected without a decide
  // or a usage row: it never reaches the provider.
  const upstreamBody = await endpoint.buildUpstreamBody({
    body: parsed.body,
    requestedModel,
    requestedModelLowerCased,
    provider,
    userByok,
    // Always set the hashed identifier for upstream abuse attribution / safety scoping.
    safetyIdentifier: generateProviderSpecificHash(principalKiloUserId, provider),
    requestProvider: parsed.requestProvider,
    providerOverrides: await withOpenRouterTrainingPolicy(
      provider.type,
      requestedModelLowerCased,
      organizationProvider,
      parsed.requestProvider
    ),
    organizationSettings,
    dataRegion,
  });
  if ('rejection' in upstreamBody) return upstreamBody.rejection;
  usageContext.inference_region = upstreamBody.inferenceRegion ?? null;

  const requestSpan = startInactiveSpan({
    name: `${endpoint.spanPrefix}-request-start`,
    op: 'http.client',
  });

  const bouncerVerdict = await getBouncerVerdict();
  const bouncerRejection = bouncer.apply(bouncerVerdict, usageContext.bouncer);
  if (bouncerRejection) return bouncerRejection;

  const vercelRequestId = extractHeaderAndLimitLength(request, 'x-vercel-id');
  const traceContext = parseTraceContext(request.headers);
  const upstream = await fetchUpstream({
    provider,
    path: endpoint.path,
    method: 'POST',
    body: upstreamBody.body,
    signal: request.signal,
    vercelRequestId,
    ...(traceContext ? { traceContext } : {}),
    durationBudgetMs: endpoint.durationBudgetMs,
  });

  const ttfbMs = Math.max(0, Math.round(performance.now() - requestStartedAt));
  usageContext.ttfb_ms = ttfbMs;

  const metricsParams = {
    kiloUserId: user.id,
    organizationId,
    isAnonymous: caller.kind === 'anonymous',
    isStreaming: false,
    userByok: !!userByok,
    mode: usageContext.mode || undefined,
    provider: provider.type,
    requestedModel: requestedModelLowerCased,
    resolvedModel: normalizeModelId(requestedModelLowerCased),
    toolsAvailable: [],
    toolsUsed: [],
    ttfbMs,
    statusCode: upstream.response.status,
  };

  if (upstream.type === 'error') {
    emitGatewayApiMetrics({ ...metricsParams, completeRequestMs: ttfbMs });
    return upstream.response;
  }
  const { response } = upstream;
  usageContext.status_code = response.status;

  const upstreamErrorResponse = await applyUpstreamErrorPolicy({
    response,
    providerId: provider.type,
    isUserByok: !!userByok,
    user,
    request: upstreamBody.body,
    organizationId,
    model: requestedModelLowerCased,
  });
  if (upstreamErrorResponse) {
    void response.body?.cancel().catch(() => undefined);
    emitGatewayApiMetrics({ ...metricsParams, completeRequestMs: ttfbMs });
    return upstreamErrorResponse;
  }

  return await endpoint.accountAndRespond({
    response,
    usageContext,
    usageId,
    requestSpan,
    provider,
    userByok,
    requestedModelLowerCased,
    metricsParams,
    requestStartedAt,
    vercelRequestId,
  });
}

type UsageAccountingStats = {
  statsPromise: Promise<Pick<MicrodollarUsageStats, 'inference_provider' | 'messageId'> | null>;
};

type UsageEndpointAccounting =
  | {
      /** Accounts a clone so the original response remains readable. */
      mode: 'clone';
      countAndStoreUsage: (
        response: Response,
        usageContext: MicrodollarUsageContext,
        requestSpan: Span,
        provider: Provider
      ) => UsageAccountingStats;
    }
  | {
      /** Accounts the response body in place, for responses whose body is also the rewritten one. */
      mode: 'single-read';
      countAndStoreUsage: (
        response: Response,
        usageContext: MicrodollarUsageContext,
        requestSpan: Span,
        provider: Provider
      ) => UsageAccountingStats & {
        bodyPromise: Promise<ReadResponseBody | null>;
        pricedStatsPromise: Promise<Pick<JustTheCostsUsageStats, 'cost_mUsd'> | null>;
      };
    };

/**
 * Starts usage accounting on the response, then answers with a readable upstream error or the
 * rewritten response. Clone mode keeps the original body available for the ordinary rewrite;
 * single-read mode hands the accounting body to the billed response rewrite.
 */
export async function accountAndRewriteUsageResponse(
  upstream: UsageEndpointUpstreamResponse,
  accounting: UsageEndpointAccounting
): Promise<NextResponseType<unknown>> {
  const { response, usageContext, provider, userByok } = upstream;
  // Reading the body is side-effectful, so clone mode accounting reads a clone, and a
  // single-read error response is cloned before accounting so makeErrorReadable can read it.
  const errorResponse =
    accounting.mode === 'single-read'
      ? response.status >= 400
        ? response.clone()
        : null
      : response;
  const accounted =
    accounting.mode === 'clone'
      ? {
          mode: 'clone' as const,
          statsPromise: accounting.countAndStoreUsage(
            response.clone(),
            usageContext,
            upstream.requestSpan,
            provider
          ).statsPromise,
        }
      : {
          mode: 'single-read' as const,
          ...accounting.countAndStoreUsage(response, usageContext, upstream.requestSpan, provider),
        };
  const responseIds = archivedResponseIds(
    upstream.usageId,
    upstream.vercelRequestId,
    accounted.statsPromise.then(stats => stats?.messageId)
  );
  emitApiMetricsForResponse(
    upstream.metricsParams,
    accounted.statsPromise,
    upstream.requestStartedAt
  );

  if (errorResponse) {
    const readableError = await makeErrorReadable({
      provider: provider.type,
      requestedModel: upstream.requestedModelLowerCased,
      request: null,
      response: errorResponse,
      userByokProviderIds: userByok?.map(byok => byok.providerId) ?? null,
      responseIds,
    });
    if (readableError) {
      // The replacement can come from a bounded prefix, so release the rest of this copy. Do not
      // wait: cancelling a teed branch stays pending until accounting finishes with its own.
      void errorResponse.body?.cancel().catch(() => undefined);
      return readableError;
    }
  }

  if (accounted.mode === 'single-read') {
    return await rewriteBilledResponse_UsageEndpoint({
      response,
      body: accounted.bodyPromise,
      billed: accounted.pricedStatsPromise,
      usageContext: responseUsageContext(usageContext),
      responseIds,
      vercelRequestId: upstream.vercelRequestId,
    });
  }

  return await rewriteModelResponse_UsageEndpoint({
    response,
    usageContext: responseUsageContext(usageContext),
    responseIds,
    vercelRequestId: upstream.vercelRequestId,
  });
}
