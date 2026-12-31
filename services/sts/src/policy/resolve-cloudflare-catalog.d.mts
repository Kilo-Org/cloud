/**
 * Resolves `preset` references on dynamic grants in place, copying the preset's fields for the
 * grant kind in declaration order. Rejects invalid references and preset-owned field overrides.
 */
export declare function resolveGrantPresets(
  document: unknown,
  presets: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>,
  file: string
): void;

/**
 * Resolves symbolic Cloudflare catalog references and the per-script `scripts` map in a raw policy
 * document to the exact explicit records the schema and compiler use. Unknown symbols are left
 * untouched for schema validation.
 */
export declare function resolveCloudflareCatalogReferences(
  document: unknown,
  catalog: {
    permissionGroups: Readonly<Record<string, { id: string; name: string; scope: string }>>;
    productionZones: Readonly<Record<string, string>>;
    reservedScriptTags?: Readonly<
      Record<string, { readonly script: string; readonly ownerWorkload: string }>
    >;
  }
): void;

/**
 * Resolves `scriptTagsFrom` references on cloudflare-deploy dynamic grants from the named owner
 * workload's `scriptTags`, replacing the field in place. Rejects invalid references.
 */
export declare function resolveCloudflareDerivedScriptTags(documents: unknown): void;
