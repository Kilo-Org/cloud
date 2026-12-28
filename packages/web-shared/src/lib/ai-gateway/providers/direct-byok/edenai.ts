import { ReasoningDetailsTransform } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { replaceReasoningObjectWithReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { cachedDirectByokModelList } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list';
import {
  apiKeyUpstream,
  providerListing,
  type DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';

const id = 'edenai';

export default {
  id,
  models_dev_id: 'edenai',
  ...apiKeyUpstream({
    apiUrl: 'https://api.edenai.run/v3',
    apiUrlOverrides: { messages: 'https://api.edenai.run/v3/v1' },
    supportedChatApis: ['chat_completions', 'messages', 'responses'],
    responseTransforms: ReasoningDetailsTransform.ReasoningContent,
  }),
  transformRequest(context) {
    replaceReasoningObjectWithReasoningEffort(context.request, { disableWithNoneEffort: true });
  },
  models: cachedDirectByokModelList(id),
  provider_listing: providerListing({
    siteUrl: 'https://www.edenai.co/',
    headquarters: 'FR',
    iconTreatment: 'mono',
    // Checked 2026-12-23: Eden AI itself does not train or store by default, but some upstreams
    // may, so neither is guaranteed:
    // https://www.edenai.co/docs/v3/data-governance/provider-data-policies
    noTraining: false,
    zdr: false,
    termsOfServiceURL: 'https://www.edenai.co/terms',
    privacyPolicyURL: 'https://www.edenai.co/privacy',
  }),
} satisfies DirectByokProvider;
