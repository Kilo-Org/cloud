import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import { applyPricingTiers } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import {
  customLlmMayTrainOnPrompts,
  isFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { withLegacyVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';
import { orderOpenCodeSettings } from './order-opencode-variants';
import { hasCustomLlmAccess } from './access';
import { findCustomLlm, getCustomLlmsById, isPublicCustomLlm } from './custom-llm-catalog';
import { isCustomLlmDeniedInCountry } from './country-deny-list';

const PRIVATE_CUSTOM_LLM_DESCRIPTION =
  'Access to this model was granted by a Kilo admin. This model has no availability or data retention guarantees. Do not use for mission critical workloads. Existence of the model may be confidential.';

const FREE_PRICING = {
  prompt: '0',
  completion: '0',
  request: '0',
  image: '0',
  web_search: '0',
  internal_reasoning: '0',
  input_cache_read: '0',
  input_cache_write: '0',
};

export async function convertCustomLlmToCatalogModel(publicId: string, model: CustomLlmDefinition) {
  const opencode = orderOpenCodeSettings(model.opencode_settings);
  const isFree = await isFreeModel(publicId);
  return {
    id: publicId,
    canonical_slug: publicId,
    hugging_face_id: '',
    name: model.display_name,
    isCustomLlm: true,
    created: 1756238927,
    description: model.public?.description ?? PRIVATE_CUSTOM_LLM_DESCRIPTION,
    context_length: model.context_length,
    architecture: {
      modality: model.supports_image_input ? 'text+image-\u003Etext' : 'text-\u003Etext',
      input_modalities: model.supports_image_input ? ['text', 'image'] : ['text'],
      output_modalities: ['text'],
      tokenizer: 'Other',
      instruct_type: null,
    },
    pricing: model.pricing ? applyPricingTiers(FREE_PRICING, model.pricing) : FREE_PRICING,
    top_provider: {
      context_length: model.context_length,
      max_completion_tokens: model.max_completion_tokens,
      is_moderated: false,
    },
    per_request_limits: null,
    supported_parameters: ['max_tokens', 'temperature', 'tools', 'reasoning', 'include_reasoning'],
    default_parameters: {},
    isFree,
    mayTrainOnYourPrompts: customLlmMayTrainOnPrompts(model, isFree),
    opencode: opencode && withLegacyVariants(opencode),
  };
}

/** Non-public custom LLMs granted to the organization or one of the groups.
 * Public custom LLMs are part of the regular gateway catalog.
 * Reads the shared catalog cache, so a model list request costs no database
 * round trip while the cache is fresh, and an unreadable catalog omits custom
 * LLMs instead of failing the list, as it already does for public ones. */
export async function listAvailableCustomLlms(
  organizationId: string,
  groupIds: readonly string[],
  countryCode: string | null
) {
  const rows = [...(await getCustomLlmsById()).values()].filter(
    row =>
      !isPublicCustomLlm(row.definition) &&
      hasCustomLlmAccess(row.definition, organizationId, groupIds) &&
      !isCustomLlmDeniedInCountry(row.definition, countryCode)
  );
  return await Promise.all(
    rows.map(row => convertCustomLlmToCatalogModel(row.public_id, row.definition))
  );
}

/** The private custom LLM `publicId` names, if it is listed for the organization. */
export async function findAvailableCustomLlm(
  organizationId: string,
  groupIds: readonly string[],
  countryCode: string | null,
  publicId: string
) {
  const row = await findCustomLlm(publicId);
  if (
    !row ||
    isPublicCustomLlm(row.definition) ||
    !hasCustomLlmAccess(row.definition, organizationId, groupIds) ||
    isCustomLlmDeniedInCountry(row.definition, countryCode)
  ) {
    return null;
  }
  return await convertCustomLlmToCatalogModel(row.public_id, row.definition);
}
