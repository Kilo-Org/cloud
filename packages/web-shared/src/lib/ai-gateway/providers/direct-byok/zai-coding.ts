import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { applyThinkingToggleAndReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import {
  apiKeyUpstream,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';

const id = 'zai-coding';

const DEFAULT_API_URL = 'https://api.z.ai/api/coding/paas/v4';

const upstream = apiKeyUpstream({
  apiUrl: DEFAULT_API_URL,
  supportedChatApis: ['chat_completions'],
  responseTransforms: ReasoningDetailsTransform.ReasoningContent,
});

/**
 * A local stack can point this provider at a mock upstream that refuses requests
 * the way Z.ai does, like `FAKE_LLM_URL` stands in for the paid route. The
 * override applies only in local development and never on Vercel.
 */
function localApiUrl(): string | null {
  if (process.env.NODE_ENV !== 'development' || process.env.VERCEL) return null;
  const value = process.env.ZAI_CODING_API_URL;
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}

export default {
  id,
  openrouter_inference_provider_id: 'z-ai',
  models_dev_id: 'zai-coding-plan',
  ...upstream,
  async resolveUpstream(input) {
    const resolved = await upstream.resolveUpstream(input);
    const apiUrl = localApiUrl();
    return apiUrl === null ? resolved : { ...resolved, apiUrl };
  },
  transformRequest(context) {
    applyThinkingToggleAndReasoningEffort(context.request);
  },
  models: cachedDirectByokModelList(id),
} satisfies DirectByokProvider;
