import { NextResponse } from 'next/server';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  findCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { findVercelOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import {
  getVercelModelIdOverrides,
  type VercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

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

// The two catalogs and the overrides refresh independently. Reuse the listing
// only while all three snapshots match, never caching by a caller-supplied ID.
const vercelOnlyBySnapshot = new WeakMap<
  GatewayModelMap,
  {
    vercelMetadata: GatewayModelMap;
    overrides: VercelModelIdOverrides;
    ids: ReadonlySet<string>;
  }
>();

async function vercelOnlyIds(openRouter: GatewayModelMap) {
  const [vercelMetadata, overrides] = await Promise.all([
    getVercelModelsMetadataFromDatabase(),
    getVercelModelIdOverrides(),
  ]);
  const cached = vercelOnlyBySnapshot.get(openRouter);
  if (cached && cached.vercelMetadata === vercelMetadata && cached.overrides === overrides)
    return cached.ids;

  // Without the OpenRouter snapshot every stale mapping would look Vercel-only.
  const openRouterModelIds = Object.keys(openRouter);
  const vercelOnly =
    openRouterModelIds.length === 0
      ? []
      : findVercelOnlyModels({
          openRouterModelIds,
          openRouterModels: Object.values(openRouter),
          vercelMetadata,
          overrides,
        });
  const ids = new Set(vercelOnly.map(model => model.id));
  vercelOnlyBySnapshot.set(openRouter, { vercelMetadata, overrides, ids });
  return ids;
}

// Only exact matches need a catalog check. A stale override can still route a
// retired ID, so check actual listings rather than whether the gateway serves it.
// A private custom LLM that owns the ID stays hidden from a caller without access to it.
export async function legacyModelResponse(
  modelId: string,
  source: 'direct' | 'routed',
  mayUseCustomLlm: (customLlm: CustomLlm) => Promise<boolean>
) {
  const replacement = replacements.get(modelId);
  if (!replacement) return null;

  const [openRouter, customLlm] = await Promise.all([
    getOpenRouterModelsMetadataFromDatabase(),
    findCustomLlm(modelId),
  ]);
  if (Object.hasOwn(openRouter, modelId)) return null;
  if (customLlm && (await mayUseCustomLlm(customLlm))) return null;
  if ((await vercelOnlyIds(openRouter)).has(modelId)) return null;

  const error = `Model ID '${modelId}' is no longer supported. Use '${replacement}' instead.`;
  warnExceptInTest('[legacyModelResponse] Rejected retired model ID', {
    modelId,
    replacement,
    source,
  });
  return NextResponse.json(
    { error, error_type: ProxyErrorType.model_not_found, message: error },
    { status: 404 }
  );
}
