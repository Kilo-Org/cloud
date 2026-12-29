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
    if (record.scriptTags === 'reserved') {
      const workload = Reflect.get(document, 'workload');
      const reserved = catalog.reservedScriptTags;
      if (typeof workload === 'string' && typeof reserved === 'object' && reserved !== null) {
        const tags = {};
        for (const [tag, entry] of Object.entries(reserved)) {
          if (
            typeof entry === 'object' &&
            entry !== null &&
            Reflect.get(entry, 'ownerWorkload') === workload &&
            typeof Reflect.get(entry, 'script') === 'string'
          ) {
            tags[Reflect.get(entry, 'script')] = tag;
          }
        }
        if (Object.keys(tags).length > 0) record.scriptTags = tags;
      }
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

/**
 * Resolves `scriptTagsFrom: <workload>` on cloudflare-deploy dynamic grants by copying the named
 * owner workload's `scriptTags` map into the grant, in place. Both the Node compiler and the Worker
 * policy parser call this so derived tags always match the owner's tags in compiled output.
 */
export function resolveCloudflareDerivedScriptTags(documents) {
  if (typeof documents !== 'object' || documents === null || Array.isArray(documents)) return;
  const workloadByFile = new Map();
  const knownWorkloads = new Set();
  const grantsByWorkload = new Map();
  const grants = [];
  for (const [file, document] of Object.entries(documents)) {
    if (typeof document !== 'object' || document === null || Array.isArray(document)) continue;
    const workload = Reflect.get(document, 'workload');
    if (typeof workload !== 'string') continue;
    workloadByFile.set(file, workload);
    knownWorkloads.add(workload);
    const dynamic = Reflect.get(document, 'dynamic');
    if (!Array.isArray(dynamic)) continue;
    for (const entry of dynamic) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      if (Reflect.get(entry, 'grant') !== 'cloudflare-deploy') continue;
      grants.push({ file, workload, entry });
      const existing = grantsByWorkload.get(workload);
      if (existing === undefined) grantsByWorkload.set(workload, [entry]);
      else existing.push(entry);
    }
  }
  const derivedSources = new Set();
  for (const { workload, entry } of grants) {
    if (Object.hasOwn(entry, 'scriptTagsFrom')) derivedSources.add(workload);
  }
  for (const { file, workload, entry } of grants) {
    if (!Object.hasOwn(entry, 'scriptTagsFrom')) continue;
    const source = Reflect.get(entry, 'scriptTagsFrom');
    if (typeof source !== 'string' || source.length === 0) {
      throw new Error(`${file}: scriptTagsFrom must name a workload`);
    }
    if (source === workload) {
      throw new Error(`${file}: scriptTagsFrom must not reference its own workload ${source}`);
    }
    if (Reflect.get(entry, 'scriptTags') !== undefined) {
      throw new Error(`${file}: scriptTagsFrom cannot be combined with scriptTags`);
    }
    const ownerFile = `${source}.yaml`;
    if (workloadByFile.has(ownerFile) && workloadByFile.get(ownerFile) !== source) {
      throw new Error(
        `${file}: scriptTagsFrom references ${source}, whose policy file declares workload ${workloadByFile.get(ownerFile)}`
      );
    }
    const ownerGrants = grantsByWorkload.get(source);
    if (ownerGrants === undefined && !knownWorkloads.has(source)) {
      throw new Error(`${file}: scriptTagsFrom references missing owner workload ${source}`);
    }
    if (ownerGrants === undefined || ownerGrants.length !== 1) {
      throw new Error(
        `${file}: scriptTagsFrom owner ${source} must declare exactly one cloudflare-deploy grant`
      );
    }
    if (derivedSources.has(source)) {
      throw new Error(`${file}: scriptTagsFrom cannot chain through derived workload ${source}`);
    }
    const ownerTags = Reflect.get(ownerGrants[0], 'scriptTags');
    if (
      typeof ownerTags !== 'object' ||
      ownerTags === null ||
      Array.isArray(ownerTags) ||
      Object.keys(ownerTags).length === 0 ||
      !Object.entries(ownerTags).every(
        ([script, tag]) => script.length > 0 && typeof tag === 'string' && tag.length > 0
      )
    ) {
      throw new Error(`${file}: scriptTagsFrom owner ${source} has no valid scriptTags`);
    }
    const resolved = {};
    for (const [script, tag] of Object.entries(ownerTags)) resolved[script] = tag;
    const rebuilt = {};
    for (const key of Object.keys(entry)) {
      if (key === 'scriptTagsFrom') rebuilt.scriptTags = resolved;
      else rebuilt[key] = entry[key];
    }
    for (const key of Object.keys(entry)) delete entry[key];
    Object.assign(entry, rebuilt);
  }
}
