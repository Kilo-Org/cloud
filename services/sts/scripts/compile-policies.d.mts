/**
 * Pure helpers shared with the policy parity tests. The CLI entry point writes the generated
 * policy, worker secret, and app policy grant artifacts when run directly.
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

export function renderWorkerSecretsModule(
  grants: Readonly<Record<string, WorkerSecretPolicyGrants>>
): string;

export interface BouncerAppScopeGrants {
  readonly 'kilocode-app': readonly string[];
  readonly 'kilocode-ai-gateway': readonly string[];
}

export interface AppPolicyGrants {
  readonly webProductionSecrets: readonly string[];
  readonly bouncerAppScopes: BouncerAppScopeGrants;
}

export function deriveAppPolicyGrants(
  policyDocuments: Readonly<Record<string, unknown>>
): AppPolicyGrants;

export function renderAppPolicyGrantsModule(grants: AppPolicyGrants): string;
