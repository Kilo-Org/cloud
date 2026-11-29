// D82/S1: what one export deployment copies into Infisical. The workflow reads each project's
// production variable names from the live project and passes them in STEP1_EXPORT_NAMES; this
// module copies exactly those names, so a platform-injected variable, a shell variable of the
// builder, or a name the cutover does not own can never become a source by being present in the
// build environment.
import {
  EXPORT_OUTCOMES,
  INFISICAL_ENVIRONMENT,
  SECRET_NAME,
  createFolders,
  exportSecret,
} from './infisical-writer.mjs';

// The shared writer owns the request shape, the environment slug and the outcome vocabulary; this
// module owns only what a Vercel export deployment means.
export { INFISICAL_ENVIRONMENT };

// Markers of an export deployment. The workflow sets all three with `--build-env`, which exists
// only for the build of that one deployment; no project environment or ordinary build has them.
export const WRITER_TOKEN_ENV = 'STEP1_WRITER_TOKEN';
export const EXPORT_RUN_ENV = 'STEP1_EXPORT_RUN';
export const EXPORT_NAMES_ENV = 'STEP1_EXPORT_NAMES';

// Every line the build step prints starts with this, so the finish step can find the exporter's
// output and nothing else in the build log.
export const RECEIPT_PREFIX = '[vercel-export]';

/** Why a listed name has no equal copy at its destination. */
export const FAILURE_REASONS = Object.freeze([
  'missing_source',
  'unsupported_name',
  'folder_unavailable',
  'writer',
  'deadline',
]);

function ownData(record, key) {
  if (record === null || typeof record !== 'object') return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

/** STEP1_EXPORT_NAMES, sorted and deduplicated. An empty string is an empty list, not one name. */
export function parseExportNames(text) {
  if (typeof text !== 'string') return [];
  const names = new Set();
  for (const name of text.split(',')) if (name !== '') names.add(name);
  return [...names].sort();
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
 * Copy every listed name of one Vercel project's production build environment to
 * `/migration-temp/vercel/<project>/production/<NAME>`: one Create per name through the shared
 * writer (never an update, then one read-back compared in memory), one row at a time. A failed row
 * never stops the next, and a name that reaches the deadline is failed without a request. The
 * returned receipts carry names, outcomes and a reason code only.
 */
export async function runVercelProductionExport({
  project,
  names,
  env,
  accessToken,
  fetchImpl,
  deadlineAt = Number.POSITIVE_INFINITY,
  now = Date.now,
}) {
  if (
    typeof project !== 'string' ||
    project === '' ||
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    typeof fetchImpl !== 'function'
  ) {
    return { folders: 'skipped', receipts: [] };
  }
  const list = Array.isArray(names) ? names : [];
  if (list.length === 0) return { folders: 'skipped', receipts: [] };

  const folders = await ensureFolders({ project, accessToken, fetchImpl });
  const secretPath = secretFolder(project);
  const receipts = [];
  for (const name of list) {
    const failed = reason => receipts.push({ name, outcome: 'failed', reason });
    if (now() >= deadlineAt) {
      failed('deadline');
      continue;
    }
    if (typeof name !== 'string' || !SECRET_NAME.test(name)) {
      failed('unsupported_name');
      continue;
    }
    const value = ownData(env, name);
    // A listed name the build environment does not carry has no value to copy: never a skip.
    if (typeof value !== 'string') {
      failed('missing_source');
      continue;
    }
    if (folders === 'failed') {
      failed('folder_unavailable');
      continue;
    }
    let outcome = 'failed';
    try {
      outcome = await exportSecret({
        name,
        secretPath,
        value,
        accessToken,
        fetchImpl,
      });
    } catch {
      outcome = 'failed';
    }
    if (outcome === 'failed') failed('writer');
    else receipts.push({ name, outcome });
  }
  return { folders, receipts };
}

/**
 * Counts over the receipts: one outcome per listed name, and `complete` only when every listed
 * name holds an equal copy and there is at least one.
 */
export function summarizeReceipts(receipts) {
  const counts = Object.fromEntries(EXPORT_OUTCOMES.map(outcome => [outcome, 0]));
  for (const receipt of receipts) {
    counts[EXPORT_OUTCOMES.includes(receipt.outcome) ? receipt.outcome : 'failed'] += 1;
  }
  const names = receipts.length;
  return {
    names,
    counts,
    complete: names > 0 && counts.created_equal + counts.exists_equal === names,
  };
}

/**
 * Names-only receipt lines: one per listed name, then exactly one summary line the finish step
 * parses strictly. No value, prefix, length or digest is ever part of a line.
 */
export function receiptLines(receipts) {
  const { names, counts, complete } = summarizeReceipts(receipts);
  const lines = receipts.map(
    receipt =>
      `${RECEIPT_PREFIX} receipt ${receipt.name} ${receipt.outcome}` +
      (receipt.reason === undefined ? '' : ` reason=${receipt.reason}`)
  );
  lines.push(
    `${RECEIPT_PREFIX} summary complete=${complete} counts=` +
      [
        `names:${names}`,
        `created_equal:${counts.created_equal}`,
        `exists_equal:${counts.exists_equal}`,
        `exists_differs:${counts.exists_differs}`,
        `failed:${counts.failed}`,
      ].join(' ')
  );
  return lines;
}
