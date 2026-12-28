import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { sql } from 'drizzle-orm';
import * as drizzle from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  gatewayModelEndpointsUrl,
  openRouterGatewayModelsSource,
  vercelGatewayModelsSource,
  type GatewayModelMap,
  type GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

export const CACHE_TTL_MS = 300_000;
export const NO_METADATA_WARNING =
  '[isValidOpenRouterModelId] no model metadata available, assuming id is valid';

export function gatewayModel(
  partial: Partial<GatewayModelWithEndpoints> & Pick<GatewayModelWithEndpoints, 'id'>
): GatewayModelWithEndpoints {
  return {
    name: partial.id,
    endpoints: [{ provider_name: 'test' }],
    ...partial,
  };
}

export function textModel(id: string): GatewayModelWithEndpoints {
  return gatewayModel({ id, architecture: { output_modalities: ['text'] } });
}

export async function storeRows(rows: ReadonlyArray<[url: string, data: unknown]>) {
  await db
    .insert(ai_gateway_metadata_cache)
    .values(rows.map(([url, data]) => ({ url, data })))
    .onConflictDoUpdate({
      target: ai_gateway_metadata_cache.url,
      set: { data: sql`excluded.data` },
    });
}

export const fillerModels = Array.from({ length: 100 }, (_, index) =>
  textModel(`filler/model-${index}`)
);

export function withFillerModels(models: GatewayModelMap): GatewayModelMap {
  return { ...models, ...Object.fromEntries(fillerModels.map(model => [model.id, model])) };
}

export function listRow(
  listUrl: string,
  models: readonly GatewayModelWithEndpoints[]
): [string, unknown] {
  return [listUrl, { data: models.map(model => ({ ...model, endpoints: undefined })) }];
}

export function endpointsRows(
  gateway: Provider,
  models: readonly GatewayModelWithEndpoints[]
): Array<[string, unknown]> {
  return models.map(model => [
    gatewayModelEndpointsUrl(gateway, model.id),
    { data: { endpoints: model.endpoints } },
  ]);
}

export function storeGatewayModels(
  gateway: Provider,
  listUrl: string,
  models: readonly GatewayModelWithEndpoints[]
) {
  const listed = [...models, ...fillerModels];
  return storeRows([listRow(listUrl, listed), ...endpointsRows(gateway, listed)]);
}

export function storeOpenRouterModels(models: readonly GatewayModelWithEndpoints[]) {
  return storeGatewayModels(OPENROUTER, openRouterGatewayModelsSource.url, models);
}

export function storeVercelModels(models: readonly GatewayModelWithEndpoints[]) {
  return storeGatewayModels(VERCEL_AI_GATEWAY, vercelGatewayModelsSource.url, models);
}

/** A fresh copy of the module, whose caches have never held a value, sharing the database pools. */
export async function loadColdGatewayModelsCache() {
  let coldCache: typeof GatewayModelsCache | undefined;
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@kilocode/web-shared/lib/drizzle', () => drizzle);
    coldCache = await import('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache');
  });
  if (!coldCache) throw new Error('gateway-models-cache did not load');
  return coldCache;
}

export async function clearStoredMetadata(): Promise<void> {
  await db.delete(ai_gateway_metadata_cache).where(sql`true`);
}
