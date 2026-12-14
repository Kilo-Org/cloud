import { NextResponse } from 'next/server';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { findVercelOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

// These are Kilo catalog IDs, not upstream wire IDs. Never rewrite the request:
// the caller must select the model that determines their billing route.
const replacements = new Map([
  ['claude-sonnet-5', 'anthropic/claude-sonnet-5'],
  ['deepseek-v4-pro', 'deepseek/deepseek-v4-pro'],
  ['gpt-4o-mini', 'openai/gpt-4o-mini'],
  ['gpt-5.6-luna', 'openai/gpt-5.6-luna'],
  ['gpt-5.6-sol', 'openai/gpt-5.6-sol'],
  ['gpt-5.6-terra', 'openai/gpt-5.6-terra'],
  ['minimax-m3', 'minimax/minimax-m3'],
  ['nvidia/nemotron-3.5-lightning-free', 'nvidia/nemotron-3.5-lightning:free'],
]);

// Only exact matches need a catalog check. A stale override can still route a
// retired ID, so check actual listings rather than whether the gateway serves it.
export async function legacyModelResponse(modelId: string) {
  const replacement = replacements.get(modelId);
  if (!replacement) return null;

  const [openRouter, custom] = await Promise.all([
    getOpenRouterModelsMetadataFromDatabase(),
    isCustomLlm(modelId),
  ]);
  if (custom || Object.hasOwn(openRouter, modelId)) return null;
  // Without the OpenRouter snapshot every stale mapping would look Vercel-only.
  const openRouterModelIds = Object.keys(openRouter);
  if (openRouterModelIds.length > 0) {
    const [vercelMetadata, overrides] = await Promise.all([
      getVercelModelsMetadataFromDatabase(),
      getVercelModelIdOverrides(),
    ]);
    const vercelOnly = findVercelOnlyModels({
      openRouterModelIds,
      openRouterModels: Object.values(openRouter),
      vercelMetadata,
      overrides,
    });
    if (vercelOnly.some(model => model.id === modelId)) return null;
  }

  const error = `Model ID '${modelId}' is no longer supported. Use '${replacement}' instead.`;
  return NextResponse.json(
    { error, error_type: ProxyErrorType.model_not_found, message: error },
    { status: 404 }
  );
}
