import { NextResponse, type NextResponse as NextResponseType } from 'next/server';
import { type NextRequest } from 'next/server';
import { getEmbeddingProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { debugSaveProxyRequest } from '@kilocode/web-shared/lib/debugUtils';
import {
  invalidRequestResponse,
  malformedJsonResponse,
  providerOptionsNotSupportedResponse,
  requestTooLargeResponse,
} from '@kilocode/web-shared/lib/ai-gateway/proxy-error-responses';
import {
  INFERENCE_BODY_LIMIT,
  readRequestText,
} from '@kilocode/web-shared/lib/ai-gateway/bounded-request-body';
import {
  inferenceProvidersNotAllowedResponse,
  inferenceRegionRefusedResponse,
  modelDoesNotExistResponse,
} from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { countAndStoreEmbeddingUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-accounting';
import {
  getEffectiveProviderPrivacy,
  providerPreferencesSchema,
} from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import {
  buildUpstreamBody,
  type EmbeddingProxyRequest,
  validateEmbeddingDimensions,
  validateEmbeddingInput,
} from '@kilocode/web-shared/lib/ai-gateway/embeddings/embedding-request';
import { isWellFormedModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getNonChatGatewayOptions } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { UPSTREAM_DURATION_BUDGET_MS } from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';
import {
  accountAndRewriteUsageResponse,
  handleUsageEndpointRequest,
  type UsageEndpoint,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/usage-endpoint-pipeline';

function invalidParameterResponse(param: string, message: string): NextResponseType {
  return NextResponse.json(
    { error: { message, type: 'invalid_request_error', param, code: null } },
    { status: 400 }
  );
}

const embeddingsEndpoint: UsageEndpoint<EmbeddingProxyRequest> = {
  apiKind: 'embeddings',
  spanPrefix: 'embedding',
  path: '/embeddings',
  durationBudgetMs: UPSTREAM_DURATION_BUDGET_MS,
  defaultFeature: 'embeddings',
  allowAnonymousFreeModels: true,

  // The body is parsed before auth: whether the model is free decides anonymous access.
  async parse(request) {
    const read = await readRequestText(request, INFERENCE_BODY_LIMIT);
    if (!read.ok) {
      return {
        kind: 'rejected',
        response:
          read.reason === 'too_large' ? requestTooLargeResponse() : invalidRequestResponse(),
      };
    }
    const requestBodyText = read.value;
    debugSaveProxyRequest(requestBodyText);
    let body: EmbeddingProxyRequest | null;
    try {
      body = JSON.parse(requestBodyText) as EmbeddingProxyRequest | null;
    } catch (e) {
      return { kind: 'rejected', response: malformedJsonResponse(e) };
    }
    if (body === null || typeof body !== 'object') {
      return { kind: 'rejected', response: invalidRequestResponse() };
    }

    if (typeof body.model !== 'string' || !isWellFormedModelId(body.model.trim())) {
      return { kind: 'rejected', response: modelDoesNotExistResponse() };
    }

    if (body.input == null) {
      return { kind: 'rejected', response: invalidRequestResponse() };
    }
    const inputError = validateEmbeddingInput(body.input);
    if (inputError) {
      return { kind: 'rejected', response: invalidParameterResponse('input', inputError) };
    }

    if (body.providerOptions !== undefined) {
      return { kind: 'rejected', response: providerOptionsNotSupportedResponse() };
    }

    const requestPrivacy = providerPreferencesSchema.optional().safeParse(body.provider);
    if (!requestPrivacy.success) return { kind: 'rejected', response: invalidRequestResponse() };

    return {
      kind: 'parsed',
      body,
      model: body.model.trim(),
      requestProvider: requestPrivacy.data,
    };
  },

  // The provider depends on the routes the organization member may use, so the decision is
  // resolved first.
  async resolveProvider({
    requestedModelLowerCased,
    user,
    organizationId,
    organizationDecision,
    gatewaySettings,
    kiloCreditsFallback,
  }) {
    const decision = await organizationDecision();
    return await getEmbeddingProvider(requestedModelLowerCased, user, organizationId, {
      // A denied model leaves no provider allowed, as on chat; the pipeline then rejects it.
      allowedProviders:
        decision && !decision.allowed ? new Set() : decision?.eligibleProviderRoutes,
      openRouterDisabled: gatewaySettings.openRouterDisabled,
      kiloCreditsFallback,
    });
  },

  validate(body, requestedModelLowerCased) {
    const dimensionError = validateEmbeddingDimensions(body, requestedModelLowerCased);
    return dimensionError ? invalidParameterResponse('dimensions', dimensionError) : null;
  },

  async buildUpstreamBody(input) {
    const { body, provider, userByok, dataRegion, providerOverrides } = input;
    body.safety_identifier = input.safetyIdentifier;
    if (provider.type !== 'vercel') {
      if (providerOverrides) body.provider = { ...body.provider, ...providerOverrides };
      return {
        body: buildUpstreamBody(body, input.requestedModelLowerCased),
      };
    }

    // Vercel names models by its own ids and takes routing options under `providerOptions`.
    const routingPreferences =
      providerOverrides ?? providerPreferencesSchema.optional().parse(body.provider);
    const effectivePrivacy = getEffectiveProviderPrivacy(
      input.requestProvider,
      input.organizationSettings?.data_collection
    );
    body.model = await mapModelIdToVercel(input.requestedModelLowerCased);
    const upstreamBody = buildUpstreamBody(
      { ...body, provider: undefined },
      input.requestedModelLowerCased
    );
    const gatewayOptions = await getNonChatGatewayOptions({
      vercelModelId: body.model,
      userByok,
      provider: {
        only: routingPreferences?.only ?? undefined,
        ignore: routingPreferences?.ignore ?? undefined,
        order: routingPreferences?.order ?? undefined,
        ...effectivePrivacy,
      },
      dataRegion,
      modelType: 'embedding',
    });
    if (gatewayOptions.kind === 'inference-region-refused') {
      return { rejection: inferenceRegionRefusedResponse(gatewayOptions.region) };
    }
    if (gatewayOptions.kind === 'no-eligible-provider') {
      return { rejection: inferenceProvidersNotAllowedResponse(gatewayOptions.providers) };
    }
    // Vercel ignores `dimensions` for Voyage models and returns their default size.
    const voyageDimensions = body.model.startsWith('voyage/') ? upstreamBody.dimensions : undefined;
    if (voyageDimensions !== undefined) delete upstreamBody.dimensions;
    upstreamBody.providerOptions = {
      gateway: gatewayOptions.gateway,
      ...(voyageDimensions !== undefined && { voyage: { outputDimension: voyageDimensions } }),
    };
    return { body: upstreamBody, inferenceRegion: dataRegion };
  },

  accountAndRespond: upstream =>
    accountAndRewriteUsageResponse(upstream, {
      mode: 'single-read',
      countAndStoreUsage: countAndStoreEmbeddingUsage,
    }),
};

export async function handleEmbeddingsRequest(
  request: NextRequest
): Promise<NextResponseType<unknown>> {
  return await handleUsageEndpointRequest(request, embeddingsEndpoint);
}
