import compiledPolicies from './compiled.generated.json';
import { loadPolicyDocuments, type PolicyIndex } from './load';

export const POLICY_FILES = Object.keys(compiledPolicies);

let loaded: PolicyIndex | null = null;

function load(): PolicyIndex {
  loaded ??= loadPolicyDocuments(compiledPolicies as Record<string, unknown>);
  return loaded;
}

/**
 * Parsed and validated on first use, once per isolate, so a route that reads no policy (the key
 * sets) never parses YAML. An invalid policy file fails every call that reads one; the deploy
 * refuses such a file before upload (`predeploy` in package.json runs
 * test/repo/policy-files.test.ts).
 */
export const policyIndex: PolicyIndex = {
  all: () => load().all(),
  forEnvironment: environment => load().forEnvironment(environment),
  has: workload => load().has(workload),
  get: (environment, workload) => load().get(environment, workload),
  snapshot: environment => load().snapshot(environment),
  aliasApprovals: environment => load().aliasApprovals(environment),
  hash: environment => load().hash(environment),
  workloadHash: (environment, workload) => load().workloadHash(environment, workload),
};
