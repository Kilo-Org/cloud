import { NETWORK_SECRET_LIMITS } from '@kilocode/worker-utils/network-secrets';
import type { NetworkSecretBatchResolution } from './contract.js';

export type NetworkSecretBatchPlan = {
  /** Distinct aliases in first-presented order. */
  credentials: string[];
  /** Original positions for each distinct alias, aligned with `credentials`. */
  sources: number[][];
};

/**
 * Deduplicates aliases and bounds a batch to the per-request maximum before matching or opening
 * any envelope. Returns null when the distinct aliases exceed the limit.
 */
export function planNetworkSecretBatch(
  credentials: readonly string[]
): NetworkSecretBatchPlan | null {
  const positions = new Map<string, number>();
  const unique: string[] = [];
  const sources: number[][] = [];
  for (const [index, credential] of credentials.entries()) {
    const existing = positions.get(credential);
    if (existing !== undefined) {
      sources[existing]?.push(index);
      continue;
    }
    if (unique.length >= NETWORK_SECRET_LIMITS.MAX_SECRETS) return null;
    positions.set(credential, unique.length);
    unique.push(credential);
    sources.push([index]);
  }
  return { credentials: unique, sources };
}

export function batchFailureOutcomes(length: number): NetworkSecretBatchResolution[] {
  return Array.from({ length }, () => ({ ok: false, retryable: false }));
}

export type NetworkSecretBatchState = {
  plan: NetworkSecretBatchPlan;
  credentials: readonly string[];
  outcomes: (NetworkSecretBatchResolution | undefined)[];
};

/**
 * Plans one boundary batch and allocates its aligned outcome slots. Returns failure outcomes
 * directly when the distinct aliases exceed the per-request maximum.
 */
export function beginNetworkSecretBatch(
  credentials: readonly string[]
): NetworkSecretBatchState | NetworkSecretBatchResolution[] {
  const plan = planNetworkSecretBatch(credentials);
  if (plan === null) return batchFailureOutcomes(credentials.length);
  return {
    plan,
    credentials: plan.credentials,
    outcomes: new Array<NetworkSecretBatchResolution | undefined>(plan.credentials.length),
  };
}

/** Expands deduplicated outcomes back to every presented position. */
export function expandNetworkSecretBatchOutcomes(
  sources: readonly (readonly number[])[],
  outcomes: readonly NetworkSecretBatchResolution[],
  length: number
): NetworkSecretBatchResolution[] {
  const expanded = new Array<NetworkSecretBatchResolution | undefined>(length);
  for (const [position, indexes] of sources.entries()) {
    const outcome = outcomes[position] ?? { ok: false, retryable: false };
    for (const index of indexes) expanded[index] = outcome;
  }
  return expanded as NetworkSecretBatchResolution[];
}
