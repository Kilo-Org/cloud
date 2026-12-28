import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  mapResolvedModelIdToVercel,
  readVercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

export const adminVercelModelIdOverridesRouter = createTRPCRouter({
  list: adminProcedure.query(async () => {
    const [openRouterModels, vercelModels, overrides] = await Promise.all([
      getOpenRouterModelsMetadataFromDatabase(),
      getVercelModelsMetadataFromDatabase(),
      readVercelModelIdOverrides(),
    ]);
    const modelIds = new Set([...Object.keys(openRouterModels), ...overrides.keys()]);
    return {
      items: [...modelIds]
        .map(id => ({
          openrouter_model_id: id,
          vercel_model_id: mapResolvedModelIdToVercel(id, overrides),
        }))
        .filter(
          ({ openrouter_model_id, vercel_model_id }) =>
            openrouter_model_id !== vercel_model_id &&
            (overrides.has(openrouter_model_id) || Object.hasOwn(vercelModels, vercel_model_id))
        )
        .sort((a, b) => a.openrouter_model_id.localeCompare(b.openrouter_model_id)),
    };
  }),
});
