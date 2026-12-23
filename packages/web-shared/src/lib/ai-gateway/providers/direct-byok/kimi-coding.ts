import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  apiKeyUpstream,
  COMPATIBLE_USER_AGENT,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import {
  applyThinkingToggleAndReasoningEffort,
  removeUnsupportedFields,
} from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { effortOptions } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';

export default {
  id: 'kimi-coding',
  openrouter_inference_provider_id: 'moonshotai',
  ...apiKeyUpstream({
    apiUrl: 'https://api.kimi.com/coding/v1',
    supportedChatApis: ['chat_completions'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  transformRequest(context) {
    applyThinkingToggleAndReasoningEffort(context.request);
    if (
      context.request.kind === 'chat_completions' &&
      context.request.body.reasoning_effort === 'none'
    ) {
      removeUnsupportedFields(context.request.body, ['reasoning_effort'], 'kimi-coding');
    }
    context.extraHeaders['user-agent'] = COMPATIBLE_USER_AGENT;
  },
  models: () =>
    Promise.resolve([
      {
        id: 'kimi-for-coding',
        name: 'Kimi for Coding',
        flags: ['vision', 'reasoning'],
        context_length: 1048576,
        max_completion_tokens: 32768,
        reasoning_options: effortOptions('none', 'low', 'high', 'max'),
        description:
          'The Kimi Code subscription’s everyday coding model, currently Kimi K2.8 Preview.',
      },
    ]),
} satisfies DirectByokProvider;
