import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import type { BYOKApiKeyResponse } from './types';

type ModelCatalogKey = Pick<BYOKApiKeyResponse, 'provider_id' | 'serve_catalog_models'>;

export type RequiredByokModelCatalogs = {
  /** Provider-mode model details (`catalogMode: false`). */
  providerMode: boolean;
  /** Catalog-mode model details (`catalogMode: true`). */
  catalogMode: boolean;
};

/**
 * Which model detail catalogs the listed keys actually need. The ChatGPT OAuth
 * connection has its own catalog, and private providers store their models
 * inline, so neither consults `byok.listModelDetails`.
 */
export function getRequiredByokModelCatalogs(
  keys: readonly ModelCatalogKey[] | null | undefined
): RequiredByokModelCatalogs {
  const required: RequiredByokModelCatalogs = { providerMode: false, catalogMode: false };
  for (const key of keys ?? []) {
    if (key.provider_id === OPENAI_CHATGPT_PROVIDER_ID) continue;
    if (isByokPrivateProviderId(key.provider_id)) continue;
    if (key.serve_catalog_models) {
      required.catalogMode = true;
    } else {
      required.providerMode = true;
    }
    if (required.providerMode && required.catalogMode) break;
  }
  return required;
}
