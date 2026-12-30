import { expect } from 'vitest';
import { parsePolicySources } from '../../src/policy/load';
import { PolicySchema, type Policy } from '../../src/policy/schema';
import { shippedPolicySources } from './repo';

/** No policy secret may carry an environment suffix (src/policy/schema.ts): the folder picks it. */
export const ENVIRONMENT_SUFFIX = /_(PROD|PRODUCTION|STAGING|DEV|DEVELOPMENT)$/;

export function shippedPolicies(): Map<string, Policy> {
  return new Map(
    Object.values(parsePolicySources(shippedPolicySources())).map(document => {
      const policy = PolicySchema.parse(document);
      return [policy.workload, policy] as const;
    })
  );
}

export function shippedPolicy(
  workload: string,
  policies: ReadonlyMap<string, Policy> = shippedPolicies()
): Policy {
  const policy = policies.get(workload);
  if (policy === undefined) throw new Error(`no shipped policy for ${workload}`);
  return policy;
}

export function assertCanonicalPolicyNames(
  workload: string,
  policy: Policy,
  names: readonly string[]
): void {
  expect([...policy.secrets].sort(), workload).toEqual([...names].sort());
  for (const name of names) {
    expect(name, `${workload}: ${name}`).toMatch(/^[A-Z][A-Z0-9_]*$/);
    expect(name, `${workload}: ${name}`).not.toMatch(ENVIRONMENT_SUFFIX);
  }
}

export function bindingCandidates(
  policy: Policy,
  storeEntries: readonly { binding: string }[]
): string[] {
  // The binding a reader looks up is either a Secrets Store binding in this manifest or a plain
  // Worker secret; both kinds appear among the policy names, so this candidate set covers it.
  return [...new Set([...policy.secrets, ...storeEntries.map(entry => entry.binding)])];
}

/** The one binding a read answers from; every other candidate makes the read fail closed. */
export async function findServingBinding<N extends string>(
  workload: string,
  candidates: readonly string[],
  name: N,
  read: (env: Record<string, string>, name: N) => Promise<string>
): Promise<string> {
  const sentinelFor = (candidate: string) => `sentinel:${candidate}`;
  const serving: string[] = [];
  for (const candidate of candidates) {
    const value = await read({ [candidate]: sentinelFor(candidate) }, name).then(
      answer => answer,
      () => undefined
    );
    if (value === sentinelFor(candidate)) serving.push(candidate);
  }
  expect(serving, `${workload}: ${name}`).toHaveLength(1);
  const binding = serving.at(0);
  if (binding === undefined) throw new Error(`no binding serves ${workload}: ${name}`);
  return binding;
}

type CopierRow = {
  oldBinding: string;
  policyEntry: string;
};

/** One-to-one bindings, every production store binding covered, and every row granted. */
export function assertUniqueBindingRows(
  workload: string,
  rows: readonly CopierRow[],
  policy: Policy,
  storeEntries: readonly { binding: string }[]
): void {
  expect(new Set(rows.map(row => row.oldBinding)).size, workload).toBe(rows.length);
  for (const entry of storeEntries) {
    expect(
      rows.map(row => row.oldBinding),
      `${workload}: ${entry.binding}`
    ).toContain(entry.binding);
  }
  for (const row of rows) {
    expect(policy.secrets, `${workload}: ${row.oldBinding}`).toContain(row.policyEntry);
  }
}
