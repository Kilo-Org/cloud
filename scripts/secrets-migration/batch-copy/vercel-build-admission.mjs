const IDENTIFIER = /^[^\s\p{Cc}]+$/u;
const SERVICE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROOF_SOURCE = /^D82_PROOF_[A-Z0-9_]+$/;
const IDENTITY_FIELDS = [
  ['repoOwner', 'VERCEL_GIT_REPO_OWNER', IDENTIFIER],
  ['repoSlug', 'VERCEL_GIT_REPO_SLUG', IDENTIFIER],
  ['repoId', 'VERCEL_GIT_REPO_ID', /^[1-9][0-9]*$/],
  ['projectId', 'VERCEL_PROJECT_ID', IDENTIFIER],
  ['projectName', 'VERCEL_PROJECT_NAME', IDENTIFIER],
  ['ref', 'VERCEL_GIT_COMMIT_REF', IDENTIFIER],
  ['sha', 'VERCEL_GIT_COMMIT_SHA', /^(?!0{40}$)[0-9a-f]{40}$/],
];

function ownData(record, key) {
  if (record === null || typeof record !== 'object') return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

function hasScopeShape(scope, length) {
  if (scope === null || typeof scope !== 'object') return false;
  const prototype = Object.getPrototypeOf(scope);
  return (
    (prototype === null || prototype === Object.prototype) &&
    Reflect.ownKeys(scope).length === length
  );
}

function approvedScope(expected, observed, target, synthetic) {
  const length = synthetic ? 4 : 3;
  if (!hasScopeShape(expected, length) || !hasScopeShape(observed, length)) return undefined;
  const service = ownData(expected, 'service');
  if (
    typeof service !== 'string' ||
    !SERVICE_SLUG.test(service) ||
    ownData(observed, 'service') !== service ||
    ownData(expected, 'runtime') !== 'vercel' ||
    ownData(observed, 'runtime') !== 'vercel' ||
    ownData(expected, 'environment') !== target ||
    ownData(observed, 'environment') !== target
  ) {
    return undefined;
  }
  const scope = { runtime: 'vercel', service, environment: target };
  if (!synthetic) return scope;
  const source = ownData(expected, 'source');
  if (
    typeof source !== 'string' ||
    !PROOF_SOURCE.test(source) ||
    ownData(observed, 'source') !== source
  ) {
    return undefined;
  }
  return { ...scope, source };
}

/**
 * Match reviewed expectations against independently verified Vercel system metadata. This
 * function does not authenticate metadata or inspect the deployment's environment. Supply plain
 * data records with allowlisted metadata fields and a boolean writer signal, never a credential.
 *
 * `expected` pins mode, repoOwner/repoSlug/repoId, projectId/projectName, ref, sha, target and scope.
 * The `migration` scope uses the manifest's production/staging shape. A `synthetic-proof` scope
 * is Preview only and adds the one reviewed D82_PROOF_* source name; it is not a manifest scope.
 * The caller must separately verify fixture and writer isolation before enabling proof mode.
 */
export function admitVercelBuild(input) {
  try {
    if (ownData(input, 'writerPresent') !== true) return { outcome: 'disabled' };
    const expected = ownData(input, 'expected');
    const mode = ownData(expected, 'mode');
    const target = ownData(expected, 'target');
    const synthetic = mode === 'synthetic-proof';
    if (
      synthetic
        ? target !== 'preview'
        : mode !== 'migration' || (target !== 'production' && target !== 'staging')
    ) {
      return { outcome: 'invalid_approval' };
    }

    const metadata = ownData(input, 'buildMetadata');
    const provenance = {
      VERCEL_GIT_PROVIDER: 'github',
      VERCEL_ENV: target === 'production' ? 'production' : 'preview',
      VERCEL_TARGET_ENV: target,
    };
    for (const [field, systemField, format] of IDENTITY_FIELDS) {
      const value = ownData(expected, field);
      if (typeof value !== 'string' || !format.test(value)) return { outcome: 'invalid_approval' };
      provenance[systemField] = value;
    }
    for (const [field, value] of Object.entries(provenance)) {
      if (ownData(metadata, field) !== value) return { outcome: 'metadata_mismatch' };
    }

    const scope = approvedScope(
      ownData(expected, 'scope'),
      ownData(input, 'sourceScope'),
      target,
      synthetic
    );
    if (scope === undefined) return { outcome: 'scope_mismatch' };
    return { outcome: 'admitted', mode, scope, provenance };
  } catch {
    return { outcome: 'invalid_input' };
  }
}
