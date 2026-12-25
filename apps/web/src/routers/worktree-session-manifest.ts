import {
  worktreeSessionManifestEntrySchema,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';

export function validatedRootManifestEntries(
  roots: { sessionId: string; cloudAgentSessionId: string | null; createdAt: string }[]
): WorktreeSessionManifestEntry[] {
  const entries: WorktreeSessionManifestEntry[] = [];
  for (const root of roots) {
    const parsed = worktreeSessionManifestEntrySchema.safeParse({
      sessionId: root.sessionId,
      cloudAgentSessionId: root.cloudAgentSessionId,
      createdAt: new Date(root.createdAt).toISOString(),
    });
    if (parsed.success) entries.push(parsed.data);
  }
  return entries;
}

export { readWorktreeSessionManifest } from '@/lib/cloud-agent/worktree-session-manifest';
