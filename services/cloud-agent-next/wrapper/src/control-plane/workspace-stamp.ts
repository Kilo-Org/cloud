import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const STAMP_FILE = 'kilo-workspace.json';
const MAX_STAMP_BYTES = 8 * 1024;

const workspaceStampSchema = z
  .object({
    allocationId: z.string().min(1),
    commit: z.string(),
    workspaceId: z.string().min(1).optional(),
    directory: z.string().min(1).optional(),
    workspacePrepared: z.literal(false).optional(),
    // Lineage written by wrappers that captured session snapshots. Read only so
    // a stamp in an older snapshot still classifies; never written again.
    capturedAt: z.number().int().nonnegative().optional(),
    generation: z.number().int().nonnegative().optional(),
  })
  .strict();

export type WorkspaceStamp = z.infer<typeof workspaceStampSchema>;

/** What the filesystem says about a workspace, without asking the Worker. */
export type WorkspaceInspection =
  /** No repository: nothing to reuse. */
  | 'empty'
  /** A repository without a stamp: a preparation that did not finish. */
  | 'unstamped'
  /** Prepared by this allocation: a sibling session or a wrapper restart. */
  | 'same'
  /** Prepared by another allocation: a restored repository snapshot. */
  | 'foreign';

/**
 * Inside `.git` for a repository, so a clone never sees it as an untracked file;
 * beside the directory for a workspace that has no repository.
 */
export function workspaceStampPath(directory: string, hasGit: boolean): string {
  return hasGit
    ? path.join(directory, '.git', STAMP_FILE)
    : `${path.resolve(directory)}.${STAMP_FILE}`;
}

export async function readWorkspaceStamp(directory: string): Promise<WorkspaceStamp | null> {
  for (const hasGit of [true, false]) {
    try {
      const stamp = await fs.open(
        workspaceStampPath(directory, hasGit),
        constants.O_RDONLY | constants.O_NONBLOCK
      );
      try {
        if (!(await stamp.stat()).isFile()) return null;
        const buffer = Buffer.alloc(MAX_STAMP_BYTES + 1);
        const { bytesRead } = await stamp.read(buffer);
        if (bytesRead > MAX_STAMP_BYTES) return null;
        const parsed = workspaceStampSchema.safeParse(
          JSON.parse(buffer.toString('utf8', 0, bytesRead))
        );
        return parsed.success ? parsed.data : null;
      } finally {
        await stamp.close();
      }
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
        continue;
      return null;
    }
  }
  return null;
}

/** Replaces the stamp atomically so a snapshot never captures half a file. */
export async function writeWorkspaceStamp(
  directory: string,
  hasGit: boolean,
  stamp: WorkspaceStamp
): Promise<void> {
  const target = workspaceStampPath(directory, hasGit);
  const temporary = `${target}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(stamp)}\n`);
  await fs.rename(temporary, target);
}

export function classifyWorkspace(input: {
  hasGit: boolean;
  stamp: WorkspaceStamp | null;
  allocationId: string;
}): WorkspaceInspection {
  const { hasGit, stamp, allocationId } = input;
  if (stamp?.workspacePrepared === false) return hasGit ? 'unstamped' : 'empty';
  if (stamp === null) return hasGit ? 'unstamped' : 'empty';
  if (stamp.allocationId === allocationId) return 'same';
  // A stamp beside a directory that has no repository has nothing to adopt.
  return hasGit ? 'foreign' : 'empty';
}

/** The first workspace snapshot provenance check that a stamp fails. */
export type SnapshotProvenanceMismatch =
  | 'stamp_missing'
  | 'workspace_id'
  | 'directory'
  | 'snapshot_directory'
  | 'scope'
  | 'allocation';

/**
 * A workspace tail snapshot restores only over the workspace it was captured
 * from: the stamp names that workspace and directory, and it comes from the
 * source allocation or from this one (a wrapper restart). Returns null when
 * every check passes.
 */
export function snapshotProvenanceMismatch(input: {
  stamp: WorkspaceStamp | null;
  snapshot: { sourceAllocationId: string; workspaceId: string; directory: string };
  directory: string;
  scopeId: string | undefined;
  allocationId: string;
}): SnapshotProvenanceMismatch | null {
  const { stamp, snapshot } = input;
  if (stamp === null) return 'stamp_missing';
  if (stamp.workspaceId !== snapshot.workspaceId) return 'workspace_id';
  if (stamp.directory !== input.directory) return 'directory';
  if (snapshot.directory !== input.directory) return 'snapshot_directory';
  if (input.scopeId !== snapshot.workspaceId) return 'scope';
  if (
    stamp.allocationId !== snapshot.sourceAllocationId &&
    stamp.allocationId !== input.allocationId
  )
    return 'allocation';
  return null;
}
