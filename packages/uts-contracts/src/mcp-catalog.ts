import { z } from 'zod';

/**
 * One published tRPC procedure, as recorded in services/kilo-mcp/catalog.json.
 * `kind` is the procedure's own kind: a `query` reads data, a `mutation`
 * changes it. Guard markers are literal `true` only. Absence of admin/debug
 * markers does not by itself make a row available to every grant: the
 * delegated issuer also applies path-based guards via `isGuardedMcpTarget`
 * in ./mcp-invoke.ts (admin/debug prefixes, `userExports.*`, and
 * `GUARDED_MCP_TARGETS`).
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
   * `adminProcedure` (or a guard derived from it); absent does not by itself
   * make the row available to every grant, because the delegated issuer also
   * applies path-based guards via `isGuardedMcpTarget` in ./mcp-invoke.ts.
   */
  admin: z.literal(true).optional(),
  /**
   * Set by the catalog dump only on rows from the `debug` router; absent does
   * not by itself make the row available to every grant, because the delegated
   * issuer also applies path-based guards via `isGuardedMcpTarget` in
   * ./mcp-invoke.ts. A row is *guarded* when either this or `admin` is present
   * (`isGuardedRow` in services/kilo-mcp/src/search.ts).
   */
  debug: z.literal(true).optional(),
});

export type CatalogRow = z.infer<typeof CatalogRowSchema>;

/** The whole catalog: keyed by procedure path. */
export const CatalogSchema = z.record(z.string(), CatalogRowSchema);

export type Catalog = z.infer<typeof CatalogSchema>;
