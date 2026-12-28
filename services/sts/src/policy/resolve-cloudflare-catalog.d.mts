/**
 * Resolves symbolic Cloudflare catalog references in a raw policy document to the exact explicit
 * records the schema and compiler use. Unknown symbols are left untouched for schema validation.
 */
export declare function resolveCloudflareCatalogReferences(
  document: unknown,
  catalog: {
    permissionGroups: Readonly<Record<string, { id: string; name: string; scope: string }>>;
    productionZones: Readonly<Record<string, string>>;
  }
): void;
