import { KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';
import {
  isOrganizationBot,
  resolveGatewayPrincipalUserId as resolveGatewayPrincipal,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import {
  AutoRoutingPreviewPublicRequestSchema,
  AutoRoutingPreviewRequestSchema,
  CLASSIFIER_NOT_ALLOWED_ERROR,
  estimateRoutingTokens,
  type AutoRoutingPreviewPublicRequest,
  type AutoRoutingPreviewPublicResponse,
  type BenchmarkPair,
  isVirtualAutoModelId,
  normalizeClassifierInput,
} from '@kilocode/auto-routing-contracts';
import { OPENROUTER_SYSTEM_ONE_URL } from '@kilocode/auto-routing-contracts/classifier';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { parseTraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';
import { fetchAutoRoutingPreview } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-decision';
import { classifierNotAllowedResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { getPreviewCandidateComparisons } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-preview-comparisons';
import { evaluateClassifiers } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-classifier-policy';
import {
  autoRoutingPolicyForCaller,
  candidateModelIdsFromTable,
  deniedAutoRoutingModelIdsForMember,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import { getConfiguredUnavailableModelIdSet } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import {
  gatewayAccountRateLimitRejection,
  gatewaySettingsRejection,
  paidUsageRejection,
  resolveGatewayCaller,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { getOrganizationGatewaySettings } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import { getGatewayUserFromAuth, resolveGatewayBearer } from './gateway-bearer';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { autoRoutingPreviewRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  bareIpLiteral,
  bouncerDecideTier,
  rawClientIp,
} from '@kilocode/web-shared/lib/bouncer/inference';
import { signedInBouncerRequest } from '@kilocode/web-shared/lib/bouncer/request';
import { primeBouncerDecide, usageEventWireBody } from '@kilocode/web-shared/lib/bouncer/client';
import { FEATURE_HEADER, validateFeatureHeader } from '@kilocode/web-shared/lib/feature-detection';

const PREVIEW_BODY_BYTES = 64 * 1024;
const PREVIEW_LIMIT = 5;
const MINUTE_MS = 60_000;
const CounterResultSchema = z.tuple([z.number().int().positive(), z.literal(1)]);

function previewError(status: number, code: string, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('cache-control', 'no-store');
  return NextResponse.json({ error: code }, { status, headers: responseHeaders });
}

async function readPreviewInput(
  request: Request
): Promise<AutoRoutingPreviewPublicRequest | NextResponse> {
  if (!request.body) return previewError(400, 'invalid_preview');
  const read = await readBoundedStream(request.body, PREVIEW_BODY_BYTES);
  if (!read.ok) return previewError(413, 'preview_too_large');

  try {
    const parsed = AutoRoutingPreviewPublicRequestSchema.safeParse(
      JSON.parse(new TextDecoder().decode(read.bytes))
    );
    return parsed.success ? parsed.data : previewError(400, 'invalid_preview');
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return previewError(400, 'invalid_preview');
  }
}

async function takePreviewQuota(userId: string): Promise<NextResponse | null> {
  const now = Date.now();
  const minute = Math.floor(now / MINUTE_MS);
  const key = autoRoutingPreviewRedisKey(userId, minute);
  // This pre-spend decision needs the shared primary counter and an atomic expiry.
  // Use the longer write timeout because requests in sfo1 reach the primary in fra1.
  const redis = await getDeferredRedisClient();
  const result = CounterResultSchema.parse(await redis.multi().incr(key).expire(key, 60).exec());
  return result[0] <= PREVIEW_LIMIT
    ? null
    : previewError(429, 'preview_rate_limited', {
        'retry-after': String(
          Math.max(1, Math.ceil(((minute + 1) * MINUTE_MS - Date.now()) / 1000))
        ),
      });
}

type ModelVerdict = { denied: boolean; target: string };
type PreviewPolicy = ReturnType<typeof previewPolicy>;

/** Recheck the exact model IDs when the worker and gateway see different routing tables. */
function previewPolicy(
  userId: string,
  organizationId: string | undefined,
  organizationBot: boolean
) {
  // Selection, drift, comparison and current-model checks reuse each ID's verdict in this request.
  const verdicts = new Map<string, Promise<ModelVerdict>>();

  function verdictsFor(ids: readonly string[]): Promise<ModelVerdict>[] {
    const missing = ids.filter(id => !verdicts.has(id));
    let batch: Promise<Map<string, ModelVerdict>> | undefined;
    return ids.map(id => {
      const cached = verdicts.get(id);
      if (cached) return cached;
      batch ??= verdictsForCaller(userId, organizationId, organizationBot, missing);
      const verdict = batch.then(results => {
        const result = results.get(id);
        if (!result) throw new Error('Missing model policy verdict');
        return result;
      });
      verdicts.set(id, verdict);
      // A failed check is retried by the next caller rather than reused.
      verdict.catch(() => {
        if (verdicts.get(id) === verdict) verdicts.delete(id);
      });
      return verdict;
    });
  }

  return {
    deniedModels: async (modelIds: readonly string[]): Promise<Set<string>> => {
      const unique = [...new Set(modelIds)];
      const denied = new Set(unique.filter(isVirtualAutoModelId));
      if (unique.length === denied.size) return denied;

      const ids = unique.filter(id => !denied.has(id));
      const results = await Promise.all(verdictsFor(ids));
      ids.forEach((id, index) => {
        if (results[index]?.denied) denied.add(id);
      });
      return denied;
    },
    /** The canonical target of a concrete model allowed in the caller's scope, or null. */
    allowedTarget: async (modelId: string): Promise<string | null> => {
      if (isVirtualAutoModelId(modelId)) return null;
      const [verdict] = await Promise.all(verdictsFor([modelId]));
      return verdict && !verdict.denied ? verdict.target : null;
    },
  };
}

async function verdictsForCaller(
  userId: string,
  organizationId: string | undefined,
  organizationBot: boolean,
  modelIds: readonly string[]
): Promise<Map<string, ModelVerdict>> {
  const pairs = await Promise.all(
    modelIds.map(async id => ({ id, target: await resolveOpenRouterModelAlias(id) }))
  );
  const deniedInScope = new Set(
    await deniedAutoRoutingModelIdsForMember({
      userId,
      organizationId: organizationId ?? null,
      organizationBot,
      apiKind: 'chat_completions',
      modelIds: [...new Set(pairs.flatMap(({ id, target }) => [id, target]))],
    })
  );
  return new Map(
    pairs.map(({ id, target }) => [
      id,
      {
        target,
        denied:
          deniedInScope.has(id) ||
          deniedInScope.has(target) ||
          isVirtualAutoModelId(target) ||
          isLatestAliasId(target),
      },
    ])
  );
}

/** Resolve the caller's current model once; a failed lookup leaves it out of the comparison. */
async function resolvePreviewCurrentModel(
  currentModel: BenchmarkPair | undefined,
  policy: PreviewPolicy
): Promise<BenchmarkPair | null> {
  if (!currentModel) return null;
  try {
    const model = await policy.allowedTarget(currentModel.model.toLowerCase());
    return model ? { model, variant: currentModel.variant } : null;
  } catch (error) {
    console.warn('Auto routing preview current model unavailable', {
      reason:
        (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError'
          ? 'timeout'
          : 'lookup_failed',
    });
    return null;
  }
}

/** The preview and its policy evaluator belong to this authenticated request only. */
export async function prepareAutoRoutingPreview(request: Request) {
  if (!extractBearerToken(request.headers.get('authorization'))) {
    return { kind: 'error', response: previewError(401, 'unauthorized') } as const;
  }
  try {
    primeBouncerDecide();
    const gatewayBearer = await resolveGatewayBearer(request.headers);
    const ipAddress = rawClientIp(request);
    const floodRejection = await gatewayAccountRateLimitRejection(
      request,
      ipAddress,
      gatewayBearer
    );
    if (floodRejection) {
      floodRejection.headers.set('cache-control', 'no-store');
      return { kind: 'error', response: floodRejection } as const;
    }
    const auth = await getGatewayUserFromAuth(request.headers, gatewayBearer);
    const caller = resolveGatewayCaller(auth, {
      allowAnonymous: false,
      passThroughAuthFailure: true,
    });
    if (caller.kind === 'rejected') {
      caller.response.headers.set('cache-control', 'no-store');
      return { kind: 'error', response: caller.response } as const;
    }
    const parsed = await readPreviewInput(request);
    if (parsed instanceof NextResponse) return { kind: 'error', response: parsed } as const;
    const { profile, prompt, currentModel } = parsed;
    const { user, organizationId, botId } = caller;
    const organizationBot = isOrganizationBot(botId);
    const principalKiloUserId = resolveGatewayPrincipal({ userId: user.id, organizationId, botId });
    const limited = await takePreviewQuota(principalKiloUserId);
    if (limited) return { kind: 'error', response: limited } as const;
    const account = await getBalanceAndOrgSettings(
      organizationId,
      user,
      readDb,
      undefined,
      organizationBot
    );
    const gatewaySettings = getOrganizationGatewaySettings({
      id: organizationId,
      plan: account.plan,
      settings: account.settings,
    });
    // The classifier uses Kilo's OpenRouter credential, regardless of the candidate, except in an
    // inference region, where the worker decides whether it can classify.
    const classifierRefusal = gatewaySettingsRejection(gatewaySettings, {
      provider: { type: 'openrouter', apiUrl: OPENROUTER_SYSTEM_ONE_URL },
      userByok: null,
    });
    if (classifierRefusal && !gatewaySettings.dataRegion) {
      classifierRefusal.headers.set('cache-control', 'no-store');
      return { kind: 'error', response: classifierRefusal } as const;
    }
    const paymentRefusal = paidUsageRejection({
      user,
      organizationId,
      account,
      exempt: false,
      organizationBot,
    });
    if (paymentRefusal) {
      const response = await paymentRefusal();
      response.headers.set('cache-control', 'no-store');
      return { kind: 'error', response } as const;
    }
    const body = {
      model: `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}${profile}`,
      messages: [{ role: 'user', content: prompt }],
    };
    const input = normalizeClassifierInput('chat_completions', body);
    if (!input) return { kind: 'error', response: previewError(400, 'invalid_preview') } as const;
    const promptTokensEstimate = estimateRoutingTokens(body);
    const feature = validateFeatureHeader(request.headers.get(FEATURE_HEADER));
    const ja4Digest = request.headers.get('x-vercel-ja4-digest');
    const bouncer = signedInBouncerRequest({
      ip: bareIpLiteral(ipAddress),
      ja4Digest,
      userId: principalKiloUserId,
      organizationId,
      feature,
    });
    const verdict = bouncer
      .decide({
        tier: bouncerDecideTier(organizationId, account.plan, account.balance),
        payer: account.payer,
      })
      .then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
    const policy = previewPolicy(principalKiloUserId, organizationId, organizationBot);
    const { deniedModels } = policy;
    const table = await getCachedRoutingTable(profile);
    if (organizationId && !table) {
      return { kind: 'error', response: previewError(503, 'preview_unavailable') } as const;
    }
    const dataCollection = account.settings?.data_collection;
    const classifierProvider = dataCollection ? { data_collection: dataCollection } : undefined;
    const [tableDenied, configuredUnavailable, current, classifiers] = await Promise.all([
      deniedModels(candidateModelIdsFromTable(table)),
      getConfiguredUnavailableModelIdSet(),
      resolvePreviewCurrentModel(currentModel, policy),
      autoRoutingPolicyForCaller({
        userId: principalKiloUserId,
        organizationId: organizationId ?? null,
        organizationBot,
        apiKind: 'chat_completions',
        modelIds: [],
      }).then(callerPolicy =>
        evaluateClassifiers({
          policy: callerPolicy,
          privacy: classifierProvider,
          ...gatewaySettings,
        })
      ),
    ]);
    const deniedModelIds = new Set([...tableDenied, ...configuredUnavailable]);

    const settledVerdict = await verdict;
    if (!settledVerdict.ok) throw settledVerdict.error;
    const appliedVerdict = settledVerdict.value;
    const usage = await bouncer.usage(
      {
        occurredAt: new Date(),
        clientAttributed: feature !== null || Boolean(request.headers.get('x-kilocode-version')),
        requestedLogprobs: false,
        samples: null,
        promptSimHash: null,
      },
      account.payer
    );
    const bouncerRefusal = bouncer.apply(appliedVerdict, usage);
    if (bouncerRefusal) {
      bouncerRefusal.headers.set('cache-control', 'no-store');
      return { kind: 'error', response: bouncerRefusal } as const;
    }
    const bouncerSpendWatch =
      usage.spendWatch && usage.accountId !== null
        ? AutoRoutingPreviewRequestSchema.shape.bouncerSpendWatch.parse(
            usageEventWireBody({
              requestId: usage.requestId,
              accountId: usage.accountId,
              occurredAt: usage.occurredAt,
              ip: usage.clientIp,
              ja4: ja4Digest,
              apiKind: 'systemone',
              inputTokens: 0,
              outputTokens: 0,
              clientAttributed: usage.clientAttributed,
              feature,
              hasTools: false,
              requestedLogprobs: false,
            })
          )
        : undefined;
    const traceContext = parseTraceContext(request.headers);
    const previewParams = {
      input,
      router: profile,
      userId: principalKiloUserId,
      organizationId: organizationId ?? null,
      ...(classifierProvider && { classifierProvider }),
      ...(classifiers.allowed && { allowedClassifiers: classifiers.allowed }),
      ...(classifiers.regional && { regionalClassifiers: classifiers.regional }),
      ...(bouncerSpendWatch && { bouncerSpendWatch }),
      ...(deniedModelIds.size && { routingPolicy: { deniedModelIds: [...deniedModelIds] } }),
      ...(promptTokensEstimate > 0 && { constraints: { promptTokensEstimate } }),
      ...(current && { currentModel: current }),
    };
    const result = traceContext
      ? await fetchAutoRoutingPreview(previewParams, { traceContext })
      : await fetchAutoRoutingPreview(previewParams);
    if (!result)
      return { kind: 'error', response: previewError(503, 'preview_unavailable') } as const;
    if (result === CLASSIFIER_NOT_ALLOWED_ERROR) {
      if (!classifiers.conclusive) {
        return { kind: 'error', response: previewError(503, 'preview_unavailable') } as const;
      }
      const response = classifierNotAllowedResponse(gatewaySettings.dataRegion);
      response.headers.set('cache-control', 'no-store');
      return { kind: 'error', response } as const;
    }

    const {
      model,
      predictedVariant,
      taskType,
      subtaskType,
      classifierAttributes,
      comparisonContext,
    } = result;
    const allowedModel = model && !(await deniedModels([model])).has(model) ? model : null;
    const predictedModel = allowedModel ? { model: allowedModel, variant: predictedVariant } : null;
    const preview: Omit<AutoRoutingPreviewPublicResponse, 'comparisons'> = {
      model: allowedModel,
      predictedVariant: predictedModel?.variant ?? null,
      taskType,
      subtaskType,
      classifierAttributes,
    };
    return {
      kind: 'ok',
      preview,
      comparisons: await getPreviewCandidateComparisons({
        comparisonContext: comparisonContext ?? null,
        predictedModel,
        currentModel: current,
        deniedModels,
      }),
      deniedModels,
    } as const;
  } catch (error) {
    console.warn('Auto routing preview unavailable', {
      reason: error instanceof z.ZodError ? 'invalid_quota_result' : 'dependency_failed',
    });
    return { kind: 'error', response: previewError(503, 'preview_unavailable') } as const;
  }
}

export async function handleAutoRoutingPreview(request: Request): Promise<Response> {
  const result = await prepareAutoRoutingPreview(request);
  if (result.kind === 'error') return result.response;
  const body: AutoRoutingPreviewPublicResponse = {
    ...result.preview,
    comparisons: result.comparisons,
  };
  return NextResponse.json(body, { headers: { 'cache-control': 'no-store' } });
}
