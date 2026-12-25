import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const policyDir = join(serviceRoot, 'policy');
const catalog = JSON.parse(
  readFileSync(join(serviceRoot, 'src/policy/cloudflare-catalog.json'), 'utf8')
);
const files = readdirSync(policyDir)
  .filter(file => file.endsWith('.yaml'))
  .sort();

/**
 * Resolves symbolic Cloudflare catalog references in a raw policy document to explicit records.
 * Mirrors `resolveCloudflareCatalogReferences` in `src/policy/load.ts` so compiled output and
 * parsed YAML sources stay identical. Unknown symbols are left for schema validation to reject.
 */
function resolveCloudflareCatalogReferences(document) {
  if (!Array.isArray(document.dynamic)) return;
  for (const entry of document.dynamic) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    if (entry.grant !== 'cloudflare-deploy') continue;
    if (Array.isArray(entry.permissionGroups)) {
      entry.permissionGroups = entry.permissionGroups.map(group =>
        typeof group === 'string' && Object.hasOwn(catalog.permissionGroups, group)
          ? { ...catalog.permissionGroups[group] }
          : group
      );
    }
    if (Array.isArray(entry.zones)) {
      entry.zones = entry.zones.map(zone =>
        typeof zone === 'string' && Object.hasOwn(catalog.productionZones, zone)
          ? catalog.productionZones[zone]
          : zone
      );
    }
    for (const key of ['permissionGroupsByScript', 'zonesByScript']) {
      const mapping = entry[key];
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
              return Object.hasOwn(catalog.productionZones, value)
                ? catalog.productionZones[value]
                : value;
            })
          : values;
      }
      entry[key] = resolved;
    }
  }
}

const documents = {};
for (const file of files) {
  const document = parse(readFileSync(join(policyDir, file), 'utf8'));
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new Error(`${file} does not contain a policy document`);
  }
  resolveCloudflareCatalogReferences(document);
  documents[file] = document;
}

writeFileSync(
  join(serviceRoot, 'src/policy/compiled.generated.json'),
  `${JSON.stringify(documents, null, 2)}\n`
);
