import {
  isOrganizationBot,
  organizationBotUsageUserId,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { NextResponse } from 'next/server';
import * as z from 'zod';
import {
  AutoRouterSchema,
  AutoRoutingPreviewRequestSchema,
  estimateRoutingTokens,
  isVirtualAutoModelId,
  normalizeClassifierInput,
} from '@kilocode/auto-routing-contracts';
import { OPENROUTER_SYSTEM_ONE_URL } from '@kilocode/auto-routing-contracts/classifier';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { fetchAutoRoutingPreview } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-decision';
import {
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
  resolveOrganizationGatewaySettings,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { OrganizationFeaturesUnavailableError } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { temporarilyUnavailableResponse } from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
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
import { usageEventWireBody } from '@kilocode/web-shared/lib/bouncer/client';
import { FEATURE_HEADER, validateFeatureHeader } from '@kilocode/web-shared/lib/feature-detection';

const PREVIEW_BODY_BYTES = 64 * 1024;
const PREVIEW_LIMIT = 5;
const MINUTE_MS = 60_000;
const PreviewInputSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(8_000),
  profile: AutoRouterSchema,
});
const CounterResultSchema = z.tuple([z.number().int().positive(), z.literal(1)]);

function previewError(status: number, code: string, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('cache-control', 'no-store');
  return NextResponse.json({ error: code }, { status, headers: responseHeaders });
}

async function readPreviewInput(
  request: Request
): Promise<z.infer<typeof PreviewInputSchema> | NextResponse> {
  if (!request.body) return previewError(400, 'invalid_preview');
  const read = await readBoundedStream(request.body, PREVIEW_BODY_BYTES);
  if (!read.ok) return previewError(413, 'preview_too_large');

  try {
    const parsed = PreviewInputSchema.safeParse(JSON.parse(new TextDecoder().decode(read.bytes)));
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

/** Recheck the exact model IDs when the worker and gateway see different routing tables. */
function previewPolicy(
  userId: string,
  organizationId: string | undefined,
  organizationBot: boolean
) {
  return async (modelIds: readonly string[]): Promise<Set<string>> => {
    const unique = [...new Set(modelIds)];
    const denied = new Set(unique.filter(isVirtualAutoModelId));
    if (unique.length === denied.size) return denied;

    const pairs = await Promise.all(
      unique
        .filter(id => !denied.has(id))
        .map(async id => ({
          id,
          target: await resolveOpenRouterModelAlias(id),
        }))
    );
    const deniedInScope = organizationId
      ? new Set(
          await deniedAutoRoutingModelIdsForMember({
            userId,
            organizationId,
            organizationBot,
            apiKind: 'chat_completions',
            modelIds: [...new Set(pairs.flatMap(({ id, target }) => [id, target]))],
          })
        )
      : await getConfiguredUnavailableModelIdSet();
    for (const { id, target } of pairs) {
      if (
        deniedInScope.has(id) ||
        deniedInScope.has(target) ||
        isVirtualAutoModelId(target) ||
        isLatestAliasId(target)
      ) {
        denied.add(id);
      }
    }
    return denied;
  };
}

/** The preview and its policy evaluator belong to this authenticated request only. */
export async function prepareAutoRoutingPreview(request: Request) {
  if (!extractBearerToken(request.headers.get('authorization'))) {
    return { kind: 'error', response: previewError(401, 'unauthorized') } as const;
  }
  try {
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
    const { profile, prompt } = parsed;
    const { user, organizationId } = caller;
    const organizationBot = isOrganizationBot(caller.botId);
    const principalKiloUserId =
      organizationBot && organizationId ? organizationBotUsageUserId(organizationId) : user.id;
    const limited = await takePreviewQuota(principalKiloUserId);
    if (limited) return { kind: 'error', response: limited } as const;
    const account = await getBalanceAndOrgSettings(
      organizationId,
      user,
      readDb,
      undefined,
      organizationBot
    );
    let gatewaySettings;
    try {
      gatewaySettings = await resolveOrganizationGatewaySettings({
        organizationId,
        plan: account.plan,
        settings: account.settings,
      });
    } catch (error) {
      if (error instanceof OrganizationFeaturesUnavailableError) {
        const response = temporarilyUnavailableResponse();
        response.headers.set('cache-control', 'no-store');
        return { kind: 'error', response } as const;
      }
      throw error;
    }
    // The classifier itself uses Kilo's OpenRouter credential, regardless of the candidate.
    const classifierRefusal = gatewaySettingsRejection(gatewaySettings, {
      provider: { type: 'openrouter', apiUrl: OPENROUTER_SYSTEM_ONE_URL },
      userByok: null,
    });
    if (classifierRefusal) {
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
    const deniedModels = previewPolicy(principalKiloUserId, organizationId, organizationBot);
    const table = organizationId ? await getCachedRoutingTable(profile) : null;
    if (organizationId && !table) {
      return { kind: 'error', response: previewError(503, 'preview_unavailable') } as const;
    }
    const [tableDenied, configuredUnavailable] = await Promise.all([
      deniedModels(candidateModelIdsFromTable(table)),
      getConfiguredUnavailableModelIdSet(),
    ]);
    const deniedModelIds = new Set([...tableDenied, ...configuredUnavailable]);

    const body = { model: `kilo-auto/${profile}`, messages: [{ role: 'user', content: prompt }] };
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
    const verdict = await bouncer.decide({
      tier: bouncerDecideTier(organizationId, account.plan, account.balance),
      payer: account.payer,
    });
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
    const bouncerRefusal = bouncer.apply(verdict, usage);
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
    const dataCollection = account.settings?.data_collection;
    const result = await fetchAutoRoutingPreview({
      input,
      router: profile,
      userId: principalKiloUserId,
      organizationId: organizationId ?? null,
      ...(dataCollection && { classifierProvider: { data_collection: dataCollection } }),
      ...(bouncerSpendWatch && { bouncerSpendWatch }),
      ...(deniedModelIds.size && { routingPolicy: { deniedModelIds: [...deniedModelIds] } }),
      ...(promptTokensEstimate > 0 && { constraints: { promptTokensEstimate } }),
    });
    if (!result)
      return { kind: 'error', response: previewError(503, 'preview_unavailable') } as const;

    const {
      model,
      predictedVariant,
      taskType,
      subtaskType,
      classifierAttributes,
      comparisonContext,
    } = result;
    const allowedModel = model && !(await deniedModels([model])).has(model) ? model : null;
    const comparison = comparisonContext
      ? await deniedModels(
          comparisonContext.eligibleCandidates
            .filter(pair => pair.model !== model)
            .map(pair => pair.model)
        ).then(
          denied => ({
            tableVersion: comparisonContext.tableVersion,
            eligibleCandidates: comparisonContext.eligibleCandidates.filter(pair =>
              pair.model === model ? allowedModel !== null : !denied.has(pair.model)
            ),
          }),
          error => {
            console.warn('Auto routing preview comparison candidates unavailable', {
              reason:
                error instanceof Error && error.name === 'TimeoutError'
                  ? 'timeout'
                  : 'policy_failed',
            });
            return undefined;
          }
        )
      : undefined;
    return {
      kind: 'ok',
      profile,
      preview: { model: allowedModel, taskType, subtaskType, classifierAttributes },
      predictedModel: allowedModel ? { model: allowedModel, variant: predictedVariant } : null,
      comparisonContext: comparison,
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
  return NextResponse.json(result.preview, { headers: { 'cache-control': 'no-store' } });
}
