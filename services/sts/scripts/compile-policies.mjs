import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveCloudflareCatalogReferences,
  resolveCloudflareDerivedScriptTags,
  resolveGrantPresets,
} from '../src/policy/resolve-cloudflare-catalog.mjs';

const serviceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const policyDir = join(serviceRoot, 'policy');
const catalogPath = join(serviceRoot, 'src/policy/cloudflare-catalog.json');
const grantPresetsPath = join(serviceRoot, 'src/policy/grant-presets.json');
const compiledPoliciesPath = join(serviceRoot, 'src/policy/compiled.generated.json');
const workerSecretsPath = join(
  serviceRoot,
  '..',
  '..',
  'packages',
  'sts-contracts',
  'src',
  'worker-secrets.generated.ts'
);
const appPolicyGrantsPath = join(
  serviceRoot,
  '..',
  '..',
  'packages',
  'sts-contracts',
  'src',
  'app-policy-grants.generated.ts'
);

const APP_POLICY_GRANTS = [
  { caller: 'kilocode-app', file: 'web.yaml' },
  { caller: 'kilocode-ai-gateway', file: 'ai-gateway.yaml' },
];

export const WORKER_SECRET_POLICY_WORKLOADS = [
  'auto-routing',
  'o11y',
  'uts',
  'kilo-ai-attribution',
  'security-auto-analysis',
  'cloudflare-webhook-agent-ingest',
  'session-ingest',
  'session-sync',
  'kiloclaw',
  'latency-ingest',
  'user-data-export',
  'internal-read-proxy',
  'git-token-service',
];

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function asObject(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}

function stringList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`${label} must be a list of strings`);
  }
  return value;
}

function quote(value) {
  return `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function propertyKey(value) {
  return IDENTIFIER.test(value) ? value : quote(value);
}

function renderStringArray(values, indent, key) {
  if (values.length === 0) return '[]';
  const inline = `[${values.map(quote).join(', ')}]`;
  if (indent.length + key.length + 2 + inline.length + 1 <= 100) return inline;
  const lines = values.map(value => `${indent}  ${quote(value)},`);
  return `[\n${lines.join('\n')}\n${indent}]`;
}

function renderStringRecord(record, indent, key) {
  const entries = Object.entries(record);
  if (entries.length === 0) return '{}';
  const pairs = entries.map(([name, value]) => `${propertyKey(name)}: ${quote(value)}`);
  const inline = `{ ${pairs.join(', ')} }`;
  if (indent.length + key.length + 2 + inline.length + 1 <= 100) return inline;
  const lines = entries.map(([name, value]) => `${indent}  ${propertyKey(name)}: ${quote(value)},`);
  return `{\n${lines.join('\n')}\n${indent}}`;
}

export function deriveWorkerSecretPolicyGrants(policyDocuments) {
  const documents = asObject(policyDocuments, 'policy documents');
  const grants = {};
  for (const workload of WORKER_SECRET_POLICY_WORKLOADS) {
    const file = `${workload}.yaml`;
    const document = asObject(documents[file], file);
    const secrets = stringList(document.secrets, `${file}: secrets`);
    const localOnlySecrets = stringList(document.localOnlySecrets, `${file}: localOnlySecrets`);
    const environmentGrants = document.environmentGrants;
    const production =
      environmentGrants === undefined
        ? undefined
        : asObject(environmentGrants, `${file}: environmentGrants`).production;
    const productionObject =
      production === undefined
        ? undefined
        : asObject(production, `${file}: environmentGrants.production`);
    const productionSecrets = stringList(
      productionObject?.secrets,
      `${file}: environmentGrants.production.secrets`
    );
    const rawAliases = productionObject?.aliases;
    const aliases = {};
    if (rawAliases !== undefined) {
      const aliasEntries = Object.entries(
        asObject(rawAliases, `${file}: environmentGrants.production.aliases`)
      );
      for (const [name, target] of aliasEntries) {
        if (typeof target !== 'string') {
          throw new Error(`${file}: alias ${name} must map to a string`);
        }
        aliases[name] = target;
      }
    }
    const localOnly = new Set(localOnlySecrets);
    grants[workload] = {
      baseSecrets: secrets.filter(name => !localOnly.has(name)),
      productionSecrets,
      aliases,
      localOnlySecrets,
    };
  }
  return grants;
}

export function renderWorkerSecretsModule(grants) {
  const allGrants = asObject(grants, 'worker secret policy grants');
  const indent = '    ';
  const entries = WORKER_SECRET_POLICY_WORKLOADS.map(workload => {
    const grant = asObject(allGrants[workload], `${workload} grants`);
    const baseSecrets = renderStringArray(grant.baseSecrets, indent, 'baseSecrets');
    const productionSecrets = renderStringArray(
      grant.productionSecrets,
      indent,
      'productionSecrets'
    );
    const aliases = renderStringRecord(grant.aliases, indent, 'aliases');
    const localOnlySecrets = renderStringArray(grant.localOnlySecrets, indent, 'localOnlySecrets');
    return [
      `  ${propertyKey(workload)}: {`,
      `    baseSecrets: ${baseSecrets},`,
      `    productionSecrets: ${productionSecrets},`,
      `    aliases: ${aliases},`,
      `    localOnlySecrets: ${localOnlySecrets},`,
      '  },',
    ].join('\n');
  });
  return [
    '/**',
    ' * Generated from `services/sts/policy/*.yaml` by `services/sts/scripts/compile-policies.mjs`.',
    ' * Do not edit by hand; run `pnpm --filter cloudflare-sts run compile:policies`.',
    ' */',
    '',
    'export const WORKER_SECRET_POLICY_GRANTS = {',
    entries.join('\n'),
    '} as const;',
    '',
  ].join('\n');
}

