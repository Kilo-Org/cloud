import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { replaceReasoningObjectWithReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';

const id = 'nvidia-byok';
const NVIDIA_REMOVED_FIELDS = ['transforms', 'safety_identifier', 'prompt_cache_key'] as const;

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
    const removed = NVIDIA_REMOVED_FIELDS.filter(field => request.body[field] !== undefined);
    for (const field of NVIDIA_REMOVED_FIELDS) delete request.body[field];
    if (removed.length > 0) {
      reportCompatHack('nvidia-byok-unsupported-fields-removed', {
        model: request.body.model,
        removed,
      });
    }
  },
  models: cachedDirectByokModelList(id),
} satisfies DirectByokProvider;
