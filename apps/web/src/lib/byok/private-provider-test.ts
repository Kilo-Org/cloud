import { InvalidByokPrivateProviderCredentialsError } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/direct-provider';
import {
  createDirectByokGatewayProvider,
  formatDirectByokModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { ReasoningEffort } from '@kilocode/db/schema-types';
import type {
  DirectByokModel,
  DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  getChatApiBody,
  getChatApiPath,
} from '@kilocode/web-shared/lib/ai-gateway/providers/chat-api-paths';
import { toGeminiThinkingLevel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { applyProviderSpecificLogic } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import { EmptyFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import {
  ByokPrivateProviderRequestError,
  describeByokPrivateProviderError,
  fetchByokPrivateProvider,
} from '@/lib/byok/private-provider-upstream';

const TEST_PROMPT = 'Say hi';
const TEST_MAX_TOKENS = 256;
/** Stands in for the task id clients send, so the request carries what a client's request would. */
const TEST_TASK_ID = 'byok-private-provider-test';
/** Bounds the preflight and request of a private provider key test. */
export const BYOK_PRIVATE_PROVIDER_TEST_TIMEOUT_MS = 30_000;

/** The first effort clients offer for the model, which they send as OpenRouter's `reasoning`. */
function testReasoningEffort(model: DirectByokModel): Exclude<ReasoningEffort, 'none'> | undefined {
  for (const option of model.reasoning_options ?? []) {
    if (option.type !== 'effort') continue;
    for (const value of option.values) {
      if (value !== null && value !== 'default' && value !== 'none') return value;
    }
  }
  return undefined;
}

function testRequest(
  apiKind: GatewayChatApiKind,
  model: string,
  effort: Exclude<ReasoningEffort, 'none'> | undefined
): GatewayRequest {
  const messages = [{ role: 'user' as const, content: TEST_PROMPT }];
  const reasoning = effort && { reasoning: { effort } };
  switch (apiKind) {
    case 'chat_completions':
      return {
        kind: apiKind,
        body: { model, messages, max_tokens: TEST_MAX_TOKENS, ...reasoning },
      };
    case 'messages':
      return { kind: apiKind, body: { model, messages, max_tokens: TEST_MAX_TOKENS } };
    case 'responses':
      return {
        kind: apiKind,
        body: { model, input: TEST_PROMPT, max_output_tokens: TEST_MAX_TOKENS, ...reasoning },
      };
    case 'generate_content':
      return {
        kind: apiKind,
        body: {
          model,
          contents: [{ role: 'user', parts: [{ text: TEST_PROMPT }] }],
          generationConfig: {
            maxOutputTokens: TEST_MAX_TOKENS,
            ...(effort && { thinkingConfig: { thinkingLevel: toGeminiThinkingLevel(effort) } }),
          },
        },
      };
  }
}

export type ByokPrivateProviderTestResult =
  | { outcome: 'ok'; provider: string; model: string }
  | { outcome: 'failed'; detail: string };

/**
 * Sends a tiny prompt to one model of the private provider over the API clients use for it, with a
 * reasoning effort for reasoning models, through the gateway's request transforms
 * (`applyProviderSpecificLogic`), so the test sends what real requests send. Any 2xx answer counts
 * as success: a reasoning model may spend the small token budget before replying.
 */
export async function testByokPrivateProvider({
  provider,
  credential,
  modelId,
  userId,
  organizationId,
  signal,
  timeoutMs = BYOK_PRIVATE_PROVIDER_TEST_TIMEOUT_MS,
}: {
  /** The private provider, as `directByokProviderForKey` builds it. */
  provider: DirectByokProvider;
  /** The stored credentials JSON `provider` resolves its upstream from. */
  credential: string;
  modelId?: string;
  userId: string;
  organizationId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ByokPrivateProviderTestResult> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  try {
    const models = await untilAborted(provider.models(), requestSignal);
    const model = modelId ? models.find(candidate => candidate.id === modelId) : models[0];
    const name = provider.private_provider?.name ?? provider.id;
    if (!model)
      return { outcome: 'failed', detail: `Private provider ${name} has no model ${modelId}.` };

    // Test the first API in the model's effective list, the one advertised to clients.
    const apiKind = provider.getModelChatApi?.(model) ?? 'chat_completions';
    let upstream: Awaited<ReturnType<DirectByokProvider['resolveUpstream']>>;
    try {
      upstream = await untilAborted(
        provider.resolveUpstream({ credential, model, stream: false }),
        requestSignal
      );
    } catch (error) {
      if (error instanceof InvalidByokPrivateProviderCredentialsError) {
        return {
          outcome: 'failed',
          detail: 'the stored private provider configuration is invalid.',
        };
      }
      throw error;
    }
    const gatewayProvider = createDirectByokGatewayProvider(provider, model, upstream);
    const requestedModel = formatDirectByokModelId(provider, model);
    const request = testRequest(apiKind, requestedModel, testReasoningEffort(model));
    const extraHeaders: Record<string, string> = {};
    await untilAborted(
      applyProviderSpecificLogic({
        provider: gatewayProvider,
        requestedModel,
        requestToMutate: request,
        extraHeaders,
        userByok: [{ decryptedAPIKey: credential, providerId: provider.id }],
        originalHeaders: EmptyFraudDetectionHeaders,
        userId,
        organizationId,
        sessionId: null,
        taskId: TEST_TASK_ID,
        // Both only shape routes Kilo pays for.
        isNonTrialEnterprise: false,
        dataRegion: null,
      }),
      requestSignal
    );
    // After the request transforms: `generateContent` names the upstream model in the path.
    const apiUrl = upstream.apiUrlOverrides[apiKind] ?? upstream.apiUrl;
    const url = upstream.disableUrlSuffix ? apiUrl : apiUrl + getChatApiPath(request);

    try {
      const response = await fetchByokPrivateProvider({
        url,
        method: 'POST',
        body: JSON.stringify(getChatApiBody(request)),
        auth: upstream,
        headers: extraHeaders,
        signal: requestSignal,
      });
      if (!response.ok) {
        return { outcome: 'failed', detail: describeByokPrivateProviderError(response) };
      }
      return { outcome: 'ok', provider: name, model: model.id };
    } catch (error) {
      if (error instanceof ByokPrivateProviderRequestError) {
        return { outcome: 'failed', detail: error.message };
      }
      throw error;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeoutSignal.aborted) {
      return {
        outcome: 'failed',
        detail: `The private provider did not respond within ${Math.ceil(timeoutMs / 1000)} seconds.`,
      };
    }
    throw error;
  }
}
