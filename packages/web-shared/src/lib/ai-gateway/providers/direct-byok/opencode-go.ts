import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { randomUUID } from 'node:crypto';
import { generateProviderSpecificSessionHash } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  credentialHeaders,
  providerListing,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import {
  removeChatCompletionsMessageNames,
  removeUnsupportedFields,
} from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { isMinimaxModel } from '@kilocode/web-shared/lib/ai-gateway/providers/minimax';
import { isQwenModel } from '@kilocode/web-shared/lib/ai-gateway/providers/qwen';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';

const SESSION_HEADER = 'x-opencode-session';

function sessionHeaders(session: string): Record<string, string> {
  return { [SESSION_HEADER]: session };
}

const id = 'opencode-go';

export default {
  id,
  models_dev_id: 'opencode-go',
  ...apiKeyUpstream({
    apiUrl: 'https://opencode.ai/zen/go/v1',
    // Go serves every text model over every API, translating where the model speaks another one.
    apiUrlOverrides: { generate_content: 'https://opencode.ai/inference/go/google/v1beta' },
    supportedChatApis: ['chat_completions', 'messages', 'responses', 'generate_content'],
    // Go translates native Gemini reasoning to reasoning_content on Chat Completions too.
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  transformRequest(context) {
    Object.assign(
      context.extraHeaders,
      sessionHeaders(
        generateProviderSpecificSessionHash(
          context.kilo_user_id,
          context.session_id ?? randomUUID(),
          context.provider
        )
      )
    );
    if (context.request.kind === 'messages') {
      context.extraHeaders['x-api-key'] = context.provider.apiKey;
    }
    if (context.request.kind === 'chat_completions') {
      removeUnsupportedFields(
        context.request.body,
        ['prompt_cache_key', 'safety_identifier', 'user'],
        'opencode-go'
      );
      removeChatCompletionsMessageNames(context.request.body);
    }
  },
  chatCompletionsHeaders(upstream) {
    return { ...credentialHeaders(upstream), ...sessionHeaders(randomUUID()) };
  },
  getAiSdkProvider(model) {
    if (isMinimaxModel(model) || isQwenModel(model)) return { aiSdkProvider: 'anthropic' };
    return isGeminiModel(model) ? { aiSdkProvider: 'google' } : null;
  },
  models: cachedDirectByokModelList(id),
  provider_listing: providerListing({
    siteUrl: 'https://opencode.ai/',
    headquarters: 'US',
    // Checked 2026-12-23: https://opencode.ai/docs/go/ lists models that train (opt-in) and models whose
    // upstream retains data for 30 days or more.
    training: true,
    retainsPrompts: true,
    termsOfServiceURL: 'https://opencode.ai/legal/terms-of-service',
    privacyPolicyURL: 'https://opencode.ai/legal/privacy-policy',
  }),
} satisfies DirectByokProvider;
