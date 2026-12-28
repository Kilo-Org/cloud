/**
 * Resolves symbolic Cloudflare catalog references in a raw policy document to the exact explicit
 * records the schema and compiler use, so YAML sources and `compiled.generated.json` compare equal
 * and policy hashes match pre-catalog policies. Unknown symbols are left untouched for the schema
 * to reject closed.
 *
 * Kept dependency-free so both plain Node (`scripts/compile-policies.mjs`) and the bundled Worker
 * runtime (`src/policy/load.ts`) share this exact implementation.
 */
export function resolveCloudflareCatalogReferences(document, catalog) {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return;
  const dynamic = Reflect.get(document, 'dynamic');
  if (!Array.isArray(dynamic)) return;
  for (const entry of dynamic) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    if (Reflect.get(entry, 'grant') !== 'cloudflare-deploy') continue;
    const record = entry;
    const resolvePermissionGroup = group =>
      typeof group === 'string' && Object.hasOwn(catalog.permissionGroups, group)
        ? { ...catalog.permissionGroups[group] }
        : group;
    const resolveZone = zone =>
      typeof zone === 'string' && Object.hasOwn(catalog.productionZones, zone)
        ? catalog.productionZones[zone]
        : zone;
    if (Array.isArray(record.permissionGroups)) {
      record.permissionGroups = record.permissionGroups.map(resolvePermissionGroup);
    }
    if (Array.isArray(record.zones)) {
      record.zones = record.zones.map(resolveZone);
    }
    for (const key of ['permissionGroupsByScript', 'zonesByScript']) {
      const mapping = record[key];
      if (typeof mapping !== 'object' || mapping === null || Array.isArray(mapping)) continue;
      const resolved = {};
      for (const [script, values] of Object.entries(mapping)) {
        resolved[script] = Array.isArray(values)
          ? values.map(value => {
              if (typeof value !== 'string') return value;
              if (key === 'permissionGroupsByScript') {
                return Object.hasOwn(catalog.permissionGroups, value)
                  ? catalog.permissionGroups[value].id
                  : value;
              }
              return resolveZone(value);
            })
          : values;
      }
      record[key] = resolved;
    }
  }
}
