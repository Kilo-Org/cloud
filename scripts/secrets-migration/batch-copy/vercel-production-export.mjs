import {
  EXPORT_OUTCOMES,
  INFISICAL_ENVIRONMENT,
  createFolders,
  exportSecret,
} from './infisical-writer.mjs';

// The shared writer owns the request shape, the environment slug and the outcome vocabulary; this
// module owns only what a Vercel build environment means.
export { EXPORT_OUTCOMES as OUTCOMES, INFISICAL_ENVIRONMENT };
export const WRITER_TOKEN_ENV = 'STEP1_WRITER_TOKEN';

const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

// Vercel's build environment. Every name here is injected by the platform or by the builder's
// Linux shell, never defined on the project, so it is not a migration source. Prefixes cover the
// platform namespaces; the exact names cover the shell and Node variables a builder adds.
const PLATFORM_PREFIXES = Object.freeze([
  'VERCEL_',
  'NX_',
  'TURBO_',
  'NPM_',
  'PNPM_',
  'COREPACK_',
  'LC_',
  'NEXT_TELEMETRY_',
  'npm_',
  'pnpm_',
  'nvm_',
]);
const PLATFORM_NAMES = new Set([
  '_',
  'CI',
  'GITHUB_TOKEN',
  'HOME',
  'HOSTNAME',
  'LANG',
  'LANGUAGE',
  'LOGNAME',
  'NEXT_PHASE',
  'NEXT_RUNTIME',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'OLDPWD',
  'PATH',
  'PWD',
  'SHELL',
  'SHLVL',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_STATE_HOME',
]);

// The token-service cutovers (STS, UTS) own every name under their prefixes, and a secret a
// customer supplied is never ours to copy. Either one is listed as an exclusion, never written.
const TOKEN_SERVICE_PREFIXES = Object.freeze(['STS_', 'UTS_']);
const CUSTOMER_SECRET = /^CUSTOMER_/;

function ownData(record, key) {
  if (record === null || typeof record !== 'object') return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

/** Why a build-environment name is not a source, or undefined when the export copies it. */
export function exclusionReason(name) {
  if (name === WRITER_TOKEN_ENV) return 'writer_token';
  for (const prefix of PLATFORM_PREFIXES) if (name.startsWith(prefix)) return 'platform_variable';
  if (PLATFORM_NAMES.has(name)) return 'platform_variable';
  for (const prefix of TOKEN_SERVICE_PREFIXES) {
    if (name.startsWith(prefix)) return 'token_service_prefix';
  }
  if (CUSTOMER_SECRET.test(name)) return 'customer_secret';
  if (!NAME.test(name)) return 'unsupported_name';
  return undefined;
}

/**
 * Split one build environment into the names the export copies and the names it refuses. Sorted,
 * so two runs of one project print identical receipts.
 */
export function enumerateExportNames(env) {
  const names = [];
  const excluded = [];
  for (const name of Object.keys(env ?? {}).sort()) {
    const reason = exclusionReason(name);
    if (reason === undefined) names.push(name);
    else excluded.push({ name, reason });
  }
  return { names, excluded };
}

/** The Infisical folder of one Vercel project's production variables. */
export function secretFolder(project) {
  return `/migration-temp/vercel/${project}/${INFISICAL_ENVIRONMENT}`;
}

/** The Create-only destination of one source name, verbatim name included. */
export function destinationFor(project, name) {
  return `${secretFolder(project)}/${name}`;
}

/**
 * Create the destination folder of one project, parents first, below the operator-created
 * `/migration-temp`. The shared writer throws when Infisical refuses a folder.
 */
async function ensureFolders({ project, accessToken, fetchImpl }) {
  try {
    const created = await createFolders({
      paths: [secretFolder(project)],
      accessToken,
      fetchImpl,
    });
    return [...created.values()].includes('created') ? 'created' : 'exists';
  } catch {
    return 'failed';
  }
}

/**
 * Copy every user-defined variable of one Vercel project's production build environment to
 * `/migration-temp/vercel/<project>/production/<NAME>`: one Create per name through the shared
 * writer (never an update, then one read-back compared in memory), one row at a time. A failed row
 * never stops the next. The returned receipts carry names and outcomes only.
 */
export async function runVercelProductionExport({ project, env, accessToken, fetchImpl }) {
  if (
    typeof project !== 'string' ||
    project === '' ||
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    typeof fetchImpl !== 'function'
  ) {
    return { outcome: 'invalid_input', folders: 'skipped', receipts: [], excluded: [] };
  }
  const { names, excluded } = enumerateExportNames(env);
  if (names.length === 0)
    return { outcome: 'complete', folders: 'skipped', receipts: [], excluded: [] };

  const folders = await ensureFolders({ project, accessToken, fetchImpl });
  const secretPath = secretFolder(project);
  const scope = `vercel/${project}/${INFISICAL_ENVIRONMENT}`;
  const receipts = [];
  for (const name of names) {
    let outcome = 'failed';
    if (folders !== 'failed') {
      try {
        outcome = await exportSecret({
          name,
          secretPath,
          value: ownData(env, name),
          accessToken,
          fetchImpl,
        });
      } catch {
        outcome = 'failed';
      }
    }
    receipts.push({ source: 'vercel', scope, name, outcome });
  }
  return { outcome: 'complete', folders, receipts, excluded };
}

export function failedCount(result) {
  return result.receipts.filter(receipt => receipt.outcome === 'failed').length;
}

/** Names-only receipt lines: one per source name, one per exclusion, then the counts. */
export function receiptLines(project, result) {
  const scope = `vercel/${project}/${INFISICAL_ENVIRONMENT}`;
  const lines = [`folders\t${scope}\t${result.folders}`];
  for (const receipt of result.receipts) {
    lines.push(`receipt\t${receipt.source}\t${scope}\t${receipt.name}\t${receipt.outcome}`);
  }
  for (const { name, reason } of result.excluded) {
    lines.push(`excluded\t${scope}\t${name}\t${reason}`);
  }
  const count = outcome => result.receipts.filter(receipt => receipt.outcome === outcome).length;
  lines.push(
    [
      'summary',
      scope,
      `names=${result.receipts.length}`,
      `created_equal=${count('created_equal')}`,
      `exists_equal=${count('exists_equal')}`,
      `exists_differs=${count('exists_differs')}`,
      `failed=${count('failed')}`,
      `excluded=${result.excluded.length}`,
    ].join('\t')
  );
  return lines;
}
