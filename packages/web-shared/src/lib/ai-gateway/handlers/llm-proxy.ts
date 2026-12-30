import { type NextResponse as NextResponseType } from 'next/server';
import { primeBouncerDecide } from '@kilocode/web-shared/lib/bouncer/client';
import { after, type NextRequest } from 'next/server';
import { ensureAnthropicUserProfile } from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/ensure';
import {
  isAnthropicUserProfileRoute,
  resolveGatewayAnthropicUserProfile,
} from '@kilocode/web-shared/lib/ai-gateway/anthropic-user-profiles/gateway';
import { createRequestPromptInfoResolver } from '@kilocode/web-shared/lib/ai-gateway/extractPromptInfo';
import { resolveRequestPricing } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing';
import { createAutoFreePinLifecycle } from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness';
import { determineFallbackFeature } from '@kilocode/web-shared/lib/ai-gateway/determineFallbackFeature';
import { validateFeatureHeader, FEATURE_HEADER } from '@kilocode/web-shared/lib/feature-detection';
import { BRIEFING_SETTLEMENT_HEADER } from '@kilocode/web-shared/lib/agent-briefing-usage';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { sendUpstreamWithFailover } from '@kilocode/web-shared/lib/ai-gateway/providers/route-failover';
import type { SendUpstreamAttemptResult } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-attempt';
import { debugSaveProxyRequest, inStreamDebugMode } from '@kilocode/web-shared/lib/debugUtils';
import { metrics, setTag, startInactiveSpan } from '@sentry/nextjs';
import { classifyManualRequest, isManualClassificationFeature } from '../manual-classification';
import { getPermittedClassifiers } from '../auto-routing-classifier-policy';
import { getOrganizationGatewaySettings } from '../providers/organization-gateway-settings';
import {
  isOrganizationBot,
  resolveGatewayPrincipalUserId as resolveGatewayPrincipal,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import {
  getGatewayUserFromAuth,
  getIsolatedGatewayUserFromAuth,
  resolveGatewayBearer,
} from './gateway-bearer';
import { withGatewayOAuthChallenge } from '@kilocode/web-shared/lib/ai-gateway/oauth-discovery';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { sentryRootSpan } from '@kilocode/web-shared/lib/getRootSpan';
import { resolveAdmissionModel } from '@kilocode/web-shared/lib/ai-gateway/model-admission';
import { isOwnerByokModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/owner-byok-model-id';
import { legacyModelResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-openrouter-model-ids';
import {
  allowsAnonymousCustomLlm,
  findCustomLlm,
  isPublicCustomLlm,
  requiresCustomLlmDataConsent,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  customLlmDataConsentUrl,
  getCustomLlmDataConsentDate,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/data-consent';
import {
  isCustomLlmServedInCountry,
  requestCountryCode,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import { isEligibleForCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/access';
import {
  invalidPathResponse,
  invalidRequestResponse,
  invalidTokenResponse,
  paidModelAuthRequiredResponse,
  requestTooLargeResponse,
} from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import {
  INFERENCE_BODY_LIMIT,
  readRequestText,
} from '@kilocode/web-shared/lib/ai-gateway/bounded-request-body';
import { unknownModelResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import {
  modelDataConsentBotRefusedResponse,
  modelDataConsentRequiredResponse,
} from '@kilocode/web-shared/lib/ai-gateway/access-limit-responses';
import { extractFraudAndProjectHeaders } from '@kilocode/web-shared/lib/ai-gateway/request-headers';
import {
  extractReasoningSetting,
  lastUserPromptText,
  requestedLogprobs,
  requestedSamples,
} from '@kilocode/web-shared/lib/ai-gateway/request-body-signals';
import { type BalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { logUnrewrittenResponse } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse';
import { isAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import { AUTO_DECISION_HEADER } from '@kilocode/auto-routing-contracts';
import type { MicrodollarUsageContext } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { getMaxTokens } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import { redactProviderHints } from '@kilocode/auto-routing-contracts';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  byokOwner,
  getStoredByokKeys,
  NO_STORED_BYOK_KEYS,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getOrganizationGroupPolicyContext } from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';
import { evaluateEffectiveModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  bareIpLiteral,
  bouncerDecideTier,
  rawClientIp,
} from '@kilocode/web-shared/lib/bouncer/inference';
import {
  anonymousBouncerRequest,
  signedInBouncerRequest,
} from '@kilocode/web-shared/lib/bouncer/request';
import { simHash64 } from '@kilocode/web-shared/lib/bouncer/simhash';
import { startEnkryptInputGuardrail } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/input-guardrail';
import { enkryptGuardrailRejectionResponse } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/responses';
import { admitEnkryptGuardrail } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/admission';
import { extractRequestParts } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/request-text';
import {
  createFailoverRequestCloner,
  parseLlmProxyPath,
  parseLlmProxyRequestBody,
  parseLlmProxyRequest,
  readLlmProxyHeaders,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-request';
import {
  autoRoutingFailureResponse,
  billLegacyClassifierCost,
  resolveModel,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-model-resolution';
import { resolveProviderAndPolicy } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-provider-policy';
import { respondToUpstream } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy-respond';
import {
  gatewayUsageContextBase,
  readGatewayBalance,
  modelAdmissionRejection,
  gatewayAccountRateLimitRejection,
  gatewayValidatedBotRateLimitRejection,
  resolveGatewayCaller,
  resolveBenchmarkCaller,
  type GatewayCaller,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { createAiProviderMetadataCapture } from '@kilocode/web-shared/lib/r2/kilo-routing-decision';
import {
  benchmarkRefusalResponse,
  requestBenchmarkAdmission,
  signedModelViolation,
} from '@kilocode/web-shared/lib/ai-gateway/benchmark-case-admission';
import { recordTerminalNoChargeReceipt } from '@kilocode/web-shared/lib/ai-gateway/terminal-no-charge-receipt';
import { logMicrodollarUsage } from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import type { BenchmarkGatewayAssignment } from '@kilocode/auto-routing-contracts';
import {
  ISOLATED_INFERENCE_PROVIDER,
  parseIsolatedInferencePath,
  readIsolatedInferenceBody,
} from './isolated-inference';

/**
 * A benchmark case request arrives from the Worker with a signed assignment instead of a user
 * credential. The gateway never mints or accepts a user token for it: it loads the signed
 * payer/actor row and runs the ordinary admission (membership, allowance, org settings, model
 * policy, provider privacy) as that account.
 *
 * `state.admitted` flips exactly once, immediately before the provider send. Every earlier
 * answer therefore carries no provider call and is a refusal; every later one may have spent
 * money and must never be reassigned from its provider status.
 */
export type BenchmarkCaseContext = {
  assignment: BenchmarkGatewayAssignment;
  state: { admitted: boolean };
};

/**
 * The status a benchmark call's terminal zero-charge receipt should carry, or null when the
 * gateway cannot prove the provider was never dialled.
 *
 * A benchmark case reaches `unknown-gateway-model` only from the model-availability check and a
 * `notInvoked` error only from a refusal the provider layer recorded before it opened a
 * connection. Both would otherwise leave the admitted model request with no native row, so the
 * Worker's receipt read would stay `pending` forever and block that payer's next admit. Every
 * other outcome stays pending: the provider may already have billed the call.
 */
export function benchmarkTerminalNoChargeStatus(
  benchmark: BenchmarkCaseContext | undefined,
  attempt: SendUpstreamAttemptResult
): number | null {
  if (!benchmark) return null;
  if (attempt.type === 'unknown-gateway-model') return 404;
  if (attempt.type === 'error' && attempt.notInvoked === true) return attempt.response.status;
  return null;
}

export async function handleLlmProxyRequest(
  request: NextRequest,
  options?:
    | { benchmark?: BenchmarkCaseContext; parsedBody?: unknown; isolated?: false }
    | { isolated: true; benchmark?: never; parsedBody?: never }
): Promise<NextResponseType<unknown>> {
  const requestStartedAt = performance.now();
  // Bouncer and UTC pricing windows need wall time, not the monotonic latency clock above.
  const requestStartedAtMs = Date.now();
  const benchmark = options?.benchmark;
  const isolated = options?.isolated === true;

  const url = new URL(request.url);
  const path = isolated ? parseIsolatedInferencePath(url) : parseLlmProxyPath(url);
  if (!path) return invalidPathResponse();
  if (isolated && request.method !== 'POST') return invalidPathResponse();

  const rawIpAddress = rawClientIp(request);
  const countryCode = requestCountryCode(request.headers);

  // A benchmark case request is authenticated by its signed assignment and is bounded by the
  // Worker's per-case concurrency, so it is not subject to the per-account inference cap: its
  // bearer is not a user token and an IP-keyed allowance would count every case as one account.
  // Direct installation grants serve only bot chat completions. A bot runtime lease
  // arrives through the Cloud Agent proxy with the caller's own feature header (or
  // none) and on whichever inference endpoint the model uses, so it gets its own
  // route on every one; the lease branch itself stays selector-gated.
  const bearerRoute = isolated
    ? 'isolated-inference'
    : request.method !== 'POST'
      ? undefined
      : path.kind === 'chat_completions'
        ? request.headers.get(FEATURE_HEADER) === 'bot'
          ? 'bot-chat'
          : 'ci-chat'
        : path.kind === 'responses'
          ? 'responses'
          : 'other-chat';
  primeBouncerDecide();
  const gatewayBearer = benchmark
    ? undefined
    : await resolveGatewayBearer(request.headers, bearerRoute);
  if (isolated && gatewayBearer === undefined) return invalidTokenResponse();
  if (!benchmark) {
    // Cap the account before this function starts any database work. Every WAF
    // rule in front of this route counts per IP, so an actor rotating addresses
    // buys one allowance per address; this one counts the account itself.
    //
    // Account authorization reads the replica, so the cap must run before that
    // query. A signed legacy bearer or a verified UTS subject keys the cap.
    const accountRateLimited = await gatewayAccountRateLimitRejection(
      request,
      rawIpAddress,
      gatewayBearer
    );
    if (accountRateLimited) return accountRateLimited;
  }

  // Free models also serve anonymous callers, so a missing credential resolves to
  // an anonymous caller here; paid models reject it once the model is known.
  // A benchmark request never mints or accepts a user token: its caller is the
  // signed payer/actor row the Worker named, and the assignment is verified before
  // this function runs.
  const isolatedCaller =
    isolated && gatewayBearer
      ? resolveGatewayCaller(await getIsolatedGatewayUserFromAuth(request.headers, gatewayBearer), {
          allowAnonymous: false,
          passThroughAuthFailure: true,
        })
      : null;
  if (isolatedCaller?.kind === 'rejected') return isolatedCaller.response;
  const callerPromise: Promise<GatewayCaller> = isolatedCaller
    ? Promise.resolve(isolatedCaller)
    : benchmark
      ? resolveBenchmarkCaller(benchmark.assignment)
      : getGatewayUserFromAuth(request.headers, gatewayBearer).then(auth =>
          resolveGatewayCaller(auth, { allowAnonymous: true, ipAddress: rawIpAddress })
        );
  // Invalid requests return before anything awaits auth. Keep those paths from
  // surfacing auth failures as unhandled rejections.
  void callerPromise.catch(() => {});
  let requestBodyText: string | undefined;
  let failoverRequestBody: { bodyText: string } | { parsedBody: NonNullable<unknown> | null };
  let parsed: ReturnType<typeof parseLlmProxyRequest>;
  if (isolated) {
    const body = await readIsolatedInferenceBody(request);
    if (body === null || request.headers.has('x-kilo-max-cost-microdollars')) {
      return invalidRequestResponse();
    }
    const parsedBody = {
      ...body,
      ...(path.kind === 'responses' && { store: false }),
      provider: {
        only: [ISOLATED_INFERENCE_PROVIDER],
        order: [ISOLATED_INFERENCE_PROVIDER],
        allow_fallbacks: false,
      },
    };
    failoverRequestBody = { parsedBody };
    parsed = parseLlmProxyRequestBody(path, parsedBody, rawIpAddress);
  } else if (options?.parsedBody !== undefined) {
    const parsedBody = options.parsedBody;
    failoverRequestBody = { parsedBody };
    if (inStreamDebugMode) debugSaveProxyRequest(JSON.stringify(parsedBody));
    parsed = parseLlmProxyRequestBody(path, parsedBody, rawIpAddress);
  } else {
    const bodyRead = await readRequestText(request, INFERENCE_BODY_LIMIT);
    if (!bodyRead.ok) {
      return bodyRead.reason === 'too_large' ? requestTooLargeResponse() : invalidRequestResponse();
    }
    const bodyText = bodyRead.value;
    requestBodyText = bodyText;
    failoverRequestBody = { bodyText };
    debugSaveProxyRequest(bodyText);
    parsed = parseLlmProxyRequest(path, bodyText, rawIpAddress);
  }
  if (!parsed.ok) return parsed.response;
  const { request: requestBodyParsed, requestPrivacy, ipAddress } = parsed;
  const requestProvider = requestBodyParsed.body.provider;
  const requestedModel = requestBodyParsed.body.model;
  const requestedModelLowerCased = requestedModel.toLowerCase();

  if (benchmark) {
    // The exact signed concrete model, never a routed alias and never a virtual auto model.
    if (signedModelViolation(benchmark.assignment, requestedModel)) {
      return benchmarkRefusalResponse('payer_unavailable', false);
    }
  }

  // A bot bearer was IP-capped before authorization. Charge the linked account as
  // soon as authorization resolves — before funding, routing, or guardrail work
  // starts — so an over-cap request is refused without incurring scan charges.
  if (gatewayBearer?.kind === 'uts-bot' || gatewayBearer?.kind === 'uts-bot-runtime') {
    const botCaller = await callerPromise;
    if (botCaller.kind === 'signed-in') {
      const botAccountRateLimited = await gatewayValidatedBotRateLimitRejection(
        request,
        gatewayBearer
      );
      if (botAccountRateLimited) return botAccountRateLimited;
    }
  }

  const mayUseCustomLlm = async (customLlm: CustomLlm) => {
    if (!isCustomLlmServedInCountry(customLlm.definition, countryCode)) return false;
    const caller = await callerPromise;
    return (
      caller.kind !== 'rejected' &&
      (await isEligibleForCustomLlm(
        customLlm,
        caller.user,
        caller.kind === 'signed-in' ? caller.organizationId : undefined
      ))
    );
  };
  if (!isolated) {
    const legacyResponse = await legacyModelResponse(
      requestedModelLowerCased,
      'direct',
      mayUseCustomLlm
    );
    if (legacyResponse) return legacyResponse;
  }

  const promptInfoResolver = createRequestPromptInfoResolver(requestBodyParsed);
  const feature = validateFeatureHeader(
    request.headers.get(FEATURE_HEADER) ||
      determineFallbackFeature(
        requestBodyParsed,
        request.headers.get('user-agent'),
        promptInfoResolver
      )
  );

  // An unauthenticated caller has no balance, allowance, or payer. Type it as
  // the full read result so the union does not hide those optional fields.
  const anonymousBalance: BalanceAndOrgSettings = {
    balance: 0,
    settings: undefined,
    plan: undefined,
  };
  const balanceAndSettingsPromise = callerPromise.then(caller =>
    caller.kind === 'signed-in'
      ? readGatewayBalance(caller.user, caller.organizationId, requestedModelLowerCased, {
          // A benchmark case never initiates a purchase for its payer, and it reads the
          // primary: the same payer may have just been debited by an earlier case request.
          noAutoTopUp: Boolean(benchmark),
          fresh: Boolean(benchmark),
          // An organization bot key pays from the organization balance, never a member allowance.
          organizationBot: isOrganizationBot(caller.botId),
        })
      : anonymousBalance
  );
  const organizationGroupContextPromise = callerPromise.then(async caller => {
    if (caller.kind !== 'signed-in' || !caller.organizationId) return null;
    return await getOrganizationGroupPolicyContext({
      organizationId: caller.organizationId,
      // An organization bot key inherits organization-level policy, never a member's groups.
      subject: isOrganizationBot(caller.botId)
        ? { type: 'defaultAccess' }
        : { type: 'member', kiloUserId: caller.user.id },
      fromDb: readDb,
    });
  });
  const organizationGroupPolicyPromise = organizationGroupContextPromise.then(
    context => context && evaluateEffectiveModelAccessPolicy(context)
  );
  // Model resolution and provider selection both consult the caller's keys; read them once, lazily.
  let storedByokKeys: Promise<StoredByokKeys> | undefined;
  const loadStoredByokKeys = () =>
    (storedByokKeys ??= callerPromise.then(caller =>
      caller.kind === 'signed-in'
        ? getStoredByokKeys(readDb, byokOwner(caller.user.id, caller.organizationId))
        : NO_STORED_BYOK_KEYS
    ));
  // Some early returns do not await organization policy. Keep those paths from
  // surfacing policy-context failures as unhandled rejections.
  void organizationGroupPolicyPromise.catch(() => {});

  const headers = readLlmProxyHeaders(request);
  // A benchmark case request's usage id is minted by the Worker and signed into the
  // assignment, so `microdollar_usage.id` is known before the call and a replay cannot
  // double-charge. Every other request keeps a fresh server-side id.
  const usageId = benchmark ? benchmark.assignment.usageId : createUsageId();
  // The project the usage context records, which only the signed assignment sets for a benchmark.
  const projectId = benchmark
    ? benchmark.assignment.projectId
    : extractFraudAndProjectHeaders(request).projectId;

  const enkryptAdmission = await Promise.all([callerPromise, balanceAndSettingsPromise]).then(
    ([caller, account]) =>
      admitEnkryptGuardrail(caller, account, () =>
        organizationGroupContextPromise.then(
          context => context?.groups.map(group => group.id) ?? []
        )
      )
  );
  if (enkryptAdmission.kind === 'rejected') return enkryptAdmission.response;

  const logClientDisconnect = () => {
    // The request signal is forwarded to the upstream fetch and to the response
    // stream reader, so this disconnect also aborts them. Any abort/cancellation
    // logged for this request after this line is a consequence of the client
    // going away, not an upstream provider failure.
    console.log(
      'AI gateway client disconnected (aborting in-flight upstream work for this request), requested model: %s',
      requestedModelLowerCased,
      {
        path: url.pathname,
        elapsed_ms: Math.round(performance.now() - requestStartedAt),
        client_request_id: headers.clientRequestId,
        session_id: headers.sessionId,
        vercel_request_id: headers.vercelRequestId,
        ...(headers.traceContext && { traceId: headers.traceContext.traceId }),
      }
    );
  };
  if (request.signal.aborted) {
    logClientDisconnect();
  } else {
    request.signal.addEventListener('abort', logClientDisconnect, { once: true });
  }

  const { settings: privacySettings } = await balanceAndSettingsPromise;
  const effectivePrivacy = getEffectiveProviderPrivacy(
    requestPrivacy,
    privacySettings?.data_collection
  );
  if (Object.keys(effectivePrivacy).length > 0) {
    requestBodyParsed.body.provider = { ...requestProvider, ...effectivePrivacy };
  }

  // Snapshot normalized privacy before model-specific provider transforms.
  const modelResolution = isolated
    ? ({ kind: 'direct' } as const)
    : await resolveModel({
        request: requestBodyParsed,
        requestBodyText,
        autoDecisionToken: request.headers.get(AUTO_DECISION_HEADER),
        ipAddress,
        headers,
        providerHints: redactProviderHints(requestBodyParsed.body),
        effectivePrivacy,
        callerPromise,
        balanceAndSettingsPromise,
        organizationGroupPolicyPromise,
        loadStoredByokKeys,
        feature,
      });
  // An unavailable router yields to the caller's auth failure and still owes classifier cost, so
  // it is answered after admission.
  if (modelResolution.kind === 'rejected' && modelResolution.failure.kind !== 'unavailable') {
    // A custom router or a signed decision refuses an anonymous caller here, before the caller is
    // admitted: the challenge belongs on this 401 exactly as on the ones below.
    return withGatewayOAuthChallenge(
      request,
      autoRoutingFailureResponse(modelResolution.failure, requestedModelLowerCased)
    );
  }

  const effectiveModelIdLowerCased = requestBodyParsed.body.model.toLowerCase();
  // Overlaps routing work; a failed lookup only drops the profile header.
  const anthropicUserProfilePromise = isolated
    ? null
    : callerPromise
        .then(caller =>
          caller.kind === 'signed-in'
            ? resolveGatewayAnthropicUserProfile({
                model: effectiveModelIdLowerCased,
                user: caller.user,
                organizationId: caller.organizationId,
              })
            : null
        )
        .catch((error: unknown) => {
          console.error('Failed to resolve the Anthropic user profile', error);
          return null;
        });
  const customLlm = isolated ? null : await findCustomLlm(effectiveModelIdLowerCased);
  const authSpan = startInactiveSpan({ name: 'auth-check' });
  const caller = await callerPromise;
  authSpan.end();
  if (caller.kind === 'rejected') return withGatewayOAuthChallenge(request, caller.response);

  const isPrivateCustomLlm = customLlm !== null && !isPublicCustomLlm(customLlm.definition);
  // Anonymous callers cannot use private custom LLMs, so those are never publicly free, and
  // neither are ids a BYOK key's owner pays for.
  const model =
    isolated || isPrivateCustomLlm ? null : await resolveAdmissionModel(effectiveModelIdLowerCased);
  const isPubliclyFreeModel =
    model?.isFree && !(await isOwnerByokModelId(effectiveModelIdLowerCased));
  // A free public custom LLM can still require authentication; signed-in callers keep the free
  // model rate limits.
  const allowsAnonymousCaller =
    isPubliclyFreeModel && (customLlm === null || allowsAnonymousCustomLlm(customLlm.definition));

  if (caller.kind === 'anonymous' && !allowsAnonymousCaller) {
    return withGatewayOAuthChallenge(request, paidModelAuthRequiredResponse());
  }
  if (isPubliclyFreeModel) {
    const rejection = await modelAdmissionRejection({ request, caller, model, feature });
    if (rejection) return rejection;
  }
  // Bouncer takes a bare IP literal. Normalize once here and reuse the value for
  // the report-only decide call and the usage event, which share this request.
  const clientIp = bareIpLiteral(ipAddress);
  const { user } = caller;
  // Anonymous callers were refused above, since such a model never allows them. Started here so
  // the lookup overlaps provider selection.
  const dataConsentPromise =
    customLlm && requiresCustomLlmDataConsent(customLlm.definition) && caller.kind === 'signed-in'
      ? isOrganizationBot(caller.botId)
        ? Promise.resolve(null)
        : getCustomLlmDataConsentDate(readDb, caller.user.user_numeric_id, customLlm.public_id)
      : null;
  // An earlier refusal may return without awaiting it.
  void dataConsentPromise?.catch(() => {});
  const organizationId = caller.kind === 'signed-in' ? caller.organizationId : undefined;
  const botId = caller.kind === 'signed-in' ? caller.botId : undefined;
  // Every personal accounting field names the request's principal, never the funding member.
  const principalKiloUserId = resolveGatewayPrincipal({ userId: user.id, organizationId, botId });

  // Resolve the header-derived usage fields once here so decide, usage, and the
  // classifier-overhead billing below share one read.
  const usageBase = gatewayUsageContextBase(request, caller, { requestStartedAt });
  const { fraudHeaders } = usageBase.context;

  // Start the one decide alongside balance and provider work; it is awaited just before the
  // upstream call. The event id is generated server-side so decide and usage share one identity
  // for this request.
  const ja4Digest = fraudHeaders.http_x_vercel_ja4_digest;
  const bouncer = isAnonymousContext(user)
    ? anonymousBouncerRequest({ ip: clientIp, ja4Digest })
    : signedInBouncerRequest({
        ip: clientIp,
        ja4Digest,
        userId: principalKiloUserId,
        organizationId,
        feature,
      });
  const bouncerVerdictPromise =
    bouncer.kind === 'signed-in'
      ? bouncer.decide(
          balanceAndSettingsPromise.then(({ balance, plan, payer }) => ({
            tier: bouncerDecideTier(organizationId, plan, balance),
            payer,
          }))
        )
      : bouncer.decide();

  if (!isolated && !isAnonymousContext(user)) {
    billLegacyClassifierCost(modelResolution, {
      ...usageBase.context,
      api_kind: requestBodyParsed.kind,
      requested_model: requestedModelLowerCased,
      feature,
      clientRequestId: headers.clientRequestId,
    });
  }
  if (modelResolution.kind === 'rejected') {
    return withGatewayOAuthChallenge(
      request,
      autoRoutingFailureResponse(modelResolution.failure, requestedModelLowerCased)
    );
  }
  if (effectiveModelIdLowerCased !== requestedModelLowerCased) {
    const routedResponse = await legacyModelResponse(
      effectiveModelIdLowerCased,
      'routed',
      mayUseCustomLlm
    );
    if (routedResponse) return routedResponse;
  }
  const autoModel = modelResolution.kind === 'routed' ? modelResolution.autoModel : null;
  const routingUsage = modelResolution.kind === 'routed' ? modelResolution.routingUsage : null;

  const requestCostLimit = request.headers.get('x-kilo-max-cost-microdollars');
  const providerMetadataCapture = createAiProviderMetadataCapture(
    usageId,
    headers.vercelRequestId,
    getMaxTokens(requestBodyParsed),
    routingUsage?.routing_candidates
  );
  const providerPolicy = await resolveProviderAndPolicy({
    request: requestBodyParsed,
    model: effectiveModelIdLowerCased,
    requestProvider,
    customLlm,
    modelResolution,
    user,
    organizationId,
    botId,
    countryCode,
    taskId: headers.sessionId,
    boundedSpending: requestCostLimit !== null,
    providerMetadataCapture,
    effectivePrivacy,
    balanceAndSettingsPromise,
    organizationGroupPolicyPromise,
    managedRoutesOnly: Boolean(benchmark),
    isolated,
    // Only a benchmark call may rotate: an ordinary request keeps its generic 402.
    markPayerRefusal: benchmark
      ? (reason: 'payment_refused' | 'payer_unavailable') => benchmarkRefusalResponse(reason, false)
      : undefined,
    loadStoredByokKeys,
  });
  if (!providerPolicy.ok) return providerPolicy.response;
  // After every model and provider policy, so a user is only sent to accept terms of a model
  // they may use.
  if (dataConsentPromise && customLlm && isOrganizationBot(botId)) {
    return modelDataConsentBotRefusedResponse(customLlm.definition.display_name);
  }
  if (dataConsentPromise && (await dataConsentPromise) === null && customLlm) {
    return modelDataConsentRequiredResponse({
      modelId: customLlm.public_id,
      displayName: customLlm.definition.display_name,
      consentUrl: customLlmDataConsentUrl(customLlm.public_id),
    });
  }
  const { route, failoverRoutes, isNonTrialEnterprise, dataRegion } = providerPolicy;

  console.debug(`Routing request to ${route.provider.type}`, {
    byokProviderIds: route.userByok?.map(byok => byok.providerId) ?? null,
  });

  const promptInfo = promptInfoResolver.getPromptInfo();
  const requestStartDate = new Date(requestStartedAtMs);
  const bouncerUsageFields = {
    occurredAt: requestStartDate,
    clientAttributed: usageBase.clientAttributed,
    requestedLogprobs: requestedLogprobs(requestBodyParsed.body),
    samples: requestedSamples(requestBodyParsed.body),
    // Hash now (about 0.1 ms for the 4 KiB cap), so the raw prompt never rides on the
    // usage context, which reaches Sentry and several helpers.
    promptSimHash: simHash64(lastUserPromptText(requestBodyParsed) ?? ''),
  };
  const usageContext: MicrodollarUsageContext = {
    ...usageBase.context,
    // The signed assignment, not the caller's header, owns the reserved benchmark project
    // namespace. `extractFraudAndProjectHeaders` strips a caller-supplied one, so this is the
    // only writer of a benchmark project id.
    ...(benchmark ? { project_id: benchmark.assignment.projectId } : {}),
    api_kind: requestBodyParsed.kind,
    provider: route.provider.type,
    requested_model: effectiveModelIdLowerCased,
    is_free: route.isFree,
    promptInfo,
    reasoning_setting: extractReasoningSetting(requestBodyParsed.body, requestBodyParsed.kind),
    isStreaming: requestBodyParsed.body.stream === true,
    user_byok: !!route.userByok,
    has_tools: (requestBodyParsed.body.tools?.length ?? 0) > 0,
    feature,
    auto_model: autoModel,
    routing_usage: routingUsage,
    clientRequestId: headers.clientRequestId,
    usageId,
    providerMetadataCapture,
    bouncer: await (bouncer.kind === 'signed-in'
      ? bouncer.usage(
          bouncerUsageFields,
          balanceAndSettingsPromise.then(({ payer }) => payer)
        )
      : bouncer.usage(bouncerUsageFields)),
  };

  setTag('ui.ai_model', requestBodyParsed.body.model);

  sentryRootSpan()?.setAttribute(
    'openrouter.time_to_request_start_ms',
    performance.now() - requestStartedAt
  );

  const openrouterRequestSpan = startInactiveSpan({
    name: 'upstream-request-start',
    op: 'http.client',
  });

  // The one decide for this request, bounded by its 500 ms budget. Only an enforced verdict
  // rejects; every other outcome sends the request.
  const bouncerVerdict = await bouncerVerdictPromise;
  const bouncerRejection = bouncer.apply(bouncerVerdict, usageContext.bouncer);
  if (bouncerRejection) return bouncerRejection;

  // The scan costs credits, so it starts only once no model, policy or bouncer check can refuse the
  // request. Its blocking detectors are awaited before the upstream call; log-only detectors are
  // never awaited. Parts are extracted inside the promise so an extraction failure rejects the
  // guardrail, failing closed.
  const enkryptInput = enkryptAdmission.inputGuardrail;
  const enkryptGuardrail =
    enkryptInput === null
      ? null
      : startEnkryptInputGuardrail(
          Promise.resolve(enkryptInput).then(() => ({
            ...enkryptInput,
            sessionId: headers.sessionId,
            microdollarUsageId: usageId,
            requestedModel: requestedModelLowerCased,
            projectId,
            // From the verified assignment only: no header can claim benchmark provenance.
            benchmarkCase: Boolean(benchmark),
            apiKind: requestBodyParsed.kind,
            clientRequestId: headers.clientRequestId,
            parts: extractRequestParts(requestBodyParsed),
          })),
          request.signal
        );
  if (enkryptGuardrail) {
    providerMetadataCapture?.captureEnkryptReport(() => enkryptGuardrail.report());
  }
  const requestLogging = {
    usage_id: usageId,
    user: caller.kind === 'signed-in' ? caller.user : null,
    organization_id: organizationId || null,
    session_id: usageContext.session_id,
    vercel_request_id: headers.vercelRequestId,
    request: requestBodyParsed,
    ...(enkryptGuardrail
      ? { enkrypt: (captureResponse?: boolean) => enkryptGuardrail.requestLogs(captureResponse) }
      : {}),
  };
  const guardrailVerdict = enkryptGuardrail
    ? await enkryptGuardrail.awaitVerdict()
    : ({ action: 'skip' } as const);
  const guardrailRejection = enkryptGuardrailRejectionResponse(
    requestBodyParsed.kind,
    guardrailVerdict
  );
  if (guardrailRejection) {
    // The disconnect was already logged; nobody reads this rejection.
    if (request.signal.aborted) return guardrailRejection;
    await logUnrewrittenResponse({
      response: guardrailRejection.clone(),
      model: effectiveModelIdLowerCased,
      logging: requestLogging,
      error: { guardrail_rejection: guardrailVerdict.action },
    });
    return guardrailRejection;
  }
  const requestCostBalance = requestCostLimit !== null ? await balanceAndSettingsPromise : null;
  const anthropicUserProfile = await anthropicUserProfilePromise;
  if (
    anthropicUserProfile &&
    isAnthropicUserProfileRoute(route) &&
    (anthropicUserProfile.userProfileId === null
      ? anthropicUserProfile.create
      : anthropicUserProfile.needsRepair)
  ) {
    // This request goes out unattributed or with the canonical root profile;
    // later ones carry the stored and repaired profile.
    const { subject } = anthropicUserProfile;
    after(() =>
      ensureAnthropicUserProfile(subject, countryCode).then(
        () => undefined,
        (error: unknown) => console.error('Failed to create an Anthropic user profile', error)
      )
    );
  }

  // A benchmark case request makes its one trusted pre-provider check here: the Worker
  // re-reads the case fence, the selected payer and the platform latch. Everything above this
  // line has made no provider call, so a refusal is safe; everything below may spend money.
  if (benchmark) {
    if (requestCostLimit !== null) {
      // Bounded spending needs a strict text-only schema and rejects the tool continuations a
      // benchmark case sends. Refuse instead of silently forwarding an unbounded request.
      return benchmarkRefusalResponse('pre_upstream_refused', false);
    }
    const refusal = await requestBenchmarkAdmission(benchmark.assignment);
    if (refusal) return benchmarkRefusalResponse(refusal.reason, refusal.retryable);
    benchmark.state.admitted = true;
  }

  const effectiveFailoverRoutes = benchmark ? [] : failoverRoutes;
  const {
    attempt,
    providerContext,
    request: sentRequest,
    failoverAttempts,
  } = await sendUpstreamWithFailover(
    {
      providerContext: route,
      request: requestBodyParsed,
      ...(effectiveFailoverRoutes.length > 0 && {
        cloneRequest:
          'bodyText' in failoverRequestBody
            ? createFailoverRequestCloner(path, failoverRequestBody.bodyText, requestBodyParsed)
            : createFailoverRequestCloner(
                path,
                undefined,
                requestBodyParsed,
                failoverRequestBody.parsedBody
              ),
      }),
      requestedModel: effectiveModelIdLowerCased,
      fraudHeaders,
      // Upstream safety attribution names the request's principal, never the funding member.
      userId: principalKiloUserId,
      organizationId: organizationId ?? null,
      sessionId: headers.sessionId,
      taskId: headers.taskId,
      isNonTrialEnterprise,
      search: url.search,
      method: request.method,
      signal: request.signal,
      vercelRequestId: headers.vercelRequestId,
      ...(headers.traceContext ? { traceContext: headers.traceContext } : {}),
      dataRegion,
      anthropicUserProfileId: anthropicUserProfile?.userProfileId ?? null,
      costLimit:
        requestCostLimit !== null && requestCostBalance
          ? {
              maximumMicrodollars: requestCostLimit,
              availableBalanceMicrodollars: Math.floor(requestCostBalance.balance * 1_000_000),
            }
          : undefined,
    },
    // A benchmark case never fails over to another credential: the measurement transport is
    // fixed at admission, and a key failover would change it and bill a different account.
    effectiveFailoverRoutes
  );
  if (failoverAttempts) providerMetadataCapture?.captureRouteFailoverAttempts(failoverAttempts);
  const terminalStatus = benchmarkTerminalNoChargeStatus(benchmark, attempt);
  if (terminalStatus !== null) {
    recordTerminalNoChargeReceipt(usageContext, terminalStatus, logMicrodollarUsage, after);
  }
  const pin =
    modelResolution.kind === 'routed' && modelResolution.autoFreeStickiness
      ? createAutoFreePinLifecycle(modelResolution.autoFreeStickiness, request.signal)
      : undefined;
  if (attempt.type !== 'success') {
    const response =
      attempt.type === 'unknown-gateway-model'
        ? unknownModelResponse(effectiveModelIdLowerCased)
        : attempt.response;
    pin?.onResponse(response);
    return response;
  }
  usageContext.provider = providerContext.provider.type;
  // A Kilo-credits fallback after failed BYOK attempts is billed like any Kilo-paid request. Its
  // free class matches the BYOK route's, since catalog-mode keys never serve free models.
  usageContext.user_byok = !!providerContext.userByok;
  usageContext.pricing = providerContext.pricing
    ? resolveRequestPricing(providerContext.pricing, requestStartDate)
    : null;

  const response = await respondToUpstream({
    streamObserver: pin?.streamObserver,
    upstream: attempt,
    request: sentRequest,
    model: effectiveModelIdLowerCased,
    requestedModel: requestedModelLowerCased,
    providerResult: providerContext,
    user,
    organizationId,
    usageContext,
    upstreamSpan: openrouterRequestSpan,
    requestStartedAt,
    briefingSettlementToken: isolated ? null : request.headers.get(BRIEFING_SETTLEMENT_HEADER),
    logging: { ...requestLogging, request: sentRequest },
    keepAliveUntilFirstByte: caller.kind === 'signed-in' && caller.cloudAgentRuntimeProxied,
  }).catch((error: unknown) => {
    pin?.onFailure();
    throw error;
  });
  pin?.onResponse(response, attempt.response);
  if (
    !process.env.VERCEL_ENV &&
    process.env.NODE_ENV !== 'production' &&
    process.env.MANUAL_REQUEST_CLASSIFICATION_ENABLED === 'true' &&
    !benchmark &&
    !isolated &&
    caller.kind === 'signed-in' &&
    !isAnonymousContext(user) &&
    !isOrganizationBot(botId) &&
    modelResolution.kind === 'direct' &&
    !requestedModelLowerCased.startsWith('kilo-auto/') &&
    customLlm === null &&
    !providerContext.isFree &&
    !providerContext.userByok &&
    !providerContext.skipBalanceCheck &&
    effectivePrivacy.data_collection !== 'deny' &&
    attempt.response.ok &&
    response.ok &&
    isManualClassificationFeature(validateFeatureHeader(request.headers.get(FEATURE_HEADER)))
  ) {
    const { sessionId, clientRequestId } = headers;
    if (sessionId) {
      after(async () => {
        try {
          const { plan, settings } = await balanceAndSettingsPromise;
          if (organizationId && !plan) return;
          const { openRouterDisabled, dataRegion } = getOrganizationGatewaySettings({
            id: organizationId,
            plan,
            settings,
          });
          const permitted = await getPermittedClassifiers({
            policy: await organizationGroupPolicyPromise,
            privacy: effectivePrivacy,
            openRouterDisabled,
            dataRegion,
          });
          if (
            permitted.allowedClassifiers &&
            Object.keys(permitted.allowedClassifiers).length === 0 &&
            !permitted.regionalClassifiers
          )
            return;
          await classifyManualRequest({
            apiKind: requestBodyParsed.kind,
            body:
              requestBodyText === undefined ? requestBodyParsed.body : JSON.parse(requestBodyText),
            bodyBytes:
              requestBodyText === undefined ? undefined : Buffer.byteLength(requestBodyText),
            userId: user.id,
            organizationId: organizationId ?? null,
            sessionId,
            clientRequestId,
            requestedModel: requestedModelLowerCased,
            usageId,
            classifierPolicy: { classifierProvider: effectivePrivacy, ...permitted },
          });
        } catch {
          metrics.count('manual_classification_background_error', 1);
        }
      });
    } else {
      metrics.count('manual_classification_skip', 1, { attributes: { reason: 'no_session' } });
    }
  }

  return response;
}
