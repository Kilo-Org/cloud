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

const BOUNCER_APP_POLICY_WORKLOADS = [
  { caller: 'kilocode-app', workload: 'web' },
  { caller: 'kilocode-ai-gateway', workload: 'ai-gateway' },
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

export function deriveAppPolicyGrants(policyDocuments) {
  const documents = asObject(policyDocuments, 'policy documents');
  const bouncerScopes = {};
  for (const { caller, workload } of BOUNCER_APP_POLICY_WORKLOADS) {
    const file = `${workload}.yaml`;
    const document = asObject(documents[file], file);
    const baseScopes = stringList(document.scopes, `${file}: scopes`);
    if (baseScopes.some(scope => scope.startsWith('bouncer:'))) {
      throw new Error(`${file}: base scopes must not grant a bouncer scope`);
    }
    const environments = asObject(document.environmentGrants, `${file}: environmentGrants`);
    for (const [environment, grant] of Object.entries(environments)) {
      if (environment === 'production') continue;
      const grantObject = asObject(grant, `${file}: environmentGrants.${environment}`);
      const scopes = stringList(
        grantObject.scopes,
        `${file}: environmentGrants.${environment}.scopes`
      );
      if (scopes.some(scope => scope.startsWith('bouncer:'))) {
        throw new Error(`${file}: environmentGrants.${environment} must not grant a bouncer scope`);
      }
    }
    const production = asObject(environments.production, `${file}: environmentGrants.production`);
    const productionScopes = stringList(
      production.scopes,
      `${file}: environmentGrants.production.scopes`
    );
    const scopes = productionScopes.filter(scope => scope.startsWith('bouncer:'));
    if (scopes.length === 0) {
      throw new Error(
        `${file}: environmentGrants.production must grant at least one bouncer scope`
      );
    }
    bouncerScopes[caller] = scopes;
  }
  const webFile = 'web.yaml';
  const web = asObject(documents[webFile], webFile);
  const webEnvironments = asObject(web.environmentGrants, `${webFile}: environmentGrants`);
  const webProduction = asObject(
    webEnvironments.production,
    `${webFile}: environmentGrants.production`
  );
  const webProductionSecretNames = [
    ...stringList(webProduction.secrets, `${webFile}: environmentGrants.production.secrets`),
  ].sort();
  return { webProductionSecretNames, bouncerScopes };
}

export function renderWorkerSecretsModule(grants, appGrants) {
  const allGrants = asObject(grants, 'worker secret policy grants');
  const apps = asObject(appGrants, 'app policy grants');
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
  const webProductionSecretNames = renderStringArray(
    stringList(apps.webProductionSecretNames, 'web production secret names'),
    '',
    'WEB_PRODUCTION_SECRET_NAMES'
  );
  const bouncerScopes = asObject(apps.bouncerScopes, 'bouncer app scopes');
  const bouncerEntries = BOUNCER_APP_POLICY_WORKLOADS.map(({ caller }) => {
    const scopes = stringList(bouncerScopes[caller], `bouncer scopes for ${caller}`);
    return `  ${quote(caller)}: ${renderStringArray(scopes, '  ', caller)},`;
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
    `export const WEB_PRODUCTION_SECRET_NAMES = ${webProductionSecretNames} as const;`,
    '',
    'export type WebProductionSecretName = (typeof WEB_PRODUCTION_SECRET_NAMES)[number];',
    '',
    'export const BOUNCER_APP_POLICY_SCOPES = {',
    bouncerEntries.join('\n'),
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
  writeFileSync(compiledPoliciesPath, `${JSON.stringify(documents, null, 2)}\n`);
  writeFileSync(
    workerSecretsPath,
    renderWorkerSecretsModule(
      deriveWorkerSecretPolicyGrants(documents),
      deriveAppPolicyGrants(documents)
    )
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await compilePolicies();
}
