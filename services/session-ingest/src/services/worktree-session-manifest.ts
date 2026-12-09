import {
  worktreeSessionManifestEntrySchema,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

/**
 * The complete ordered chat membership of one workspace, read from
 * `cloud_agent_worktrees.session_manifest`. An entry is immutable once written: creating a chat
 * appends exactly one entry, and only deleting that chat or the workspace removes it.
 */
const worktreeSessionManifestSchema = z.array(worktreeSessionManifestEntrySchema);

/**
 * Reads a stored manifest defensively. A value this code did not write is reported empty rather
 * than failing the session operation it guards, and the caller logs the repair it then performs.
 */
export function readWorktreeSessionManifest(value: unknown): {
  entries: WorktreeSessionManifestEntry[];
  valid: boolean;
} {
  const parsed = worktreeSessionManifestSchema.safeParse(value);
  return parsed.success ? { entries: parsed.data, valid: true } : { entries: [], valid: false };
}

/**
 * Appends one entry, keeping an existing entry for the same session unchanged. A create replay
 * therefore converges on the same manifest without rewriting the first entry's creation time.
 */
export function appendWorktreeSessionManifestEntry(
  entries: readonly WorktreeSessionManifestEntry[],
  entry: WorktreeSessionManifestEntry
): WorktreeSessionManifestEntry[] {
  if (entries.some(existing => existing.sessionId === entry.sessionId)) return [...entries];
  return [...entries, entry];
}

/** Removes the named sessions, leaving every other entry in its original order. */
export function removeWorktreeSessionManifestSessions(
  entries: readonly WorktreeSessionManifestEntry[],
  sessionIds: readonly string[]
): WorktreeSessionManifestEntry[] {
  const removed = new Set(sessionIds);
  return entries.filter(entry => !removed.has(entry.sessionId));
}
