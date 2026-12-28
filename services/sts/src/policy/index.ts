import compiledPolicies from './compiled.generated.json';
import { loadPolicyDocuments, type PolicyIndex } from './load';

export const POLICY_FILES = Object.keys(compiledPolicies);

let loaded: PolicyIndex | null = null;

function load(): PolicyIndex {
  loaded ??= loadPolicyDocuments(compiledPolicies as Record<string, unknown>, { lazy: true });
  return loaded;
}

/**
 * Parsed and validated on first use, once per isolate — lazily, so a cold isolate parses
 * only the policy it serves: `get`/`has`/`byIssuer` validate just that workload's file
 * (or, for `byIssuer`, the files naming that issuer), and only a call that reads every
 * policy (`all`, `snapshot`, `hash`, …) validates the rest. An invalid policy file fails
 * every call that reads it; the deploy refuses such a file before upload (`predeploy`
 * in package.json runs test/repo/policy-files.test.ts, which loads every file eagerly).
 */
export const policyIndex: PolicyIndex = {
  all: () => load().all(),
  forEnvironment: environment => load().forEnvironment(environment),
  byIssuer: issuer => load().byIssuer(issuer),
  hasIssuer: issuer => load().hasIssuer(issuer),
  byIssuerClaims: (issuer, claims) => load().byIssuerClaims(issuer, claims),
  matchedGithubRepository: (repositoryOwnerId, repositoryId) =>
    load().matchedGithubRepository(repositoryOwnerId, repositoryId),
  has: workload => load().has(workload),
  get: (environment, workload) => load().get(environment, workload),
  snapshot: environment => load().snapshot(environment),
  aliasApprovals: environment => load().aliasApprovals(environment),
  hash: environment => load().hash(environment),
  workloadHash: (environment, workload) => load().workloadHash(environment, workload),
};
