import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  MARKETPLACE_CATALOG_TIMEOUT_MS,
  fetchMarketplaceCatalogYaml,
  parseMarketplaceCatalogYaml,
  type MarketplaceCatalogKind,
} from '@/lib/marketplace/catalog';

const marketplaceCatalogOutput = z.object({
  items: z.array(z.unknown()),
  yaml: z.string(),
});

async function loadMarketplaceCatalog(kind: MarketplaceCatalogKind) {
  try {
    const yaml = await fetchMarketplaceCatalogYaml(kind, {
      signal: AbortSignal.timeout(MARKETPLACE_CATALOG_TIMEOUT_MS),
    });
    return parseMarketplaceCatalogYaml(kind, yaml);
  } catch (error) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Failed to load the ${kind} marketplace catalog`,
      cause: error,
    });
  }
}

export const marketplaceRouter = createTRPCRouter({
  agents: baseProcedure
    .output(marketplaceCatalogOutput)
    .query(() => loadMarketplaceCatalog('agents')),
  mcps: baseProcedure
    .output(marketplaceCatalogOutput)
    .query(() => loadMarketplaceCatalog('mcps')),
  modes: baseProcedure
    .output(marketplaceCatalogOutput)
    .query(() => loadMarketplaceCatalog('modes')),
  plugins: baseProcedure
    .output(marketplaceCatalogOutput)
    .query(() => loadMarketplaceCatalog('plugins')),
  skills: baseProcedure
    .output(marketplaceCatalogOutput)
    .query(() => loadMarketplaceCatalog('skills')),
});
