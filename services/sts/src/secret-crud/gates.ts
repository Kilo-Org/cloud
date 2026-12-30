import {
  SHARED_SECRET_FOLDER_PATH,
  isMintingFolder,
  type SecretChangeOperation,
  type SecretCrudRefusalReason,
} from '@kilocode/sts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { ManagerEntry } from '../infisical/client';
import { hasSecretReferenceSyntax } from '../infisical/reference';
import {
  bundleFolder,
  INFRA_DRIFT_OVERLAP,
  SHARED_FOLDER_PATH,
  type Policy,
} from '../policy/schema';

/**
 * The automated production safety gates (Step 14, S5), run in STS against the live compiled
 * policies. Pure functions over the effective production policies so tests need no Worker:
 * every `policies` argument is already `PolicyIndex.forEnvironment('production')`.
 * A policy that reads another workload's folder can authorize rotation of its declared keys
 * in the mapped folder, while the canonical owner policy remains required for own-folder writes.
 * Every reader still counts when checking references before deletion.
 */

export type GateResult = { ok: true } | { ok: false; reason: SecretCrudRefusalReason };

const OK: GateResult = { ok: true };

/** The reserved shared group folder: it has no owning workload, so no automated mutation may target it. */
export function isReservedSharedFolder(folder: string): boolean {
  return folder === SHARED_FOLDER_PATH;
}

/**
 * Whether `policy` references `key` in `/shared`: an approved alias TARGET, or an unaliased
 * granted secret name (never an own-folder alias NAME, which resolves to its alias target rather
 * than `/shared/<aliasName>`).
 */
function declaresShared(policy: Policy, key: string): boolean {
  const aliases = policy.aliases ?? {};
  if (Object.values(aliases).includes(key)) return true;
  if (Object.hasOwn(aliases, key)) return false;
  return policy.secrets.includes(key);
}

/** The one production policy whose own folder is exactly `folder`, or undefined. */
function folderOwner(policies: readonly Policy[], folder: string): Policy | undefined {
  return policies.find(policy => {
    const { root, path } = bundleFolder(policy);
    return path === folder && folder === `${root}/${policy.workload}`;
  });
}

/**
 * Effective-production-policy gate for Create/Update: the key must already be declared in a
 * compiled production policy that reads this folder — the folder's canonical owner, or an overlap
 * reader the owner folder maps to (see `bundleFolder`) — or by a production policy that permits
 * the key in `/shared`. Undeclared keys are refused — declaring a new secret stays a reviewed
 * policy change. `/ci/minting` is hard-blocked before anything else.
 */
export function checkProductionWriteTarget(
  policies: readonly Policy[],
  folder: string,
  key: string
): GateResult {
  if (isReservedSharedFolder(folder)) return { ok: false, reason: 'folder_not_canonical_owner' };
  if (isMintingFolder(folder)) return { ok: false, reason: 'minting_folder_blocked' };
  if (folder === SHARED_SECRET_FOLDER_PATH) {
    return policies.some(
      policy => declaresShared(policy, key) && !policy.localOnlySecrets?.includes(key)
    )
      ? OK
      : { ok: false, reason: 'undeclared_in_production_policy' };
  }
  const owner = folderOwner(policies, folder);
  if (owner === undefined) return { ok: false, reason: 'folder_not_canonical_owner' };
  // Own-folder keys are the grants and alias NAMES of every policy whose bundle folder is this
  // folder: the canonical owner, plus an overlap reader mapped onto it (the infra private drift
  // reader keeps the bouncer provider keys rotatable after the owner stopped declaring them).
  // An alias target names a `/shared` canonical key, never a secret granted in this folder
  // (as in checkZeroPolicyRefs).
  const ownKey = policies.some(
    policy =>
      bundleFolder(policy).path === folder &&
      (policy.secrets.includes(key) || Object.hasOwn(policy.aliases ?? {}, key))
  );
  return ownKey ? OK : { ok: false, reason: 'undeclared_in_production_policy' };
}

