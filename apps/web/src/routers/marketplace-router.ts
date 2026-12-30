import { load as loadYaml, JSON_SCHEMA } from 'js-yaml';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CATALOG_REVALIDATE_SECONDS = 3600;
const CATALOG_TTL_MS = CATALOG_REVALIDATE_SECONDS * 1000;

const pageInput = z
  .object({
    limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .optional();

const catalogItemSchema = z.record(z.string(), z.unknown());

const catalogPageSchema = z.object({
  items: z.array(catalogItemSchema),
  total: z.number(),
  offset: z.number(),
});

const catalogYamlSchema = z.object({
  items: z.array(catalogItemSchema),
});

type CatalogName = keyof typeof MARKETPLACE_CATALOG_URLS;
type CatalogItem = z.infer<typeof catalogItemSchema>;

interface CachedCatalog {
  items: CatalogItem[];
  expiresAt: number;
}

interface InFlightCatalog {
  generation: number;
  load: Promise<CatalogItem[]>;
}

let cacheGeneration = 0;
const catalogCache = new Map<CatalogName, CachedCatalog>();
const inFlightCatalogs = new Map<CatalogName, InFlightCatalog>();

export function invalidateMarketplaceCatalogCache() {
  cacheGeneration += 1;
  catalogCache.clear();
  inFlightCatalogs.clear();
}

async function fetchCatalogItems(name: CatalogName): Promise<CatalogItem[]> {
  try {
    const response = await fetch(MARKETPLACE_CATALOG_URLS[name], {
      next: { revalidate: CATALOG_REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error('Upstream catalog request failed');
    }
    const yamlContent = await response.text();
    const parsed: unknown = loadYaml(yamlContent, { schema: JSON_SCHEMA });
    return catalogYamlSchema.parse(parsed).items;
  } catch {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Failed to load the ${name} marketplace catalog`,
    });
  }
}

async function getCatalogItems(name: CatalogName): Promise<CatalogItem[]> {
  const cached = catalogCache.get(name);
  if (cached) {
    if (Date.now() < cached.expiresAt) {
      return cached.items;
    }
    catalogCache.delete(name);
  }

  const pending = inFlightCatalogs.get(name);
  if (pending) {
    return pending.load;
  }

  const entry: InFlightCatalog = {
    generation: cacheGeneration,
    load: fetchCatalogItems(name),
  };
  inFlightCatalogs.set(name, entry);

  entry.load.then(
    items => {
      if (inFlightCatalogs.get(name) !== entry) {
        return;
      }
      inFlightCatalogs.delete(name);
      if (cacheGeneration === entry.generation) {
        catalogCache.set(name, { items, expiresAt: Date.now() + CATALOG_TTL_MS });
      }
    },
    () => {
      if (inFlightCatalogs.get(name) === entry) {
        inFlightCatalogs.delete(name);
      }
    }
  );

  return entry.load;
}

async function readCatalog(name: CatalogName, input: z.infer<typeof pageInput>) {
  const limit = input?.limit ?? DEFAULT_LIMIT;
  const offset = input?.offset ?? 0;

  const items = await getCatalogItems(name);
  const pageItems = items.slice(offset, offset + limit).map(item => structuredClone(item));

  return {
    items: pageItems,
    total: items.length,
    offset,
  };
}

const catalogProcedure = (name: CatalogName) =>
  baseProcedure
    .input(pageInput)
    .output(catalogPageSchema)
    .query(({ input }) => readCatalog(name, input));

export const marketplaceRouter = createTRPCRouter({
  listAgents: catalogProcedure('agents'),
  listMcps: catalogProcedure('mcps'),
  listModes: catalogProcedure('modes'),
  listPlugins: catalogProcedure('plugins'),
  listSkills: catalogProcedure('skills'),
});
