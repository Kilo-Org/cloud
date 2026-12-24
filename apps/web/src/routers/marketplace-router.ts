import { load as loadYaml, JSON_SCHEMA } from 'js-yaml';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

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

async function readCatalog(name: CatalogName, input: z.infer<typeof pageInput>) {
  const limit = input?.limit ?? DEFAULT_LIMIT;
  const offset = input?.offset ?? 0;

  let items: z.infer<typeof catalogItemSchema>[];
  try {
    const response = await fetch(MARKETPLACE_CATALOG_URLS[name], {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error('Upstream catalog request failed');
    }
    const yamlContent = await response.text();
    const parsed: unknown = loadYaml(yamlContent, { schema: JSON_SCHEMA });
    items = catalogYamlSchema.parse(parsed).items;
  } catch {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Failed to load the ${name} marketplace catalog`,
    });
  }

  return {
    items: items.slice(offset, offset + limit),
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
