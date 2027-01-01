import { z } from 'zod';

/**
 * One published tRPC procedure, as recorded in services/kilo-mcp/catalog.json.
 * `kind` is the procedure's own kind: a `query` reads data, a `mutation`
 * changes it. Guard markers are literal `true` only and capture router-based
 * guards. They are not the whole story: absent markers do not guarantee that a
 * row is available to every grant, because delegated MCP invocations also
 * enforce path-based guards via `isGuardedMcpTarget` (`GUARDED_MCP_TARGETS`,
 * `ADMIN_ONLY_TRPC_PROCEDURES`, admin/debug prefixes, and the `userExports.*`
 * prefix) in packages/uts-contracts/src/mcp-invoke.ts, applied in
 * services/kilo-mcp/src/call.ts.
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
   * `adminProcedure` (or a guard derived from it). Absent does not mean the row
   * is available to every grant: delegated MCP invocations also apply
   * path-based restrictions (see the `CatalogRowSchema` comment and
   * `isGuardedMcpTarget`).
   */
  admin: z.literal(true).optional(),
  /**
   * Set by the catalog dump only on rows from the `debug` router. Absent does
   * not mean the row is available to every grant: delegated MCP invocations
   * also apply path-based restrictions (see the `CatalogRowSchema` comment and
   * `isGuardedMcpTarget`). A row is *guarded* when either this or `admin` is
   * present (`isGuardedRow` in services/kilo-mcp/src/search.ts).
   */
  debug: z.literal(true).optional(),
});

export type CatalogRow = z.infer<typeof CatalogRowSchema>;

/** The whole catalog: keyed by procedure path. */
export const CatalogSchema = z.record(z.string(), CatalogRowSchema);

export type Catalog = z.infer<typeof CatalogSchema>;
