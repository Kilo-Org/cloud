import { SecretNameSchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { RETAINED_LAST_GOOD_MAX_MS } from '../constants';
import type { ManagerEntry } from '../infisical/client';
import { SHARED_FOLDER_PATH, type SecretAliases } from '../policy/schema';
import type { BundleSecrets, RetainedSinceMap } from '../types';

export type RefusedReference = { path: string; name: string; version: number };

type ReferenceRow = RefusedReference & { target: string | null };
type ServedEntry = ManagerEntry & { sharedTarget?: string };

export type FolderCopy = {
  entries: ServedEntry[];
  refused: RefusedReference[];
  /** Absent on older copies: re-read unconditionally, since they discarded reference syntax. */
  references?: ReferenceRow[];
};

/** One served row of a folder copy, as sealed in a snapshot or its sidecar. */
export const ServedEntrySchema = z.strictObject({
  path: z.string(),
  name: z.string(),
  id: z.string(),
  version: z.number().int().nonnegative(),
  value: z.string(),
  sharedTarget: SecretNameSchema.optional(),
});

/** One reference row of a folder copy, with the `/shared` target it names (null: none valid). */
export const ReferenceRowSchema = z.strictObject({
  path: z.string(),
  name: z.string(),
  version: z.number().int().nonnegative(),
  target: SecretNameSchema.nullable(),
});

export const FolderCopySchema: z.ZodType<FolderCopy> = z.strictObject({
  entries: z.array(ServedEntrySchema),
  refused: z.array(
    z.strictObject({ path: z.string(), name: z.string(), version: z.number().int().nonnegative() })
  ),
  references: z.array(ReferenceRowSchema).optional(),
});

/** Only a whole-value reference into this environment's root `/shared` may resolve (design 4.2). */
const REFERENCE_PREFIX = '${';

export type SecretEligibilityCandidate = {
  value: string;
  source?: 'own' | 'shared' | 'group';
  sharedTarget?: string;
  aliasTarget?: string;
};

export type SecretEligibilityRule = {
  localOnly?: boolean;
  approvedAlias?: string;
  groupAllowed?: boolean;
};

/**
 * The single eligibility rule for a secret against its policy: the resolver and stored-bundle
 * narrowing both use it so that a freshly resolved secret and the same secret projected onto a
 * later policy can never diverge.
 */
export function isSecretEligible(
  candidate: SecretEligibilityCandidate,
  rule: SecretEligibilityRule
): boolean {
  if (candidate.value.includes(REFERENCE_PREFIX)) return false;
  const { localOnly = false, approvedAlias: approved, groupAllowed = false } = rule;
  if (localOnly && (candidate.source !== 'own' || candidate.sharedTarget !== approved)) {
    return false;
  }
  if (approved !== undefined && candidate.source !== 'own') return false;
  if (candidate.source === 'group') {
    if (!groupAllowed) return false;
    if (candidate.sharedTarget !== undefined || candidate.aliasTarget !== undefined) return false;
  }
  if (candidate.aliasTarget !== undefined && candidate.aliasTarget !== approved) return false;
  if (candidate.sharedTarget !== undefined && candidate.sharedTarget !== approved) return false;
  return true;
}

function referenceTarget(entry: ManagerEntry, prefix: string): string | null {
  if (
    (entry.path !== '/workloads' &&
      !entry.path.startsWith('/workloads/') &&
      entry.path !== '/ci' &&
      !entry.path.startsWith('/ci/')) ||
    !entry.value.startsWith(prefix) ||
    !entry.value.endsWith('}')
  ) {
    return null;
  }
  const name = SecretNameSchema.safeParse(entry.value.slice(prefix.length, -1));
  return name.success ? name.data : null;
}

function entryKey(entry: { path: string; name: string }): string {
  return `${entry.path}\n${entry.name}`;
}

export function sharedReferenceTargets(shared: FolderCopy): Map<string, ManagerEntry> {
  const targets = new Map<string, ManagerEntry>();
  for (const entry of shared.entries) {
    if (entry.path === '/shared' && !entry.value.includes(REFERENCE_PREFIX)) {
      targets.set(entry.name, entry);
    }
  }
  // A last-good value can still serve its own name, but it is not a plain canonical row.
  for (const entry of shared.refused) {
    if (entry.path === '/shared') targets.delete(entry.name);
  }
  return targets;
}

/** On 304 the saved reference rows are resolved again; an unchanged copy need not be resealed. */
export function acceptFolderRead(
  read: ManagerEntry[] | FolderCopy,
  previous: FolderCopy | null,
  environmentSlug: string,
  targets: ReadonlyMap<string, ManagerEntry> | undefined,
  aliasesByPath: ReadonlyMap<string, SecretAliases>,
  /** Retention clock for a last-good row retained for the first time on this read. */
  nowMs: number = Date.now(),
  /**
   * Retention stamps from the previous copy, keyed by `path\nname`. They ride in a KV
   * sidecar beside the sealed copy, never on its entries, so a sealed snapshot stays
   * byte-compatible with a binary that predates retention tracking on rollback.
   */
  previousRetainedSince: RetainedSinceMap = {}
): {
  copy: FolderCopy;
  newlyRefused: Array<RefusedReference & { keptLastGood: boolean }>;
  /** Stamps for the rows this copy retains as last-good; a fresh canonical hit clears its key. */
  retainedSince: RetainedSinceMap;
} {
  let changed = false;
  let entries: ServedEntry[];
  let references: ReferenceRow[];
  if (Array.isArray(read)) {
    changed = true;
    entries = [];
    references = [];
    const prefix = `${REFERENCE_PREFIX}${environmentSlug}.shared.`;
    for (const entry of read) {
      if (entry.value.includes(REFERENCE_PREFIX)) {
        references.push({
          path: entry.path,
          name: entry.name,
          version: entry.version,
          // The reserved group folder never resolves references: its rows are plain or refused.
          target: entry.path === SHARED_FOLDER_PATH ? null : referenceTarget(entry, prefix),
        });
      } else {
        entries.push(entry);
      }
    }
  } else {
    references = read.references ?? [];
    if (references.length === 0) return { copy: read, newlyRefused: [], retainedSince: {} };
    const keys = new Set(references.map(entryKey));
    entries = read.entries.filter(entry => !keys.has(entryKey(entry)));
  }

  if (references.length === 0)
    return { copy: { entries, references, refused: [] }, newlyRefused: [], retainedSince: {} };

  const retainedSince: Record<string, number> = {};
  const previousEntries = new Map(previous?.entries.map(entry => [entryKey(entry), entry]));
  const previousRefused = new Map(previous?.refused.map(entry => [entryKey(entry), entry.version]));
  const refused: RefusedReference[] = [];
  const newlyRefused: Array<RefusedReference & { keptLastGood: boolean }> = [];
  for (const { target, ...reference } of references) {
    const key = entryKey(reference);
    const prior = previousEntries.get(key);
    const approved = aliasesByPath.get(reference.path)?.[reference.name];
    // The reserved group folder never resolves a reference and never retains the literal it
    // replaced, so its rows are plain or refused with no last-good carried on any read. Any
    // other row keeps the authorized last-good copy when its target is absent.
    const denied =
      reference.path === SHARED_FOLDER_PATH || (target !== null && target !== approved);
    const canonical = target !== null && !denied ? targets?.get(target) : undefined;
    const lastGood =
      !denied &&
      prior !== undefined &&
      !prior.value.includes(REFERENCE_PREFIX) &&
      (prior.sharedTarget === undefined || prior.sharedTarget === approved)
        ? prior
        : undefined;
    const wasRefused = previousRefused.get(key) === reference.version;
    if (canonical === undefined) {
      refused.push(reference);
      // A last-good retained past the cap is treated as absent: it is not pushed and its
      // stamp is omitted, so the next bundle serves the name missing. A row with no stamp
      // (first retention, or a copy sealed before tracking) never expires on this read.
      const previousStamp = previousRetainedSince[key];
      const effectiveLastGood =
        lastGood !== undefined &&
        previousStamp !== undefined &&
        nowMs - previousStamp > RETAINED_LAST_GOOD_MAX_MS
          ? undefined
          : lastGood;
      if (effectiveLastGood !== undefined) {
        // First retention stamps the sidecar entry; an already-retained row keeps its
        // original stamp, and a copy sealed before tracking (no sidecar entry) counts as
        // retained from this read, never as infinitely old. The entry itself is untouched,
        // so an unchanged copy keeps its identity and needs no reseal for the stamp.
        retainedSince[key] = previousStamp ?? nowMs;
        entries.push(effectiveLastGood);
        changed ||= effectiveLastGood !== prior;
      } else {
        changed ||= effectiveLastGood !== prior;
      }
      if (!wasRefused) {
        changed = true;
        newlyRefused.push({ ...reference, keptLastGood: effectiveLastGood !== undefined });
      }
    } else if (
      lastGood?.sharedTarget === canonical.name &&
      lastGood.id === canonical.id &&
      lastGood.version === canonical.version &&
      lastGood.value === canonical.value
    ) {
      // A fresh canonical hit: the retained row serves identical content, but retention is
      // over, so its sidecar stamp clears by its absence from the returned map.
      entries.push(lastGood);
      changed ||= wasRefused;
    } else {
      entries.push({
        path: reference.path,
        name: reference.name,
        value: canonical.value,
        id: canonical.id,
        version: canonical.version,
        sharedTarget: canonical.name,
      });
      changed = true;
    }
  }
  return {
    copy: !changed && !Array.isArray(read) ? read : { entries, references, refused },
    newlyRefused,
    retainedSince,
  };
}

/**
 * One folder path's rows by name: the served row, or null for a reference or refused row that
 * serves nothing; and each reference's required `/shared` target.
 */
type PathIndex = {
  entries: Map<string, ServedEntry | null>;
  requiredTargets: Map<string, string>;
  /** Names with a reference or refused row at this path, even when a retained value also sits in `entries`. */
  refusedNames: Set<string>;
};

/** One folder copy's rows indexed by path, in one pass over the copy. */
export type FolderIndex = ReadonlyMap<string, PathIndex>;

const EMPTY_PATH_INDEX: PathIndex = {
  entries: new Map(),
  requiredTargets: new Map(),
  refusedNames: new Set(),
};

function indexFolder(copy: FolderCopy): FolderIndex {
  const index = new Map<string, PathIndex>();
  const at = (path: string): PathIndex => {
    let rows = index.get(path);
    if (rows === undefined) {
      rows = { entries: new Map(), requiredTargets: new Map(), refusedNames: new Set() };
      index.set(path, rows);
    }
    return rows;
  };
  for (const row of copy.references ?? []) {
    const rows = at(row.path);
    rows.entries.set(row.name, null);
    rows.refusedNames.add(row.name);
    if (row.target !== null) rows.requiredTargets.set(row.name, row.target);
  }
  for (const row of copy.refused) {
    const rows = at(row.path);
    rows.entries.set(row.name, null);
    rows.refusedNames.add(row.name);
  }
  for (const entry of copy.entries) at(entry.path).entries.set(entry.name, entry);
  return index;
}

/**
 * An indexer that builds each copy's index on first use and reuses it: one refresh view's copies
 * are then indexed once for every workload resolved from them, not once per workload.
 */
export function viewIndexer(): (copy: FolderCopy) => FolderIndex {
  const built = new Map<FolderCopy, FolderIndex>();
  return copy => {
    let index = built.get(copy);
    if (index === undefined) {
      index = indexFolder(copy);
      built.set(copy, index);
    }
    return index;
  };
}

/**
 * Resolves each granted name from its own folder, then the declared shared group folder, then
 * `/shared`, unless it is local-only or the policy approves an alias for it. An aliased name
 * resolves only from its own folder: a plain own row is accepted (unless the name is also
 * local-only), a reference must name the approved target, and neither fallback tier serves it.
 * A local-only grant with an alias requires that exact local reference, not a plain value.
 * `own` is the copy of the root folder that holds `ownPath` (and the group folder, when the
 * policy declares one); deeper rows are never served.
 */
export function resolveWorkloadSecrets(
  ownPath: string,
  names: readonly string[],
  own: FolderCopy,
  shared: FolderCopy,
  aliases: SecretAliases | undefined,
  localOnlySecrets?: readonly string[],
  index: (copy: FolderCopy) => FolderIndex = indexFolder,
  sharedFolder?: string,
  /** Retention stamps keyed by folder entry (`path\nname`); served names report theirs by name. */
  retainedSince: RetainedSinceMap = {}
): { secrets: BundleSecrets; missing: string[]; retainedSince: RetainedSinceMap } {
  if (names.length === 0) return { secrets: {}, missing: [], retainedSince: {} };
  const ownIndex = index(own);
  const { entries: ownEntries, requiredTargets } = ownIndex.get(ownPath) ?? EMPTY_PATH_INDEX;
  const group = sharedFolder === undefined ? undefined : ownIndex.get(sharedFolder);
  // A `/shared` name held only as a reference or refused row is null here and served as missing,
  // exactly as an absent name is.
  const common = (index(shared).get('/shared') ?? EMPTY_PATH_INDEX).entries;
  const secrets: BundleSecrets = {};
  const retainedByName: Record<string, number> = {};
  const missing: string[] = [];
  for (const name of names) {
    const local = ownEntries.get(name);
    const localOnly = localOnlySecrets?.includes(name) === true;
    const approved = aliases?.[name];
    // A present own row, refused included, never falls through. Only a plain, unrefused group
    // row serves from the group tier; an absent, refused or reference-derived group row leaves
    // `/shared` eligible.
    let entry: ServedEntry | null | undefined;
    let source: 'own' | 'group' | 'shared' = 'own';
    if (local !== undefined) {
      entry = local;
      source = 'own';
    } else if (!localOnly && approved === undefined) {
      const grouped = group?.entries.get(name);
      if (
        grouped !== undefined &&
        grouped !== null &&
        group !== undefined &&
        !group.refusedNames.has(name) &&
        isSecretEligible(
          { value: grouped.value, source: 'group', sharedTarget: grouped.sharedTarget },
          { groupAllowed: true }
        )
      ) {
        entry = grouped;
        source = 'group';
      } else {
        entry = common.get(name);
        source = 'shared';
      }
    }
    const requiredTarget = requiredTargets.get(name);
    const required = requiredTarget ?? entry?.sharedTarget;
    if (
      entry === undefined ||
      entry === null ||
      !isSecretEligible(
        {
          value: entry.value,
          source,
          sharedTarget: entry.sharedTarget,
          aliasTarget: requiredTarget,
        },
        { localOnly, approvedAlias: approved, groupAllowed: source === 'group' }
      )
    ) {
      missing.push(name);
    } else {
      secrets[name] = {
        value: entry.value,
        version: entry.version,
        id: entry.id,
        source,
        ...(entry.sharedTarget === undefined ? {} : { sharedTarget: entry.sharedTarget }),
        ...(required === undefined || entry.sharedTarget !== undefined
          ? {}
          : { aliasTarget: required }),
      };
      const retainedAt = retainedSince[entryKey(entry)];
      if (retainedAt !== undefined) retainedByName[name] = retainedAt;
    }
  }
  return { secrets, missing, retainedSince: retainedByName };
}
