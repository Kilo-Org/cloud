const DECIMAL_ID = /^[1-9][0-9]*$/;
const SHA = /^(?!0{40}$)[0-9a-f]{40}$/;
const WORKFLOW_REF =
  /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[^\s\p{Cc}/\\@]+\.ya?ml@refs\/heads\/main$/u;

function ownData(record, key) {
  if (record === null || typeof record !== 'object') return undefined;
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field.value : undefined;
}

function hasShape(record, length) {
  if (record === null || typeof record !== 'object') return false;
  const prototype = Object.getPrototypeOf(record);
  return (
    (prototype === null || prototype === Object.prototype) &&
    Reflect.ownKeys(record).length === length
  );
}

function isDecimalId(value) {
  return typeof value === 'string' && DECIMAL_ID.test(value);
}

function matchesScope(scope, service, environment) {
  return (
    hasShape(scope, 3) &&
    ownData(scope, 'runtime') === 'ci' &&
    ownData(scope, 'service') === service &&
    ownData(scope, 'environment') === environment
  );
}

/**
 * Compares reviewed metadata to independently verified GitHub and source metadata offline.
 * Supply `expected` and `sourceAttestation` as plain { repositoryId, sha, workflowRef, scope,
 * source } records. IDs are decimal strings. For repository sources, `source` contains only
 * { role: 'repository' }. For environment sources it contains { role: 'environment',
 * environmentId, environmentName }, plus `protected: true` in the attestation.
 *
 * Supply only allowlisted dispatch fields in `githubMetadata`. The caller must obtain the source
 * attestation out of band for this invocation's exact source selection: it proves where every
 * selected source resolves, not merely which environment the job references. Reject inherited
 * organization sources and same-name fallbacks at that boundary. Job inputs, secret values and
 * Actions contexts cannot establish provenance. This checks attempt one, not uniqueness across
 * dispatches, and grants no write authority.
 */
export function admitCiCopy(input) {
  try {
    const expected = ownData(input, 'expected');
    const repositoryId = ownData(expected, 'repositoryId');
    const sha = ownData(expected, 'sha');
    const workflowRef = ownData(expected, 'workflowRef');
    if (
      !isDecimalId(repositoryId) ||
      typeof sha !== 'string' ||
      !SHA.test(sha) ||
      typeof workflowRef !== 'string' ||
      !WORKFLOW_REF.test(workflowRef)
    ) {
      return { outcome: 'invalid_approval' };
    }

    const source = ownData(expected, 'source');
    const role = ownData(source, 'role');
    let service;
    let environmentId;
    let environmentName;
    if (role === 'repository' && hasShape(source, 1)) {
      service = `repo-${repositoryId}-repo`;
    } else if (role === 'environment' && hasShape(source, 3)) {
      environmentId = ownData(source, 'environmentId');
      environmentName = ownData(source, 'environmentName');
      if (
        !isDecimalId(environmentId) ||
        typeof environmentName !== 'string' ||
        environmentName === '' ||
        environmentName.trim() !== environmentName ||
        /\p{Cc}/u.test(environmentName)
      ) {
        return { outcome: 'invalid_approval' };
      }
      service = `repo-${repositoryId}-env-${environmentId}`;
    } else {
      return { outcome: 'invalid_approval' };
    }

    const scope = ownData(expected, 'scope');
    const environment = ownData(scope, 'environment');
    if (
      (environment !== 'production' && environment !== 'staging') ||
      !matchesScope(scope, service, environment)
    ) {
      return { outcome: 'invalid_approval' };
    }

    const github = ownData(input, 'githubMetadata');
    if (
      ownData(github, 'GITHUB_REPOSITORY_ID') !== repositoryId ||
      ownData(github, 'GITHUB_SHA') !== sha ||
      ownData(github, 'GITHUB_WORKFLOW_REF') !== workflowRef ||
      ownData(github, 'GITHUB_EVENT_NAME') !== 'workflow_dispatch' ||
      ownData(github, 'GITHUB_REF') !== 'refs/heads/main' ||
      ownData(github, 'GITHUB_RUN_ATTEMPT') !== '1'
    ) {
      return { outcome: 'metadata_mismatch' };
    }

    const attestation = ownData(input, 'sourceAttestation');
    const origin = ownData(attestation, 'source');
    if (
      ownData(attestation, 'repositoryId') !== repositoryId ||
      ownData(attestation, 'sha') !== sha ||
      ownData(attestation, 'workflowRef') !== workflowRef ||
      ownData(origin, 'role') !== role ||
      (role === 'repository'
        ? !hasShape(origin, 1)
        : !hasShape(origin, 4) ||
          ownData(origin, 'environmentId') !== environmentId ||
          ownData(origin, 'environmentName') !== environmentName ||
          ownData(origin, 'protected') !== true)
    ) {
      return { outcome: 'unverified_source' };
    }
    if (!matchesScope(ownData(attestation, 'scope'), service, environment)) {
      return { outcome: 'scope_mismatch' };
    }
    return { outcome: 'admitted', scope: { runtime: 'ci', service, environment } };
  } catch {
    return { outcome: 'invalid_input' };
  }
}
