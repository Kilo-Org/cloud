import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  providerListing,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';

const id = 'neuralwatt';

export default {
  id,
  models_dev_id: 'neuralwatt',
  ...apiKeyUpstream({
    apiUrl: 'https://api.neuralwatt.com/v1',
    supportedChatApis: ['chat_completions'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  models: cachedDirectByokModelList(id),
  provider_listing: providerListing({
    siteUrl: 'https://neuralwatt.com/',
    headquarters: 'US',
    iconTreatment: 'mono',
    // Checked 2026-12-23: https://neuralwatt.com/privacy says API content is never used for training, but
    // multi-turn sessions are cached for up to 24 hours, so this does not claim zero retention.
    training: false,
    retainsPrompts: true,
    termsOfServiceURL: 'https://neuralwatt.com/terms',
    privacyPolicyURL: 'https://neuralwatt.com/privacy',
  }),
} satisfies DirectByokProvider;
