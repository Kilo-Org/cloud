import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  providerListing,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';

const id = 'synthetic';

export default {
  id,
  models_dev_id: 'synthetic',
  ...apiKeyUpstream({
    apiUrl: 'https://api.synthetic.new/v1',
    supportedChatApis: ['chat_completions'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  models: cachedDirectByokModelList(id),
  provider_listing: providerListing({
    siteUrl: 'https://synthetic.new/',
    headquarters: 'US',
    // Checked 2026-12-23: section 6 of https://synthetic.new/policies/privacy rules out training and, for
    // API use, storing prompts or completions, and says the same of its inference partners.
    training: false,
    retainsPrompts: false,
    termsOfServiceURL: 'https://synthetic.new/policies/terms-of-service',
    privacyPolicyURL: 'https://synthetic.new/policies/privacy',
  }),
} satisfies DirectByokProvider;