function bouncerScopes(scopes) {
  return scopes.filter(scope => scope.startsWith('bouncer:'));
}

function productionGrant(policyDocuments, file) {
  const documents = asObject(policyDocuments, 'policy documents');
  const document = asObject(documents[file], file);
  const environmentGrants = document.environmentGrants;
  if (environmentGrants === undefined) return {};
  const environments = asObject(environmentGrants, `${file}: environmentGrants`);
  const production = environments.production;
  if (production === undefined) return {};
  return asObject(production, `${file}: environmentGrants.production`);
}

export function deriveAppPolicyGrants(policyDocuments) {
  const documents = asObject(policyDocuments, 'policy documents');
  for (const [file, rawDocument] of Object.entries(documents)) {
    const document = asObject(rawDocument, file);
    const topScopes = stringList(document.scopes, `${file}: scopes`);
    if (bouncerScopes(topScopes).length > 0) {
      throw new Error(`${file}: Bouncer scopes are only allowed in environmentGrants.production`);
    }
    const environmentGrants = document.environmentGrants;
    if (environmentGrants === undefined) continue;
    const environments = asObject(environmentGrants, `${file}: environmentGrants`);
    for (const [environment, rawGrant] of Object.entries(environments)) {
      if (environment === 'production' || rawGrant === undefined) continue;
      const grant = asObject(rawGrant, `${file}: environmentGrants.${environment}`);
      const scopes = stringList(grant.scopes, `${file}: environmentGrants.${environment}.scopes`);
      if (bouncerScopes(scopes).length > 0) {
        throw new Error(`${file}: Bouncer scopes are only allowed in environmentGrants.production`);
      }
    }
  }

  const webProduction = productionGrant(documents, 'web.yaml');
  const webProductionSecrets = [
    ...new Set(stringList(webProduction.secrets, 'web.yaml: environmentGrants.production.secrets')),
  ].sort();

  const bouncerAppScopes = {};
  for (const { caller, file } of APP_POLICY_GRANTS) {
    const production = productionGrant(documents, file);
    const scopes = [
      ...new Set(
        bouncerScopes(stringList(production.scopes, `${file}: environmentGrants.production.scopes`))
      ),
    ].sort();
    if (scopes.length === 0) {
      throw new Error(`${file}: production grants no Bouncer scopes for ${caller}`);
    }
    bouncerAppScopes[caller] = scopes;
  }

  return { webProductionSecrets, bouncerAppScopes };
}

export function renderAppPolicyGrantsModule(grants) {
  const allGrants = asObject(grants, 'app policy grants');
  const secrets = stringList(allGrants.webProductionSecrets, 'web production secrets');
  const scopes = asObject(allGrants.bouncerAppScopes, 'bouncer app scopes');
  const secretLines = secrets.map(secret => `  ${quote(secret)},`).join('\n');
  const scopeLines = APP_POLICY_GRANTS.map(({ caller }) => {
    const callerScopes = stringList(scopes[caller], `${caller} scopes`);
    const inline = callerScopes.map(quote).join(', ');
    return `  ${quote(caller)}: [${inline}],`;
  }).join('\n');
  return [
    '/**',
    ' * Generated from `services/sts/policy/*.yaml` by `services/sts/scripts/compile-policies.mjs`.',
    ' * Do not edit by hand; run `pnpm --filter cloudflare-sts run compile:policies`.',
    ' */',
    '',
    'export const WEB_POLICY_PRODUCTION_SECRETS = [',
    secretLines,
    '] as const;',
    '',
    'export const BOUNCER_APP_SCOPES = {',
    scopeLines,
    '} as const;',
    '',
  ].join('\n');
}

async function compilePolicies() {
  const { parse } = await import('yaml');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const grantPresets = JSON.parse(readFileSync(grantPresetsPath, 'utf8'));
  const files = readdirSync(policyDir)
    .filter(file => file.endsWith('.yaml'))
    .sort();
  const documents = {};
  for (const file of files) {
    const document = parse(readFileSync(join(policyDir, file), 'utf8'));
    if (typeof document !== 'object' || document === null || Array.isArray(document)) {
      throw new Error(`${file} does not contain a policy document`);
    }
    resolveGrantPresets(document, grantPresets, file);
    try {
      resolveCloudflareCatalogReferences(document, catalog);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown policy error';
      throw new Error(`${file}: ${detail}`);
    }
    documents[file] = document;
  }
  resolveCloudflareDerivedScriptTags(documents);
  const compiledPolicies = `${JSON.stringify(documents, null, 2)}\n`;
  const workerSecretsModule = renderWorkerSecretsModule(deriveWorkerSecretPolicyGrants(documents));
  const appPolicyGrantsModule = renderAppPolicyGrantsModule(deriveAppPolicyGrants(documents));
  writeFileSync(compiledPoliciesPath, compiledPolicies);
  writeFileSync(workerSecretsPath, workerSecretsModule);
  writeFileSync(appPolicyGrantsPath, appPolicyGrantsModule);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await compilePolicies();
}
