import type {
  ControlPlaneWrapperFrame,
  ControlPlaneWorktreeRequestFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  MAX_WORKTREE_SNAPSHOT_BYTES,
  isValidatedWorktreeSnapshotCapture,
  sessionGitSummaryResultSchema,
  validateWorktreeSnapshotCapture,
  withWorktreeSnapshotCaptureSummary,
  type SessionGitSummaryPayload,
  type SessionGitSummaryResult,
  type ValidatedWorktreeSnapshotCapture,
  type WorktreeSnapshotCapture,
} from '../../../src/shared/worktree-changes-wire.js';
import {
  collectWorktreeChanges,
  collectWorktreeSnapshotValidated,
  type WorktreeCaptureGitEnvironment,
} from '../control/worktree-changes.js';
import {
  createWorktreeGitExecutor,
  refreshChangesRemotes,
  WorktreeGitError,
} from '../control/worktree-git-operations.js';
import { runDirectoryOperation, WorktreeDeletingError } from '../control/worktree-operations.js';
import {
  captureRootSnapshotsDetailed,
  WorktreeSnapshotCaptureValidationError,
} from './root-changes.js';
import { managedGitHubPreparationGitArgs } from './repository-preparation.js';
import type { WorkloadIdentity } from './workload-identity.js';
import { hasEnvironmentRoots, type RouteRoot } from './workspace-roots.js';
import type { PreparedGitContext } from './worktree-git.js';

/**
 * Handles the Sandbox DO's worktree-change requests inside the control-plane
 * wrapper (spec §10). The capture itself is the shared, pure
 * `control/worktree-changes.ts`; this adapter owns the frame in/out plus the
 * guards the legacy handler had: only an attached route may capture, captures
 * for one directory are fenced against a concurrent delete (`runDirectoryOperation`
 * registers pending work and rejects while the directory is deleting; it is not
 * a serializer), and the result is validated before it is reported.
 *
 * Before capturing, the base branch is refreshed with the prepared route
 * environment. A missing base falls back to the default branch with a notice.
 * Other fetch failures are reported as retryable.
 */
