import type { SessionStub } from '../sandbox-session/session-stub.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { V1Failure, notFound } from './errors.js';
import { listWorkspaceChats } from './workspaces.js';

/** One captured revision of the workspace's changes, as the passive read projects it. */
export type ChangesCapture = {
  revision: number;
  files: number;
  truncated: boolean;
};

function notCaptured(message = 'The workspace changes are not captured'): V1Failure {
  return new V1Failure(409, 'changes_not_captured', message, {
    retryable: true,
    retryAfterSeconds: 2,
  });
}

/**
 * The first root session of the worktree whose shared capture exists. Any root reads the same
 * durable capture, and a sibling that has not reported yet is skipped instead of read as empty.
 */
async function captureSession(
  env: Env,
  auth: V1Auth,
  worktreeId: string
): Promise<{
  stub: SessionStub;
  states: Awaited<ReturnType<SessionStub['getWorktreeChangeStates']>>;
} | null> {
  for (const chat of await listWorkspaceChats(env, auth, worktreeId)) {
    const stub = getSandboxSessionStub(env, auth.principal.userId, chat.cloudAgentSessionId);
    const states = await stub.getWorktreeChangeStates().catch(() => null);
    if (states?.snapshot != null) return { stub, states };
  }
  return null;
}

/** The captured revision the caller reads files from; never the live workspace. */
export async function readChangesCapture(
  env: Env,
  auth: V1Auth,
  worktreeId: string
): Promise<ChangesCapture> {
  const capture = await captureSession(env, auth, worktreeId);
  if (capture === null) throw notCaptured();
  const snapshot = capture.states.snapshot;
  if (snapshot === null) throw notCaptured();
  return {
    revision: snapshot.revision,
    files: snapshot.files.length,
    truncated: snapshot.truncated,
  };
}

/**
 * One changed file's bytes from the exact captured revision the caller names. A missing capture
 * answers 409 rather than reading the live workspace, so the ETag and the bytes cannot diverge.
 */
export async function readChangeFile(
  env: Env,
  auth: V1Auth,
  worktreeId: string,
  path: string,
  revision: number
): Promise<Response> {
  const capture = await captureSession(env, auth, worktreeId);
  if (capture === null) throw notCaptured();
  const result = await capture.stub.getWorktreeFile({ path, expectedRevision: revision });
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
      throw new V1Failure(409, 'revision_mismatch', 'The workspace changes revision has changed');
    case 'no_longer_listed':
      throw notFound('No such changed file');
    case 'not_captured':
      throw notCaptured();
  }
}
