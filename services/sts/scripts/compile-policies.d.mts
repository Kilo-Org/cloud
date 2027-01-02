/**
 * Pure helpers shared with the policy parity tests. The CLI entry point writes the generated
 * policy and worker secret artifacts when run directly.
 */
export const WORKER_SECRET_POLICY_WORKLOADS: readonly string[];

export interface WorkerSecretPolicyGrants {
  readonly baseSecrets: readonly string[];
  readonly productionSecrets: readonly string[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly localOnlySecrets: readonly string[];
}

export function deriveWorkerSecretPolicyGrants(
  policyDocuments: Readonly<Record<string, unknown>>
): Readonly<Record<string, WorkerSecretPolicyGrants>>;

export interface AppPolicyGrants {
  readonly webProductionSecretNames: readonly string[];
  readonly bouncerScopes: Readonly<Record<string, readonly string[]>>;
}

export function deriveAppPolicyGrants(
  policyDocuments: Readonly<Record<string, unknown>>
): AppPolicyGrants;

export function renderWorkerSecretsModule(
  grants: Readonly<Record<string, WorkerSecretPolicyGrants>>,
  appGrants: AppPolicyGrants
): string;