export type ControlPlaneWorktreeChangesDeps = {
  emit: (frame: ControlPlaneWrapperFrame) => void;
  /** The preparation manager's readiness for a session route (spec §7). */
  isPrepared: (sessionId: string) => boolean;
  /** The git roots of a prepared route. A route with no entry, or one legacy root, has one repository. */
  roots?: (sessionId: string) => readonly RouteRoot[] | undefined;
  /** The prepared route environment and spec, or null while not attached. */
  gitContext?: (sessionId: string) => PreparedGitContext | null;
  /** Unprivileged workload identity to drop privileges to when invoking git. */
  workload?: WorkloadIdentity;
  refreshRemotes?: typeof refreshChangesRemotes;
  log?: (message: string) => void;
  captureSnapshot?: (
    directory: string,
    payload: SessionGitSummaryPayload,
    environment?: WorktreeCaptureGitEnvironment
  ) => Promise<WorktreeSnapshotCapture>;
  captureChanges?: (
    directory: string,
    payload: SessionGitSummaryPayload,
    environment?: WorktreeCaptureGitEnvironment
  ) => Promise<SessionGitSummaryResult>;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function environmentFor(
  context: PreparedGitContext | null,
  workload: WorkloadIdentity | undefined
): WorktreeCaptureGitEnvironment | undefined {
  if (context === null && workload === undefined) return undefined;
  return {
    ...(context === null ? {} : { env: context.env }),
    ...(context?.spec === undefined
      ? {}
      : { configArgs: managedGitHubPreparationGitArgs(context.spec, 'fetch') }),
    ...(workload === undefined ? {} : { workload }),
  };
}

export function createControlPlaneWorktreeChanges(deps: ControlPlaneWorktreeChangesDeps): {
  handle(frame: ControlPlaneWorktreeRequestFrame): Promise<void>;
} {
  const captureSnapshot: (
    directory: string,
    payload: SessionGitSummaryPayload,
    environment?: WorktreeCaptureGitEnvironment
  ) => Promise<WorktreeSnapshotCapture | ValidatedWorktreeSnapshotCapture> =
    deps.captureSnapshot ??
    ((directory, payload, environment) =>
      collectWorktreeSnapshotValidated(directory, payload, undefined, undefined, environment));
  const captureChanges =
    deps.captureChanges ??
    ((directory, payload, environment) =>
      collectWorktreeChanges(directory, payload, undefined, undefined, environment));
  const refreshRemotes = deps.refreshRemotes ?? refreshChangesRemotes;

  function fail(
    requestId: string,
    code: string,
    message: string,
    retryable: boolean
  ): ControlPlaneWrapperFrame {
    return { type: 'worktree.result', requestId, ok: false, error: { code, message, retryable } };
  }

  async function handle(frame: ControlPlaneWorktreeRequestFrame): Promise<void> {
    const { requestId, session, payload } = frame;
    if (!deps.isPrepared(session.sessionId)) {
      deps.emit(fail(requestId, 'not_ready', 'Session directory is not attached', false));
      return;
    }
    try {
      await runDirectoryOperation(session.directory, async () => {
        const roots = deps.roots?.(session.sessionId);
        if (roots !== undefined && hasEnvironmentRoots(roots)) {
          await handleGrouped(frame, roots);
          return;
        }
        const context = deps.gitContext?.(session.sessionId) ?? null;
        const environment = environmentFor(context, deps.workload);
        let effectivePayload = payload;
        let baseRefFallback: { requested: string; used: string } | undefined;
        if (context !== null) {
          const executor = createWorktreeGitExecutor({
            directory: context.directory,
            env: context.env,
            ...(deps.workload === undefined ? {} : { workload: deps.workload }),
            ...(context.spec === undefined
              ? {}
              : { configArgs: managedGitHubPreparationGitArgs(context.spec, 'fetch') }),
          });
          const refreshed = await refreshRemotes(executor, {
            ...(payload.baseRef === undefined ? {} : { baseRef: payload.baseRef }),
          });
          if (refreshed.request.baseRef !== undefined) {
            effectivePayload = { ...payload, baseRef: refreshed.request.baseRef };
          }
          baseRefFallback = refreshed.baseRefFallback;
        }
        if (frame.type === 'worktree.snapshot') {
          const raw = await captureSnapshot(session.directory, effectivePayload, environment);
          const validated = isValidatedWorktreeSnapshotCapture(raw)
            ? raw
            : validateWorktreeSnapshotCapture(raw);
          if (validated === null) {
            deps.emit(fail(requestId, 'protocol_error', 'Invalid worktree result', false));
            return;
          }
          const enrichedSummary = {
            ...validated.capture.summary,
            comparison: {
              ...validated.capture.summary.comparison,
              ...(baseRefFallback === undefined ? {} : { baseRefFallback }),
            },
          };
          const parsedSummary = sessionGitSummaryResultSchema.safeParse(enrichedSummary);
          if (!parsedSummary.success || !resultMatches(parsedSummary.data, effectivePayload)) {
            deps.emit(fail(requestId, 'protocol_error', 'Invalid worktree result', false));
            return;
          }
          const enriched = withWorktreeSnapshotCaptureSummary(validated, parsedSummary.data);
          if (enriched === null) {
            deps.emit(fail(requestId, 'protocol_error', 'Invalid worktree result', false));
            return;
          }
          deps.emit({ type: 'worktree.result', requestId, ok: true, result: enriched.capture });
        } else {
          const summary = await captureChanges(session.directory, effectivePayload, environment);
          const enriched: SessionGitSummaryResult = {
            ...summary,
            comparison: {
              ...summary.comparison,
              ...(baseRefFallback === undefined ? {} : { baseRefFallback }),
            },
          };
          const parsed = sessionGitSummaryResultSchema.safeParse(enriched);
          if (!parsed.success || !resultMatches(parsed.data, effectivePayload)) {
            deps.emit(fail(requestId, 'protocol_error', 'Invalid worktree result', false));
            return;
          }
          deps.emit({ type: 'worktree.result', requestId, ok: true, result: parsed.data });
        }
      });
    } catch (error) {
      if (error instanceof WorktreeDeletingError) {
        deps.emit(fail(requestId, 'not_ready', 'Session directory is not attached', false));
        return;
      }
      if (error instanceof WorktreeGitError) {
        deps.log?.(`worktree capture refresh failed: ${messageOf(error)}`);
        deps.emit(fail(requestId, error.code, messageOf(error).slice(0, 4096), error.retryable));
        return;
      }
      deps.log?.(`worktree capture failed: ${messageOf(error)}`);
      deps.emit(fail(requestId, 'capture_failed', messageOf(error).slice(0, 4096), true));
    }
  }

  /**
   * A V2 route answers a snapshot with one capture for each repository, each
   * against its own base. It has no summary-only capture: that is the fallback of
   * a wrapper that predates snapshots, which a V2 route never runs on.
   */
  async function handleGrouped(
    frame: ControlPlaneWorktreeRequestFrame,
    roots: readonly RouteRoot[]
  ): Promise<void> {
    const { requestId, payload } = frame;
    if (frame.type !== 'worktree.snapshot') {
      deps.emit(fail(requestId, 'unsupported', 'A multi-repository route has no summary', false));
      return;
    }
    const context = deps.gitContext?.(frame.session.sessionId) ?? null;
    const environment = environmentFor(context, deps.workload);
    let captured: Awaited<ReturnType<typeof captureRootSnapshotsDetailed>>;
    try {
      captured = await captureRootSnapshotsDetailed({
        roots,
        revision: payload.revision,
        capture:
          environment === undefined
            ? captureSnapshot
            : (directory, rootPayload) => captureSnapshot(directory, rootPayload, environment),
      });
    } catch (error) {
      if (error instanceof WorktreeSnapshotCaptureValidationError) {
        deps.emit(fail(requestId, 'protocol_error', 'Invalid worktree result', false));
        return;
      }
      throw error;
    }
    if (
      captured.totalBytes > MAX_WORKTREE_SNAPSHOT_BYTES ||
      captured.snapshot.repositories.some(
        group => group.capture.summary.revision !== payload.revision
      )
    ) {
      deps.emit(fail(requestId, 'protocol_error', 'Invalid worktree result', false));
      return;
    }
    deps.emit({ type: 'worktree.result', requestId, ok: true, result: captured.snapshot });
  }

  function resultMatches(
    summary: { revision: number; comparison: { baseRef: string } },
    payload: SessionGitSummaryPayload
  ): boolean {
    return (
      summary.revision === payload.revision &&
      (payload.baseRef === undefined || summary.comparison.baseRef === payload.baseRef)
    );
  }

  return { handle };
}
