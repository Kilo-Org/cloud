import { z } from 'zod';

import { parseCatalogRow, type Catalog, type CatalogRow } from './mcp-catalog-row';

export { parseCatalogRow };
export type { Catalog, CatalogRow };

/**
 * One published tRPC procedure, as recorded in services/kilo-mcp/catalog.json.
 * `kind` is the procedure's own kind: a `query` reads data, a `mutation`
 * changes it. Guard markers are literal `true` only; absent means the row is
 * available to every grant.
 */
export const CatalogRowSchema = z.object({
  path: z.string(),
  kind: z.enum(['query', 'mutation']),
  summary: z.string(),
  /** Published JSON Schema (draft 2020-12) of the procedure input, `{}` when it takes none. */
  inputSchema: z.record(z.string(), z.unknown()),
  tags: z.array(z.string()),
  searchBlob: z.string(),
  /**
   * Set by the catalog dump only on rows whose tRPC procedure sits behind
   * `adminProcedure` (or a guard derived from it); absent means the row is
   * available to every grant.
   */
  admin: z.literal(true).optional(),
  /**
   * Set by the catalog dump only on rows from the `debug` router; absent means
   * the row is available to every grant. A row is *guarded* when either this or
   * `admin` is present (`isGuardedRow` in services/kilo-mcp/src/search.ts).
   */
  debug: z.literal(true).optional(),
});

/** The whole catalog: keyed by procedure path. */
export const CatalogSchema = z.record(z.string(), CatalogRowSchema);
