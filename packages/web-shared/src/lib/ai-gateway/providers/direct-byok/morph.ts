import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';

const id = 'morph-byok';

export default {
  id,
  openrouter_inference_provider_id: 'morph',
  models_dev_id: 'morph',
  modelListUrl: 'https://www.morphllm.com/api/models/json',
  ...apiKeyUpstream({
    apiUrl: 'https://api.morphllm.com/v1',
    supportedChatApis: ['chat_completions'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  models: cachedDirectByokModelList(id),
  // Morph serves Chat Completions only; its model names otherwise classify as OpenAI.
  getAiSdkProvider: () => ({ aiSdkProvider: undefined }),
} satisfies DirectByokProvider;
