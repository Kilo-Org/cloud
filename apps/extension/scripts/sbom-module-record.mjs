/**
 * Shared contract for the extension SBOM module record.
 *
 * The WXT build plugin (`sbom-modules-plugin.ts`) writes one record per build
 * to the directory named by `SBOM_MODULES_DIR_ENV`, and the SBOM generator
 * (`scripts/kilo-extension-sbom.mjs`) reads and validates those files. Keeping
 * the env var name, schema, validation and deterministic serialization here
 * prevents the producer and consumer from drifting apart.
 *
 * A record is `{ "modules": [{ id, bytes }], "assets": [{ file, bytes }] }`:
 * module ids with the bytes they rendered into an output chunk, and the original
 * file of every emitted asset with that asset's byte length.
 */
export const SBOM_MODULES_DIR_ENV = 'KILO_EXTENSION_SBOM_MODULES_DIR';

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @param {unknown} value
 * @returns {value is number}
 */
const isByteCount = value => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * @param {unknown} value
 * @returns {value is unknown[]}
 */
const isArray = value => Array.isArray(value);

/**
 * Ascending order of two text values, without the locale collation that
 * `localeCompare` applies: a record file must not depend on the machine's locale.
 *
 * @param {string} left
 * @param {string} right
 */
function compareText(left, right) {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * @param {unknown} record
 * @param {string} label
 * @returns {{ assets: { bytes: number, file: string }[], modules: { bytes: number, id: string }[] }}
 */
function validateModuleRecord(record, label) {
  if (!isRecord(record) || !isArray(record.modules) || !isArray(record.assets)) {
    throw new Error(`${label}: not a module record with a modules and an assets array`);
  }
  const modules = record.modules.map(entry => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !isByteCount(entry.bytes)) {
      throw new Error(`${label}: a module entry must be { id: string, bytes: integer }`);
    }
    return { bytes: entry.bytes, id: entry.id };
  });
  const assets = record.assets.map(entry => {
    if (!isRecord(entry) || typeof entry.file !== 'string' || !isByteCount(entry.bytes)) {
      throw new Error(`${label}: an asset entry must be { file: string, bytes: integer }`);
    }
    return { bytes: entry.bytes, file: entry.file };
  });
  return { assets, modules };
}

/**
 * Validate and decode a parsed module-record JSON value.
 *
 * @param {string} file Path of the record file, used in error messages.
 * @param {unknown} parsed Parsed JSON value.
 * @returns {{ modules: { id: string, bytes: number }[], assets: { file: string, bytes: number }[] }}
 */
export function decodeModuleRecord(file, parsed) {
  return validateModuleRecord(parsed, file);
}

/**
 * Validate a module record and serialize it to deterministic JSON: two-space
 * indentation with a trailing newline, assets sorted by file and modules sorted
 * by id using locale-independent code-unit order.
 *
 * @param {unknown} record Module record to serialize.
 * @returns {string}
 */
export function serializeModuleRecord(record) {
  const { modules, assets } = validateModuleRecord(record, 'module record');
  const sortedAssets = [...assets];
  // eslint-disable-next-line unicorn/no-array-sort -- The untyped .mjs record fails type-aware lint for toSorted.
  sortedAssets.sort((left, right) => compareText(left.file, right.file));
  const sortedModules = [...modules];
  // eslint-disable-next-line unicorn/no-array-sort -- The untyped .mjs record fails type-aware lint for toSorted.
  sortedModules.sort((left, right) => compareText(left.id, right.id));
  return `${JSON.stringify({ assets: sortedAssets, modules: sortedModules }, null, 2)}\n`;
}