/**
 * Delete gate, policy half: zero references across every effective production policy — for
 * `/shared`, any grant or alias target naming the key; for an own folder, all readers'
 * grants and alias names.
 */
export function checkZeroPolicyRefs(
  policies: readonly Policy[],
  folder: string,
  key: string
): GateResult {
  if (isMintingFolder(folder)) return { ok: false, reason: 'minting_folder_blocked' };
  // The reserved group folder has no owning workload, so its reader set is every opted-in
  // policy: zero references can never be proven, with or without a current member policy.
  if (isReservedSharedFolder(folder)) return { ok: false, reason: 'still_referenced_in_policy' };
  if (folder === SHARED_SECRET_FOLDER_PATH) {
    return policies.some(policy => declaresShared(policy, key))
      ? { ok: false, reason: 'still_referenced_in_policy' }
      : OK;
  }
  return policies.some(
    policy =>
      bundleFolder(policy).path === folder &&
      (policy.secrets.includes(key) || Object.hasOwn(policy.aliases ?? {}, key))
  )
    ? { ok: false, reason: 'still_referenced_in_policy' }
    : OK;
}

/**
 * Whether one stored secret value references the delete target in any form the bundle
 * resolver or Infisical itself expands. The env-qualified form
 * `${<targetEnv>.<folder>.<key>}` counts from an entry in ANY environment (a cross-env
 * reference into the target); the folder segments are normalized the way Infisical's
 * `path.posix.join` normalizes them, so `${production..shared.KEY}` and
 * `${production.workloads..web.KEY}` name `/shared` and `/workloads/web`. The bare forms
 * (`${<key>}`, `${<folder>/<key>}`, `${<folder>.<key>}`, with or without the folder's leading
 * slash) name no environment, so they count when the entry sits in the target environment; with
 * `relativeToTargetFolder` they also count in any environment, for a folder the delete scan
 * proved imports the target folder. Any mention counts: deletion must be safe even where a
 * reference would currently be refused at serve time.
 */
export function valueReferencesSecret(params: {
  entryEnvironmentSlug: string;
  entry: ManagerEntry;
  targetEnvironmentSlug: string;
  targetFolder: string;
  targetKey: string;
  relativeToTargetFolder?: boolean;
}): boolean {
  const {
    entryEnvironmentSlug,
    entry,
    targetEnvironmentSlug,
    targetFolder,
    targetKey,
    relativeToTargetFolder = false,
  } = params;
  if (
    entryEnvironmentSlug === targetEnvironmentSlug &&
    entry.path === targetFolder &&
    entry.name === targetKey
  ) {
    return false;
  }
  if (!hasSecretReferenceSyntax(entry.value)) return false;
  const bareFormsCount = entryEnvironmentSlug === targetEnvironmentSlug || relativeToTargetFolder;
  const targetFolderSegments = targetFolder.split(/[./]/).filter(Boolean).join('/');
  // `[^{}]*` never spans a `${`, so an unclosed earlier reference cannot swallow a later
  // valid one.
  for (const match of entry.value.matchAll(/\$\{([^{}]*)\}/g)) {
    const token = match[1];
    if (bareFormsCount) {
      const segments = token.split(/[./\\]/);
      const bareFolder = segments.slice(0, -1).filter(Boolean).join('/');
      if (
        segments.at(-1) === targetKey &&
        (bareFolder === '' || bareFolder === targetFolderSegments)
      ) {
        return true;
      }
    }
    if (!token.startsWith(`${targetEnvironmentSlug}.`)) continue;
    const rawSegments = token.slice(targetEnvironmentSlug.length + 1).split('.');
    // The key is the token's LAST raw segment, read before empty segments are dropped: a
    // trailing dot names an empty key, not the target.
    const referencedKey = rawSegments[rawSegments.length - 1];
    if (referencedKey === undefined || referencedKey.length === 0) continue;
    // Segments come from a split on `.`, so none holds `.` (no `..` can reach here). A segment
    // with a backslash or an outer slash has no resolution this check can trust: it counts,
    // conservatively, as a reference to the target key whatever folder it seems to name.
    const folderParts: string[] = [];
    for (const rawSeg of rawSegments.slice(0, -1)) {
      if (rawSeg.length === 0) continue;
      if (rawSeg.includes('\\') || rawSeg.startsWith('/') || rawSeg.endsWith('/')) {
        if (referencedKey === targetKey) return true;
      }
      for (const piece of rawSeg.split('/')) {
        if (piece.length > 0) folderParts.push(piece);
      }
    }
    if (folderParts.length === 0) continue;
    const referencedFolder = `/${folderParts.join('/')}`;
    if (referencedKey === targetKey && referencedFolder === targetFolder) return true;
  }
  return false;
}

