import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { applyThinkingToggleAndReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import {
  apiKeyUpstream,
  type DirectByokModel,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import {
  effortOptions,
  REASONING_TOGGLE,
} from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-options';
import { formatModelId } from './model-id';

export const BYTEPLUS_CODING_PROVIDER_ID = 'byteplus-coding';

export const BYTEPLUS_CODING_MODELS = [
  {
    id: 'dola-seed-2.0-pro',
    name: 'Dola-Seed-2.0-Pro',
    description:
      'Focused on long-chain reasoning and stability in complex task execution, designed for complex real-world business scenarios.',
    flags: ['vision', 'reasoning'],
    context_length: 262144,
    max_completion_tokens: 131072,
    reasoning_options: effortOptions('minimal', 'low', 'medium', 'high'),
  },
  {
    id: 'dola-seed-2.0-lite',
    name: 'Dola-Seed-2.0-Lite',
    description:
      'Balances generation quality and response speed, making it a strong general-purpose production model.',
    flags: ['vision', 'reasoning'],
    context_length: 262144,
    max_completion_tokens: 131072,
    reasoning_options: effortOptions('minimal', 'low', 'medium', 'high'),
  },
  {
    id: 'dola-seed-2.0-code',
    name: 'Dola-Seed-2.0-Code',
    description: 'An enhanced coding version of Seed 2.0, better suited for agentic coding.',
    flags: ['vision', 'reasoning'],
    context_length: 262144,
    max_completion_tokens: 131072,
    reasoning_options: effortOptions('minimal', 'low', 'medium', 'high'),
  },
  {
    id: 'glm-5.2',
    name: 'GLM-5.2',
    description: 'Z.AI’s flagship model for long-horizon agentic work.',
    flags: ['reasoning'],
    context_length: 1024000,
    max_completion_tokens: 131072,
    reasoning_options: REASONING_TOGGLE,
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    description:
      'Z.AI’s first native multimodal model, with a cost-efficient architecture that delivers stronger intelligence than GLM-5.2.',
    flags: ['vision', 'reasoning'],
    context_length: 1024000,
    max_completion_tokens: 131072,
    reasoning_options: effortOptions('low', 'high', 'max'),
  },
  {
    id: 'deepseek-v4-flash',
    name: 'DeepSeek-V4-Flash',
    description: 'DeepSeek V4 optimized for fast coding and agentic tasks.',
    flags: ['reasoning'],
    context_length: 1024000,
    max_completion_tokens: 393216,
    reasoning_options: REASONING_TOGGLE,
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    description: 'DeepSeek V4 for complex coding and agentic tasks.',
    flags: ['reasoning'],
    context_length: 1024000,
    max_completion_tokens: 393216,
    reasoning_options: REASONING_TOGGLE,
  },
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    description:
      'A lightweight flagship model in DeepSeek’s new architecture series, with native multimodal visual understanding.',
    flags: ['vision', 'reasoning'],
    context_length: 1024000,
    max_completion_tokens: 393216,
    reasoning_options: REASONING_TOGGLE,
  },
] as const satisfies ReadonlyArray<DirectByokModel>;

export const BYTEPLUS_CODING_MODEL_IDS = BYTEPLUS_CODING_MODELS.map(model =>
  formatModelId(BYTEPLUS_CODING_PROVIDER_ID, model.id)
);

export default {
  id: BYTEPLUS_CODING_PROVIDER_ID,
  openrouter_inference_provider_id: 'seed',
  ...apiKeyUpstream({
    apiUrl: 'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
    supportedChatApis: ['chat_completions'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  transformRequest(context) {
    applyThinkingToggleAndReasoningEffort(context.request);
  },
  models: () => Promise.resolve(BYTEPLUS_CODING_MODELS),
} satisfies DirectByokProvider;
