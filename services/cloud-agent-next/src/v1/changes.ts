import type { WorktreeChangesFile } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { V1WorkspaceControl } from './workspace-peer.js';
import { V1Failure, notFound, unavailable } from './errors.js';

/** The capture scope a changed file is listed under; a file read must name it exactly. */
type WorktreeChangesScope = NonNullable<WorktreeChangesFile['scope']>;

/** One changed file's identity inside a capture: the tuple a file read must match exactly. */
export type ChangesFile = {
  path: string;
  scope?: WorktreeChangesScope;
  revision: number;
};

/** One captured revision of the workspace's changes, as the passive read projects it. */
export type ChangesCapture = {
  revision: number;
  files: ChangesFile[];
  truncated: boolean;
};

function notCaptured(message = 'The workspace changes are not captured'): V1Failure {
  return new V1Failure(409, 'changes_not_captured', message, {
    retryable: true,
    retryAfterSeconds: 2,
  });
}

/** A blank workspace has no repository, so no capture can ever exist; retrying cannot help. */
function noRepository(): V1Failure {
  return new V1Failure(
    400,
    'sandbox_has_no_repository',
    'This sandbox has no repository to compare'
  );
}

function assertHasRepository(workspace: WorkspaceSpecRecord | null): void {
  if (workspace?.spec.mode === 'blank') throw noRepository();
}

function changesUnavailable(): V1Failure {
  return unavailable('changes_unavailable', 'The workspace changes are unavailable', 2);
}

/**
 * The captured revision and the identity of every file in it; never the live workspace and never
 * file bytes. The caller reads one file by the exact path, scope and file revision returned here.
 * The already-authorized SandboxControlV2 owns the capture, so this is one passive RPC with no
 * Postgres query, SessionDO hop or KV write.
 */
export async function readChangesCapture(
  control: Pick<V1WorkspaceControl, 'getV1WorktreeChanges'>,
  worktreeId: string,
  workspace: WorkspaceSpecRecord | null
): Promise<ChangesCapture> {
  assertHasRepository(workspace);
  let snapshot: Awaited<ReturnType<V1WorkspaceControl['getV1WorktreeChanges']>>['snapshot'];
  try {
    ({ snapshot } = await control.getV1WorktreeChanges(worktreeId));
  } catch {
    throw changesUnavailable();
  }
  if (snapshot === null) throw notCaptured();
  return {
    revision: snapshot.revision,
    files: snapshot.files.map(file => ({
      path: file.path,
      ...(file.scope === undefined ? {} : { scope: file.scope }),
      revision: file.revision,
    })),
    truncated: snapshot.truncated,
  };
}

/**
 * One changed file's bytes from the exact captured (path, scope, revision) tuple the caller names.
 * A missing capture answers 409 rather than reading the live workspace, so the ETag and the bytes
 * cannot diverge. The SandboxControlV2 file RPC reads the snapshot and this file's record together.
 */
export async function readChangeFile(
  control: Pick<V1WorkspaceControl, 'getV1WorktreeFile'>,
  worktreeId: string,
  workspace: WorkspaceSpecRecord | null,
  query: { path: string; scope?: WorktreeChangesScope; revision: number }
): Promise<Response> {
  assertHasRepository(workspace);
  let result: Awaited<ReturnType<V1WorkspaceControl['getV1WorktreeFile']>>;
  try {
    result = await control.getV1WorktreeFile(worktreeId, {
      path: query.path,
      ...(query.scope === undefined ? {} : { scope: query.scope }),
      expectedRevision: query.revision,
    });
  } catch {
    throw changesUnavailable();
  }
  switch (result.status) {
    case 'available':
    case 'omitted': {
      if (result.file.content.status !== 'available') {
        throw new V1Failure(409, 'content_unavailable', 'The changed file content is unavailable', {
          retryable: false,
          details: { reason: result.file.content.reason },
        });
      }
      const bytes = new TextEncoder().encode(result.file.content.text);
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
          'cache-control': 'no-store',
          etag: `"${result.file.revision}"`,
        },
      });
    }
    case 'stale':
      throw new V1Failure(409, 'revision_mismatch', 'The changed file revision has changed', {
        details: { currentRevision: result.currentRevision },
      });
    case 'no_longer_listed':
      throw notFound('No such changed file');
    case 'not_captured':
      throw notCaptured();
  }
}