/**
 * Production write-value validation: CRUD writes are literals only. A value containing
 * `${` is refused outright (`reference_not_allowed`) — CRUD never creates a new
 * Infisical reference, so no write can ever introduce a cross-key dependency a delete
 * scan would have to race. (Pre-existing references in Infisical still resolve at bundle
 * time and are still checked by the delete scan; rotating a shared secret is a plain
 * write to `/shared`.) A plain value for a local-only alias key is also refused: the
 * resolver serves that name only from its approved reference, so a plain string would
 * silently change what the workload receives.
 */
/**
 * The local-only alias half of the literal-write gate, value-free so a claim-time check
 * (which never sees the value) can enforce it too: a literal write to a local-only alias
 * key is refused, because the resolver serves that name only from its approved reference
 * and a plain string would silently change what the workload receives.
 */
export function checkLiteralWriteTarget(
  policies: readonly Policy[],
  folder: string,
  key: string
): GateResult {
  // Every policy whose bundle folder resolves to this folder counts, not only the canonical
  // owner: an overlap reader mapped onto the folder (see `bundleFolder`) may declare a
  // local-only alias the owner no longer declares, and a literal write to that name must
  // refuse exactly as it would for the owner.
  const refused = policies.some(
    policy =>
      bundleFolder(policy).path === folder &&
      policy.localOnlySecrets?.includes(key) === true &&
      (policy.aliases ?? {})[key] !== undefined
  );
  return refused ? { ok: false, reason: 'invalid_reference_value' } : OK;
}

export function checkProductionValue(
  policies: readonly Policy[],
  params: { folder: string; key: string; value: string }
): GateResult {
  if (params.value.includes('${')) return { ok: false, reason: 'reference_not_allowed' };
  return checkLiteralWriteTarget(policies, params.folder, params.key);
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
    if (entry.path !== SHARED_SECRET_FOLDER_PATH) continue;
    if ((await sha256Hex(entry.value)) === candidateHash) return entry.name;
  }
  return null;
}

/**
 * Every workload whose BundleDO delivery tail a delete of `(folder, key)` must prove
 * quiet. The canonical owner is ALWAYS included for an own-folder target, even after its
 * policy stopped declaring the key — yesterday's bundles are exactly what the tail must
 * cover. For `/shared`, every effective production workload plus every historically
 * filled workload (policies since removed), so a removed policy's tail is never skipped.
 */
export function readerWorkloads(
  policies: readonly Policy[],
  folder: string,
  historicalWorkloads: readonly string[] = []
): string[] {
  if (folder === SHARED_SECRET_FOLDER_PATH) {
    return [...new Set([...policies.map(policy => policy.workload), ...historicalWorkloads])];
  }
  const owner = folder.split('/').filter(Boolean)[1];
  if (owner === undefined) return [];
  const readers = new Set([owner]);
  if (folder === `/ci/${INFRA_DRIFT_OVERLAP.owner}`) readers.add(INFRA_DRIFT_OVERLAP.reader);
  for (const policy of policies) {
    if (bundleFolder(policy).path === folder) readers.add(policy.workload);
  }
  return [...readers];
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
