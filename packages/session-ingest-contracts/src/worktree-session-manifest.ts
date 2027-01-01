import { z } from 'zod';
import {
  worktreeSessionManifestEntrySchema,
  type WorktreeSessionManifestEntry as Entry,
} from './rpc-contract';
const manifestSchema = z.array(worktreeSessionManifestEntrySchema);
const manifestFields = ['sessionId', 'cloudAgentSessionId', 'createdAt'] as const;
/** Parses a stored manifest, reporting malformed values instead of throwing. */
export function parseWorktreeSessionManifest(value: unknown): { entries: Entry[]; valid: boolean } {
  const parsed = manifestSchema.safeParse(value);
  return parsed.success ? { entries: parsed.data, valid: true } : { entries: [], valid: false };
}
export function readWorktreeSessionManifestEntries(value: unknown): Entry[] {
  return parseWorktreeSessionManifest(value).entries;
}
export type WorktreeSessionManifestRoot = {
  sessionId: string;
  cloudAgentSessionId: string | null;
  createdAt: string;
};
type Roots = readonly WorktreeSessionManifestRoot[];
function entryFromRoot(root: WorktreeSessionManifestRoot, coerceEpoch: boolean): Entry | null {
  const date = new Date(root.createdAt);
  const invalid = Number.isNaN(date.getTime());
  if (invalid && !coerceEpoch) return null;
  const createdAt = invalid ? new Date(0).toISOString() : date.toISOString();
  const parsed = worktreeSessionManifestEntrySchema.safeParse({
    sessionId: root.sessionId,
    cloudAgentSessionId: root.cloudAgentSessionId,
    createdAt,
  });
  return parsed.success ? parsed.data : null;
}
/** Filters out roots that fail validation after converting timestamps to ISO. */
export function validatedRootManifestEntries(roots: Roots): Entry[] {
  return roots.flatMap(root => entryFromRoot(root, false) ?? []);
}
/**
 * Returns `null` if any member fails schema validation, so partial pages are not written.
 * An invalid `createdAt` timestamp is not a parse failure: it is coerced to the Unix epoch.
 */
export function worktreeSessionManifestEntriesFromRoots(roots: Roots): Entry[] | null {
  const entries: Entry[] = [];
  for (const root of roots) {
    const entry = entryFromRoot(root, true);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}
/** Appends entries, skipping existing session ids and preserving order. */
export function appendWorktreeSessionManifestEntries(
  entries: readonly Entry[],
  additions: readonly Entry[]
): Entry[] {
  const known = new Set(entries.map(entry => entry.sessionId));
  const next = [...entries];
  for (const addition of additions) {
    if (known.has(addition.sessionId)) continue;
    known.add(addition.sessionId);
    next.push(addition);
  }
  return next;
}
/** Appends one entry, keeping an existing entry for the same session unchanged. */
export function appendWorktreeSessionManifestEntry(
  entries: readonly Entry[],
  entry: Entry
): Entry[] {
  return appendWorktreeSessionManifestEntries(entries, [entry]);
}
export function removeWorktreeSessionManifestSessions(
  entries: readonly Entry[],
  sessionIds: readonly string[]
): Entry[] {
  const removed = new Set(sessionIds);
  return entries.filter(entry => !removed.has(entry.sessionId));
}
export function sameSessionManifest(left: readonly Entry[], right: readonly Entry[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return other !== undefined && manifestFields.every(field => entry[field] === other[field]);
  });
}
/** Keeps stored `createdAt`, corrects Cloud Agent ids, and preserves stored-only entries. */
export function mergeWorktreeSessionManifest(
  stored: readonly Entry[],
  members: readonly {
    sessionId: string;
    cloudAgentSessionId: string;
    createdAt: string;
  }[]
): Entry[] {
  const bySession = new Map(stored.map(entry => [entry.sessionId, entry]));
  const merged = new Map<string, Entry>();
  for (const member of members) {
    const existing = bySession.get(member.sessionId);
    merged.set(member.sessionId, {
      sessionId: member.sessionId,
      cloudAgentSessionId: member.cloudAgentSessionId,
      createdAt: existing?.createdAt ?? member.createdAt,
    });
  }
  for (const entry of stored) {
    if (!merged.has(entry.sessionId)) merged.set(entry.sessionId, entry);
  }
  return [...merged.values()].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
    return left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0;
  });
}
