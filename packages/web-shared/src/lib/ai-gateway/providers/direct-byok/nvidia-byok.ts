import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  removeUnsupportedFields,
  replaceReasoningObjectWithReasoningEffort,
} from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';

const id = 'nvidia-byok';

export default {
  id,
  openrouter_inference_provider_id: 'nvidia',
  models_dev_id: 'nvidia',
  ...apiKeyUpstream({
    apiUrl: 'https://integrate.api.nvidia.com/v1',
    supportedChatApis: ['chat_completions'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  transformRequest(context) {
    const { request } = context;
    if (request.kind !== 'chat_completions') {
      return;
    }

    replaceReasoningObjectWithReasoningEffort(request, { disableWithNoneEffort: true });
    removeUnsupportedFields(
      request.body,
      ['transforms', 'safety_identifier', 'prompt_cache_key'],
      'nvidia-byok'
    );
  },
  models: cachedDirectByokModelList(id),
} satisfies DirectByokProvider;
