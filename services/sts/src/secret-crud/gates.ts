import {
  isMintingFolder,
  type SecretChangeOperation,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';
import type { ManagerEntry } from '../infisical/client';
import { effectivePolicy, type Policy } from '../policy/schema';

/**
 * The automated production safety gates (Step 14, S5), run in STS against the live compiled
 * policies. Pure functions over the effective production policies so tests need no Worker.
 */

export type GateResult = { ok: true } | { ok: false; reason: SecretCrudRefusalReason };

const OK: GateResult = { ok: true };

export function productionPolicies(policies: readonly Policy[]): Policy[] {
  return policies
    .filter(policy => policy.environments.includes('production'))
    .map(policy => effectivePolicy(policy, 'production'));
}

function folderWorkload(folder: string): string | null {
  const match = /^\/(?:workloads|ci)\/([a-z0-9][a-z0-9-]*)$/.exec(folder);
  return match === null ? null : match[1];
}

/** Whether `policy` declares `key` as a granted secret name or an approved alias name/target. */
function declares(policy: Policy, key: string): boolean {
  if (policy.secrets.includes(key)) return true;
  const aliases = policy.aliases ?? {};
  return Object.hasOwn(aliases, key) || Object.values(aliases).includes(key);
}

/**
 * Effective-production-policy gate for Create/Update: the key must already be declared in the
 * compiled production policy of the folder's canonical owner (`/workloads/<w>`, `/ci/<w>`), or
 * by any production policy for `/shared`. Undeclared keys are refused — declaring a new secret
 * stays a reviewed policy change. `/ci/minting` is hard-blocked before anything else.
 */
export function checkProductionWriteTarget(
  policies: readonly Policy[],
  folder: string,
  key: string
): GateResult {
  if (isMintingFolder(folder)) return { ok: false, reason: 'minting_folder_blocked' };
  const effective = productionPolicies(policies);
  if (folder === '/shared') {
    return effective.some(policy => declares(policy, key))
      ? OK
      : { ok: false, reason: 'undeclared_in_production_policy' };
  }
  const workload = folderWorkload(folder);
  if (workload === null) return { ok: false, reason: 'folder_not_canonical_owner' };
  const owner = effective.find(policy => policy.workload === workload);
  if (owner === undefined) return { ok: false, reason: 'folder_not_canonical_owner' };
  return declares(owner, key) ? OK : { ok: false, reason: 'undeclared_in_production_policy' };
}

/**
 * Delete gate, policy half: zero references across every effective production policy — granted
 * names of the owning workload, any grant of the name for `/shared`, and alias names/targets.
 */
export function checkZeroPolicyRefs(
  policies: readonly Policy[],
  folder: string,
  key: string
): GateResult {
  if (isMintingFolder(folder)) return { ok: false, reason: 'minting_folder_blocked' };
  const effective = productionPolicies(policies);
  const workload = folderWorkload(folder);
  for (const policy of effective) {
    const aliases = policy.aliases ?? {};
    if (Object.values(aliases).includes(key) && folder === '/shared') {
      return { ok: false, reason: 'still_referenced_in_policy' };
    }
    if (folder === '/shared') {
      if (policy.secrets.includes(key)) {
        return { ok: false, reason: 'still_referenced_in_policy' };
      }
    } else if (policy.workload === workload) {
      if (policy.secrets.includes(key) || Object.hasOwn(aliases, key)) {
        return { ok: false, reason: 'still_referenced_in_policy' };
      }
    }
  }
  return OK;
}

/** Delete gate, Infisical half: no other secret value references this key via `${...}` syntax. */
export function referencedByInfisicalValue(
  entries: readonly ManagerEntry[],
  folder: string,
  key: string
): boolean {
  const needles = [`\${${key}}`, `\${${folder}/${key}}`];
  return entries.some(
    entry =>
      !(entry.path === folder && entry.name === key) &&
      needles.some(needle => entry.value.includes(needle))
  );
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * In-memory blind-hash dedup: the SHA-256 of the candidate value against every `/shared`
 * value's SHA-256, all inside this call. Returns the `/shared` key it duplicates, or null.
 * The candidate value itself is never stored, logged or returned.
 */
export async function duplicateOfShared(
  entries: readonly ManagerEntry[],
  candidateValue: string
): Promise<string | null> {
  const candidateHash = await sha256Hex(candidateValue);
  for (const entry of entries) {
    if (entry.path !== '/shared') continue;
    if ((await sha256Hex(entry.value)) === candidateHash) return entry.name;
  }
  return null;
}

export function gateForOperation(
  policies: readonly Policy[],
  operation: SecretChangeOperation,
  folder: string,
  key: string
): GateResult {
  return operation === 'delete'
    ? checkZeroPolicyRefs(policies, folder, key)
    : checkProductionWriteTarget(policies, folder, key);
}
