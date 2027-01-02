import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  WorktreeChangesFile,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import type { z } from 'zod';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { SessionStub } from '../sandbox-session/session-stub.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import { logControlDiagnostic, sanitizeDiagnosticToken } from '../sandbox-control/diagnostics.js';
import { errorDetails } from '../telemetry/error-diagnostics.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import type { changesCaptureSchema, changesFileSchema } from './schemas.js';
import { V1Failure, notFound, unavailable } from './errors.js';
import { listWorkspaceChats } from './workspaces.js';
import type { V1WorkspaceControl } from './workspace-peer.js';

/** One changed file's identity inside a capture: the tuple a file read must match exactly. */
export type ChangesFile = z.infer<typeof changesFileSchema>;

/** One captured revision of the workspace's changes, as the passive read projects it. */
export type ChangesCapture = z.infer<typeof changesCaptureSchema>;

/** The capture scope a changed file is listed under; a file read must name it exactly. */
type WorktreeChangesScope = NonNullable<WorktreeChangesFile['scope']>;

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

function requestAborted(): V1Failure {
  return new V1Failure(499, 'request_aborted', 'The request was aborted', { retryable: false });
}

type ChangesOperation = 'changes_capture' | 'changes_file';
type ChangesStorage = 'sandbox_control' | 'session';

function changesErrorName(error: unknown): string {
  const { errorName } = errorDetails(error);
  if (errorName === 'DOMException' && error instanceof Error && error.name !== '') {
    return sanitizeDiagnosticToken(error.name);
  }
  return sanitizeDiagnosticToken(errorName);
}

function logChangesUnavailable(
  operation: ChangesOperation,
  storage: ChangesStorage,
  worktreeId: string,
  error: unknown
): void {
  logControlDiagnostic('cloud_agent_sandbox_v1_changes_unavailable', {
    operation,
    storage,
    worktreeId,
    errorName: changesErrorName(error),
    cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
  });
}

/** One entity-tag's opaque value, or null when it is not a valid quoted entity-tag. */
function opaqueEntityTag(value: string): string | null {
  if (value.length < 2 || value[0] !== '"' || value[value.length - 1] !== '"') return null;
  for (let index = 1; index < value.length - 1; index++) {
    const code = value.charCodeAt(index);
    if (code !== 0x21 && !(code >= 0x23 && code <= 0x7e) && code < 0x80) return null;
  }
  return value;
}

/**
 * RFC 9110 weak comparison of an If-None-Match header against one strong ETag. Wildcards match
 * any current representation; malformed tags never match and fall back to the normal 200 answer.
 */
