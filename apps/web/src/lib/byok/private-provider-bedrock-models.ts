import type { ByokPrivateBedrockEndpoint } from '@kilocode/db/schema-types';
import {
  isUsableModelsDevModel,
  type ModelsDevModel,
  type ModelsDevProvider,
} from '@/lib/providers/direct-byok/models-dev';
import { selectBedrockEndpoint } from './private-provider-endpoint';

const BEDROCK_INFERENCE_PROFILE_PREFIX = /^(global|us|us-gov|eu|apac|au|jp|in|ca)\./;
// Verified on 2026-10-26: Nova and Pixtral have no OpenAI-compatible or
// Anthropic endpoint (only Bedrock's native Converse API, which the gateway
// cannot proxy), and Qwen3 235B times out on mantle when given tools.
const BEDROCK_UNSUPPORTED_MODEL_PREFIXES = ['amazon.', 'mistral.pixtral-', 'qwen.qwen3-235b-'];

export type SelectedBedrockModel = {
  model: ModelsDevModel;
  id: string;
  endpoint: ByokPrivateBedrockEndpoint;
};

/** Mantle drops runtime's version suffix: `qwen.qwen3-32b-v1:0` is `qwen.qwen3-32b`. */
function toBedrockMantleModelId(id: string) {
  return id.replace(/-v\d+:\d+$/, '').replace(/-\d+:\d+$/, '');
}

function selectBedrockModel(
  baseId: string,
  model: ModelsDevModel,
  globalModel: ModelsDevModel | null
): { model: ModelsDevModel; id: string; endpoint: ByokPrivateBedrockEndpoint } {
  const endpoint = selectBedrockEndpoint({
    id: baseId,
    provider: model.provider,
    hasGlobalProfile: globalModel !== null,
  });
  const selected = endpoint.startsWith('runtime-') && globalModel ? globalModel : model;
  // Mantle drops the runtime version suffix from open-weight model ids.
  const id = endpoint === 'mantle-chat' ? toBedrockMantleModelId(selected.id) : selected.id;
  return { model: selected, id, endpoint };
}

/**
 * One entry per Bedrock model, on the endpoint that serves it best; see `selectBedrockModel`.
 * Models that models.dev lists only as `global.` inference profiles are included through that
 * profile.
 */
export function selectAwsBedrockModelsDevModels({
  models,
}: ModelsDevProvider): SelectedBedrockModel[] {
  const usable = Object.values(models).filter(isUsableModelsDevModel);
  const usableIds = new Set(usable.map(model => model.id));
  const baseIds = new Set(
    usable.map(model => model.id.replace(BEDROCK_INFERENCE_PROFILE_PREFIX, ''))
  );

  const selected = new Map<string, SelectedBedrockModel>();
  for (const baseId of baseIds) {
    if (BEDROCK_UNSUPPORTED_MODEL_PREFIXES.some(prefix => baseId.startsWith(prefix))) continue;
    const globalModel = usableIds.has(`global.${baseId}`) ? models[`global.${baseId}`] : null;
    const baseModel = usableIds.has(baseId) ? models[baseId] : globalModel;
    if (!baseModel) continue;
    const { model, id, endpoint } = selectBedrockModel(baseId, baseModel, globalModel);
    if (!selected.has(id)) {
      selected.set(id, { model, id, endpoint });
    }
  }
  return [...selected.values()];
}
