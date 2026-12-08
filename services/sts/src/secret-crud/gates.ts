import {
  SecretNameSchema,
  isMintingFolder,
  type SecretChangeOperation,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';
import type { ManagerEntry } from '../infisical/client';
import { bundleFolder, effectivePolicy, type Policy } from '../policy/schema';

/**
 * The automated production safety gates (Step 14, S5), run in STS against the live compiled
 * policies. Pure functions over the effective production policies so tests need no Worker.
 * Folder ownership is the resolver's own rule: a policy's secrets live exactly at
 * `bundleFolder(policy).path` (`/ci/<w>` for GitHub policies, `/workloads/<w>` otherwise);
 * the two roots are never interchangeable.
 */

export type GateResult = { ok: true } | { ok: false; reason: SecretCrudRefusalReason };

const OK: GateResult = { ok: true };

export function productionPolicies(policies: readonly Policy[]): Policy[] {
  return policies
    .filter(policy => policy.environments.includes('production'))
    .map(policy => effectivePolicy(policy, 'production'));
}

/** Whether `policy` declares `key` as a granted secret name or an approved alias name/target. */
function declares(policy: Policy, key: string): boolean {
  if (policy.secrets.includes(key)) return true;
  const aliases = policy.aliases ?? {};
  return Object.hasOwn(aliases, key) || Object.values(aliases).includes(key);
}

/** The one production policy whose own folder is exactly `folder`, or undefined. */
function folderOwner(policies: readonly Policy[], folder: string): Policy | undefined {
  return policies.find(policy => bundleFolder(policy).path === folder);
}

/**
 * Effective-production-policy gate for Create/Update: the key must already be declared in the
 * compiled production policy of the folder's canonical owner, or by any production policy for
 * `/shared`. Undeclared keys are refused — declaring a new secret stays a reviewed policy
 * change. `/ci/minting` is hard-blocked before anything else.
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
  const owner = folderOwner(effective, folder);
  if (owner === undefined) return { ok: false, reason: 'folder_not_canonical_owner' };
  return declares(owner, key) ? OK : { ok: false, reason: 'undeclared_in_production_policy' };
}

/**
 * Delete gate, policy half: zero references across every effective production policy — for
 * `/shared`, any grant or alias target naming the key; for an own folder, that owner's
 * grants and alias names.
 */
export function checkZeroPolicyRefs(
  policies: readonly Policy[],
  folder: string,
  key: string
): GateResult {
  if (isMintingFolder(folder)) return { ok: false, reason: 'minting_folder_blocked' };
  const effective = productionPolicies(policies);
  if (folder === '/shared') {
    return effective.some(policy => declares(policy, key))
      ? { ok: false, reason: 'still_referenced_in_policy' }
      : OK;
  }
  const owner = folderOwner(effective, folder);
  if (owner === undefined) return OK;
  const aliases = owner.aliases ?? {};
  return owner.secrets.includes(key) || Object.hasOwn(aliases, key)
    ? { ok: false, reason: 'still_referenced_in_policy' }
    : OK;
}

/**
 * Delete gate, Infisical half: no other secret value references this key in any form the
 * bundle resolver or Infisical itself expands — the resolver's whole-value
 * `${<envSlug>.shared.KEY}` form, plus bare `${KEY}` and path forms. Any mention counts:
 * deletion must be safe even where a reference would currently be refused at serve time.
 */
export function referencedByInfisicalValue(
  entries: readonly ManagerEntry[],
  folder: string,
  key: string,
  environmentSlug: string
): boolean {
  const slashNeedles = [`\${${key}}`, `\${${folder}/${key}}`, `\${${folder}.${key}}`];
  for (const entry of entries) {
    if (entry.path === folder && entry.name === key) continue;
    if (!entry.value.includes('${')) continue;
    if (slashNeedles.some(needle => entry.value.includes(needle))) return true;
    for (const match of entry.value.matchAll(/\$\{([^}]*)\}/g)) {
      const token = match[1];
      if (token === key) return true;
      if (!token.startsWith(`${environmentSlug}.`)) continue;
      const segments = token.slice(environmentSlug.length + 1).split('.');
      if (segments.length < 2) continue;
      const referencedKey = segments[segments.length - 1];
      const referencedFolder = `/${segments.slice(0, -1).join('/')}`;
      if (referencedKey === key && referencedFolder === folder) return true;
    }
  }
  return false;
}

/**
 * Production write-value validation against the bundle resolver's reference rules
 * (`bundle/resolve.ts`): a plain value is always fine; a value containing `${` is served
 * only as the exact whole-value reference `${<envSlug>.shared.TARGET}` from a workload or
 * CI folder (never `/shared` itself), where TARGET is the alias the owning policy approves
 * for this key and a plain `/shared/TARGET` row exists. Anything else would be refused at
 * bundle serve time, so it is refused here before it can be committed.
 */
export function checkProductionValue(
  policies: readonly Policy[],
  sharedEntries: readonly ManagerEntry[],
  params: { folder: string; key: string; value: string; environmentSlug: string }
): GateResult {
  // The owner loads first: a local-only alias key refuses even a plain value (the resolver
  // serves it only as the approved reference), so rotating it to a plain string is refused.
  const owner =
    params.folder === '/shared'
      ? undefined
      : folderOwner(productionPolicies(policies), params.folder);
  const approvedAlias = owner === undefined ? undefined : (owner.aliases ?? {})[params.key];
  const localOnly = owner?.localOnlySecrets?.includes(params.key) === true;
  const invalid: GateResult = { ok: false, reason: 'invalid_reference_value' };
  if (!params.value.includes('${')) {
    return localOnly && approvedAlias !== undefined ? invalid : OK;
  }
  const prefix = `\${${params.environmentSlug}.shared.`;
  if (!params.value.startsWith(prefix) || !params.value.endsWith('}')) return invalid;
  if (params.folder === '/shared') return invalid;
  const parsed = SecretNameSchema.safeParse(params.value.slice(prefix.length, -1));
  if (!parsed.success) return invalid;
  const target = parsed.data;
  if (owner === undefined) return invalid;
  if (approvedAlias !== target) return invalid;
  const canonical = sharedEntries.some(
    entry => entry.path === '/shared' && entry.name === target && !entry.value.includes('${')
  );
  return canonical ? OK : invalid;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * In-memory blind-hash dedup: the SHA-256 of the candidate value against every `/shared`
 * value's SHA-256, all inside this call. Returns the `/shared` key it duplicates, or null.
 * Neither hash is stored, logged or returned.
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

/** Every workload whose effective production policy can read `(folder, key)` today. */
export function readerWorkloads(
  policies: readonly Policy[],
  folder: string,
  key: string
): string[] {
  const effective = productionPolicies(policies);
  if (folder === '/shared') return effective.map(policy => policy.workload);
  const owner = folderOwner(effective, folder);
  if (owner !== undefined) return declares(owner, key) ? [owner.workload] : [];
  // No current owner: the folder segment is still the only workload that could have read it.
  const segment = folder.split('/').filter(Boolean)[1];
  return segment === undefined ? [] : [segment];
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
