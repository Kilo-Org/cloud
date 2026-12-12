import {
  ai_gateway_config,
  ai_gateway_metadata_cache,
  custom_llm2,
  modelStats,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  gatewayModelEndpointsUrl,
  openRouterGatewayModelsSource,
  vercelGatewayModelsSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

/**
 * The stored rows the paid eligibility read observes. A null config or model list, or a model
 * without an endpoints entry, is a row that is not stored. Endpoints hold the upstream body.
 */
export type CatalogFixture = {
  config: Record<string, unknown> | null;
  customModels: { public_id: string; definition: unknown }[];
  stats: { openrouterId: string; isStealth: boolean }[];
  models: { openrouter: unknown[] | null; vercel: unknown[] | null };
  endpoints: { openrouter: Map<string, unknown>; vercel: Map<string, unknown> };
};

export const PAID_ENDPOINTS = {
  data: { endpoints: [{ tag: 'openai', pricing: { prompt: '0.01', completion: '0' } }] },
};

/** Paid OpenRouter text models with known non-stealth stats and no gateway policy. */
export function catalogFixture(ids = ['vendor/a', 'vendor/b']): CatalogFixture {
  return {
    config: {
      config: {},
      custom_pricing: null,
      unavailable_models: null,
      vercel_model_id_overrides: null,
      latest_alias_targets: null,
      byok_only_providers: null,
    },
    customModels: [],
    stats: ids.map(openrouterId => ({ openrouterId, isStealth: false })),
    models: {
      openrouter: ids.map(id => ({ id, name: id, architecture: { output_modalities: ['text'] } })),
      vercel: [],
    },
    endpoints: {
      openrouter: new Map(ids.map(id => [id, structuredClone(PAID_ENDPOINTS)])),
      vercel: new Map(),
    },
  };
}

/** Replaces the stored policy, custom models, model stats and gateway metadata with `fixture`. */
export async function storeCatalog(fixture: CatalogFixture) {
  await db.transaction(async tx => {
    for (const table of [ai_gateway_config, custom_llm2, modelStats, ai_gateway_metadata_cache]) {
      await tx.delete(table);
    }
    if (fixture.config) {
      await tx.insert(ai_gateway_config).values({ id: 1, ...fixture.config } as never);
    }
    if (fixture.customModels.length > 0) {
      await tx.insert(custom_llm2).values(fixture.customModels as never);
    }
    if (fixture.stats.length > 0) {
      await tx.insert(modelStats).values(
        fixture.stats.map(row => ({
          ...row,
          name: row.openrouterId,
          openrouterData: {} as never,
        }))
      );
    }
    const gateways = [
      [OPENROUTER, openRouterGatewayModelsSource.url, 'openrouter'],
      [VERCEL_AI_GATEWAY, vercelGatewayModelsSource.url, 'vercel'],
    ] as const;
    const rows: { url: string; data: unknown }[] = [];
    for (const [provider, url, gateway] of gateways) {
      const models = fixture.models[gateway];
      if (models) rows.push({ url, data: { data: models } });
      for (const [id, data] of fixture.endpoints[gateway]) {
        rows.push({ url: gatewayModelEndpointsUrl(provider, id), data });
      }
    }
    if (rows.length > 0) await tx.insert(ai_gateway_metadata_cache).values(rows);
  });
}
