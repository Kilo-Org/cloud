import { db } from '@kilocode/web-shared/lib/drizzle';
import { modelStats } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type { OpenRouterModel as OpenRouterApiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { deriveModelStatsIdentity } from '@kilocode/worker-utils/kilo-model-id';

/**
 * Convert per-token price to per-million-tokens price
 * OpenRouter provides prices like "0.00000039" (per token)
 * We store as "0.39" (per million tokens) for better precision in the database
 */
function toPricePerMillion(perTokenPrice: string | number | undefined): string | null {
  if (perTokenPrice === undefined || perTokenPrice === null) return null;
  const num = Number(perTokenPrice);
  if (isNaN(num)) return null;
  // Multiply by 1,000,000 to convert from per-token to per-million
  return String(num * 1_000_000);
}

export type SyncOpenRouterResult = {
  newModels: string[];
  updatedModels: string[];
  totalProcessed: number;
};

const MODEL_UPDATE_CHUNK_SIZE = 500;

type ModelStatsUpdateData = {
  isActive: boolean | null;
  isRecommended: boolean;
  slug: string;
  modelCreator: string;
  creatorSlug: string;
  name: string;
  description: string | null;
  priceInput: string | null;
  priceOutput: string | null;
  contextLength: number | null;
  maxOutputTokens: number | null;
  inputModalities: string[] | null;
  openrouterData: OpenRouterApiModel;
};

function buildModelStatsUpdateData(
  model: OpenRouterCatalogModel,
  isActive: boolean | null,
  isRecommended: boolean
): ModelStatsUpdateData {
  return {
    isActive,
    isRecommended,
    ...deriveModelStatsIdentity(model.id),
    name: modelNameWithRetirement(model),
    description: model.description,
    priceInput: toPricePerMillion(model.pricing?.prompt),
    priceOutput: toPricePerMillion(model.pricing?.completion),
    contextLength: model.context_length ?? null,
    maxOutputTokens: model.top_provider?.max_completion_tokens ?? null,
    inputModalities: model.architecture?.input_modalities ?? null,
    openrouterData: model as unknown as OpenRouterApiModel,
  };
}

function buildModelStatsUpdateStatement(
  updates: Array<{ id: string; data: ModelStatsUpdateData }>
) {
  const rows = updates.map(({ id, data }) => ({
    id,
    is_active: data.isActive,
    is_recommended: data.isRecommended,
    slug: data.slug,
    model_creator: data.modelCreator,
    creator_slug: data.creatorSlug,
    name: data.name,
    description: data.description,
    price_input: data.priceInput,
    price_output: data.priceOutput,
    context_length: data.contextLength,
    max_output_tokens: data.maxOutputTokens,
    input_modalities: data.inputModalities,
    openrouter_data: data.openrouterData,
  }));

  return sql`
    UPDATE ${modelStats}
    SET
      is_active = COALESCE(model_updates.is_active, ${modelStats.isActive}),
      is_recommended = model_updates.is_recommended,
      slug = model_updates.slug,
      model_creator = model_updates.model_creator,
      creator_slug = model_updates.creator_slug,
      name = model_updates.name,
      description = model_updates.description,
      price_input = model_updates.price_input,
      price_output = model_updates.price_output,
      context_length = model_updates.context_length,
      max_output_tokens = model_updates.max_output_tokens,
      input_modalities = CASE
        WHEN model_updates.input_modalities IS NULL
          OR jsonb_typeof(model_updates.input_modalities) <> 'array'
        THEN NULL
        ELSE ARRAY(SELECT jsonb_array_elements_text(model_updates.input_modalities))
      END,
      openrouter_data = model_updates.openrouter_data,
      updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS model_updates(
        id uuid,
        is_active boolean,
        is_recommended boolean,
        slug text,
        model_creator text,
        creator_slug text,
        name text,
        description text,
        price_input numeric,
        price_output numeric,
        context_length integer,
        max_output_tokens integer,
        input_modalities jsonb,
        openrouter_data jsonb
      )
    WHERE ${modelStats.id} = model_updates.id
  `;
}

/**
 * Sync OpenRouter model data to the model_stats table
 *
 * This function:
 * 1. Ensures all preferred models exist in the model_stats table (creating or updating them)
 * 2. Updates OpenRouter data for any other models already in the database
 * 3. Sets isActive=true for preferred models
 *
 * @param allModels - All models from OpenRouter API
 * @param preferredModelIds - List of preferred model IDs that should be active
 * @returns Summary of sync operation
 */
export async function syncOpenRouterModels(
  allModels: OpenRouterCatalogModel[],
  preferredModelIds: string[],
  additionalModelIds: string[] = []
): Promise<SyncOpenRouterResult> {
  // Create a map for quick lookup
  const allModelsMap = new Map(allModels.map(model => [model.id, model]));
  const additionalModelIdSet = new Set(additionalModelIds);
  const targetModelData = [...allModelsMap.values()].filter(
    model => preferredModelIds.includes(model.id) || additionalModelIdSet.has(model.id)
  );

  // Get ALL existing model stats from database (not just preferred ones).
  // Only the identifiers are needed; skip the large JSONB payload columns.
  const existingStats = await db
    .select({ id: modelStats.id, openrouterId: modelStats.openrouterId })
    .from(modelStats);
  const existingStatsMap = new Map(existingStats.map(stat => [stat.openrouterId, stat]));

  const newModels: string[] = [];
  const updatedModels: string[] = [];
  const modelsToInsert: Array<typeof modelStats.$inferInsert> = [];
  const modelsToUpdate: Array<{ id: string; data: ModelStatsUpdateData }> = [];

  for (const model of targetModelData) {
    const existing = existingStatsMap.get(model.id);
    const isRecommended = preferredModelIds.includes(model.id);
    if (existing && !isRecommended) continue;

    if (existing) {
      // Update existing preferred model - set isActive=true and update data
      modelsToUpdate.push({
        id: existing.id,
        data: buildModelStatsUpdateData(model, true, isRecommended),
      });
      updatedModels.push(model.id);
    } else {
      modelsToInsert.push({
        isActive: true,
        isRecommended,
        openrouterId: model.id,
        ...deriveModelStatsIdentity(model.id),
        name: modelNameWithRetirement(model),
        description: model.description,
        priceInput: toPricePerMillion(model.pricing?.prompt),
        priceOutput: toPricePerMillion(model.pricing?.completion),
        contextLength: model.context_length ?? null,
        maxOutputTokens: model.top_provider?.max_completion_tokens ?? null,
        inputModalities: model.architecture?.input_modalities ?? null,
        openrouterData: sql`${JSON.stringify(model)}::jsonb` as unknown as OpenRouterApiModel,
      });
      newModels.push(model.id);
    }
  }

  // Step 2: Update OpenRouter data for any other models already in the database
  for (const existingStat of existingStats) {
    // Skip if we already processed this as a preferred model
    if (preferredModelIds.includes(existingStat.openrouterId)) {
      continue;
    }

    const updatedModelData = allModelsMap.get(existingStat.openrouterId);
    if (updatedModelData) {
      const isRecommended = preferredModelIds.includes(updatedModelData.id);
      modelsToUpdate.push({
        id: existingStat.id,
        // Note: NOT updating isActive - preserve user's setting
        data: buildModelStatsUpdateData(updatedModelData, null, isRecommended),
      });
      updatedModels.push(updatedModelData.id);
    }
  }

  // Execute batch operations
  const operations: Array<Promise<unknown>> = [];

  // Batch insert new models
  if (modelsToInsert.length > 0) {
    operations.push(db.insert(modelStats).values(modelsToInsert));
  }

  // Batch update existing models
  for (let i = 0; i < modelsToUpdate.length; i += MODEL_UPDATE_CHUNK_SIZE) {
    const chunk = modelsToUpdate.slice(i, i + MODEL_UPDATE_CHUNK_SIZE);
    operations.push(db.execute(buildModelStatsUpdateStatement(chunk)));
  }

  const results = await Promise.allSettled(operations);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }

  return {
    newModels,
    updatedModels,
    totalProcessed: newModels.length + updatedModels.length,
  };
}