function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const value = header.trim();
  if (value === '*') return true;
  if (value === '') return false;
  const target = opaqueEntityTag(etag.startsWith('W/') ? etag.slice(2) : etag);
  if (target === null) return false;
  const tags: string[] = [];
  let current = '';
  let inQuotes = false;
  for (const char of value) {
    if (char === '"') inQuotes = !inQuotes;
    if (char === ',' && !inQuotes) {
      tags.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (inQuotes) return false;
  tags.push(current.trim());
  const candidates: string[] = [];
  for (const tag of tags) {
    const candidate = tag.startsWith('W/') ? tag.slice(2) : tag;
    const opaque = opaqueEntityTag(candidate);
    if (opaque === null) return false;
    candidates.push(opaque);
  }
  return candidates.includes(target);
}

/** Subsequent fallback probes run in fixed concurrent batches of at most this many sessions. */
const SESSION_PROBE_BATCH_SIZE = 6;

/** Worker-side deadline for every legacy Session DO RPC in the fallback path. */
const SESSION_RPC_TIMEOUT_MS = 5_000;

type SessionProbe = {
  stub: SessionStub;
  states: Awaited<ReturnType<SessionStub['getWorktreeChangeStates']>>;
};

type SessionProbeOutcome = ({ ok: true } & SessionProbe) | { ok: false; error: unknown };

/** Starts one probe and attaches its rejection handler immediately, never leaving it unhandled. */
async function startSessionProbe(
  env: Env,
  auth: V1Auth,
  sessionId: string,
  seedLegacy: boolean,
  signal?: AbortSignal
): Promise<SessionProbeOutcome> {
  const deadlineAt = Date.now() + SESSION_RPC_TIMEOUT_MS;
  try {
    return await withCallScope({ deadlineAt, signal }, async () => {
      const stub = getSandboxSessionStub(env, auth.principal.userId, sessionId, {
        retry: stubRetryForDeadline(deadlineAt),
      });
      const states = seedLegacy
        ? await stub.getWorktreeChangeStates()
        : await stub.getWorktreeChangeStates({ seedLegacy: false });
      return { ok: true as const, stub, states };
    });
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * The first root session of the worktree whose shared capture exists. The Sandbox DO owns the
 * shared capture, but a worktree that has not migrated yet can still hold its only capture in
 * Session DO storage; reading one of those sessions seeds the Sandbox DO before serving it. A
 * root without a cloud session id cannot serve a capture and is never asked. The first eligible
 * session is probed alone and may seed the shared Sandbox DO capture. After a miss or failure,
 * later sessions are probed passively in fixed batches, so only the earliest chat hit seeds the
 * shared capture once its outcome is consumed in chat order. A Durable Object failure is kept
 * and rethrown once no capture is found, so an outage stays a retryable 5xx instead of "not
 * captured".
 */
async function captureSession(
  env: Env,
  auth: V1Auth,
  worktreeId: string,
  operation: ChangesOperation,
  signal?: AbortSignal
): Promise<SessionProbe | null> {
  const sessions = (await listWorkspaceChats(env, auth, worktreeId))
    .map(chat => chat.cloudAgentSessionId)
    .filter(sessionId => sessionId !== '');
  if (signal?.aborted) throw requestAborted();
  if (sessions.length === 0) return null;

  let lastError: unknown;
  let failed = false;

  const consumeBatch = async (
    batch: string[],
    seedLegacy: boolean
  ): Promise<SessionProbe | null> => {
    if (signal?.aborted) throw requestAborted();
    const probes = batch.map(sessionId =>
      startSessionProbe(env, auth, sessionId, seedLegacy, signal)
    );
    for (const probe of probes) {
      const outcome = await probe;
      if (signal?.aborted) throw requestAborted();
      if (!outcome.ok) {
        failed = true;
        lastError = outcome.error;
        continue;
      }
      if (outcome.states.snapshot == null) continue;
      if (seedLegacy) return { stub: outcome.stub, states: outcome.states };
      try {
        const states = await withCallScope(
          { deadlineAt: Date.now() + SESSION_RPC_TIMEOUT_MS, signal },
          () => outcome.stub.getWorktreeChangeStates()
        );
        if (signal?.aborted) throw requestAborted();
        if (states.snapshot != null) return { stub: outcome.stub, states };
      } catch (error) {
        if (signal?.aborted) throw requestAborted();
        failed = true;
        lastError = error;
      }
    }
    return null;
  };

  const first = await consumeBatch(sessions.slice(0, 1), true);
  if (first !== null) return first;
  for (let start = 1; start < sessions.length; start += SESSION_PROBE_BATCH_SIZE) {
    if (signal?.aborted) throw requestAborted();
    const capture = await consumeBatch(
      sessions.slice(start, start + SESSION_PROBE_BATCH_SIZE),
      false
    );
    if (capture !== null) return capture;
  }
  if (failed) {
    logChangesUnavailable(operation, 'session', worktreeId, lastError);
    throw changesUnavailable();
  }
  return null;
}

/**
 * The captured revision and the identity of every file in it; never the live workspace and never
 * file bytes. The caller reads one file by the exact path, scope and file revision returned here.
 */
export async function readChangesCapture(
  env: Env,
  auth: V1Auth,
  control: Pick<V1WorkspaceControl, 'getSavedWorktreeChanges'>,
  worktreeId: string,
  workspace: WorkspaceSpecRecord | null,
  signal?: AbortSignal
): Promise<ChangesCapture> {
  assertHasRepository(workspace);
  if (signal?.aborted) throw requestAborted();
  let snapshot: GetWorktreeChangesOutput['snapshot'];
  try {
    snapshot = (await control.getSavedWorktreeChanges(worktreeId)).snapshot;
  } catch (error) {
    logChangesUnavailable('changes_capture', 'sandbox_control', worktreeId, error);
    throw changesUnavailable();
  }
  if (snapshot === null) {
    snapshot =
      (await captureSession(env, auth, worktreeId, 'changes_capture', signal))?.states.snapshot ??
      null;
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
 * cannot diverge.
 */
export async function readChangeFile(
  env: Env,
  auth: V1Auth,
  control: Pick<V1WorkspaceControl, 'getSavedWorktreeFile'>,
  worktreeId: string,
  workspace: WorkspaceSpecRecord | null,
  query: { path: string; scope?: WorktreeChangesScope; revision: number },
  ifNoneMatch?: string,
  signal?: AbortSignal
): Promise<Response> {
  assertHasRepository(workspace);
  if (signal?.aborted) throw requestAborted();
  const fileQuery = {
    path: query.path,
    ...(query.scope === undefined ? {} : { scope: query.scope }),
    expectedRevision: query.revision,
  };
  let result: GetWorktreeFileOutput;
  try {
    result = await control.getSavedWorktreeFile(worktreeId, fileQuery);
  } catch (error) {
    logChangesUnavailable('changes_file', 'sandbox_control', worktreeId, error);
    throw changesUnavailable();
  }
  if (result.status === 'not_captured') {
    const capture = await captureSession(env, auth, worktreeId, 'changes_file', signal);
    if (capture === null) throw notCaptured();
    try {
      result = await withCallScope<GetWorktreeFileOutput>(
        { deadlineAt: Date.now() + SESSION_RPC_TIMEOUT_MS, signal },
        async () => await capture.stub.getWorktreeFile(fileQuery)
      );
    } catch (error) {
      if (signal?.aborted) throw requestAborted();
      logChangesUnavailable('changes_file', 'session', worktreeId, error);
      throw changesUnavailable();
    }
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
      const etag = `"${result.file.revision}"`;
      if (ifNoneMatchMatches(ifNoneMatch, etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            'cache-control': 'no-store',
            etag,
          },
        });
      }
      const bytes = new TextEncoder().encode(result.file.content.text);
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
          'cache-control': 'no-store',
          etag,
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
