type PolicyPreset = {
  localOnlySecrets: readonly string[];
  dynamic: readonly Record<string, unknown>[];
};

/**
 * Expands a named policy preset into the raw policy document. The policy's
 * `cloudflarePermissionSet` fills the `permissionSet` of the preset's `cloudflare-deploy` grant.
 * Unknown preset names and conflicting inline `localOnlySecrets` or `dynamic` fields are left
 * untouched for schema validation.
 */
export declare function resolvePolicyPreset(
  document: unknown,
  presets: Readonly<Record<string, PolicyPreset>>
): void;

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
