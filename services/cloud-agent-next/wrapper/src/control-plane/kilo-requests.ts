import type {
  ControlPlaneKiloRequestFrame,
  ControlPlaneNativeOperation,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  CONTROL_PLANE_KILO_MESSAGE_LIMIT,
  CONTROL_PLANE_KILO_RESULT_MAX_BYTES,
} from '../../../src/shared/control-plane-protocol.js';
import { UnsupportedOperationError, type HarnessReads } from './harness.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';
import { rootPathPrefix } from '../../../src/shared/environment-workspace.js';
import {
  type SessionGitSummaryPayload,
  type ValidatedWorktreeSnapshotCapture,
  type WorktreeSnapshotCapture,
} from '../../../src/shared/worktree-changes-wire.js';
import { collectWorktreeSnapshotValidated } from '../control/worktree-changes.js';
import { WorktreeFileCaptureError } from '../control/worktree-file-capture.js';
import { runDirectoryOperation, WorktreeDeletingError } from '../control/worktree-operations.js';
import { captureRootSnapshotsDetailed, snapshotFileDiffs } from './root-changes.js';
import type { WorkloadIdentity } from './workload-identity.js';
import { hasEnvironmentRoots, type RouteRoot } from './workspace-roots.js';

/**
 * Handles the Sandbox DO's allowlisted native read requests inside the
 * control-plane wrapper (spec §10). The wrapper owns no policy here: Cloud has
 * already authorized the session and admission stays on the Session DO. This
 * adapter resolves the prepared route's runtime, performs exactly one named
 * native read, bounds the result, and emits one `kilo.result`. It never accepts
 * a URL, method or path, so hosted live routing cannot become a sandbox tunnel.
 */

/** Bound on one native read, below the Sandbox DO's 30 s request budget. */
export const KILO_REQUEST_TIMEOUT_MS = 20_000;

export type ControlPlaneKiloRequestsDeps = {
  emit: (frame: ControlPlaneWrapperFrame) => void;
  /** Runtime identity of a prepared route, or null while it is not attached. */
  preparedRoute: (
    sessionId: string
  ) => { runtimeKey: string; directory: string; roots?: readonly RouteRoot[] } | null;
  /** The live native client for one runtime key, or null when it is gone. */
  clientFor: (runtimeKey: string) => HarnessReads | null;
  captureSnapshot?: (
    directory: string,
    payload: SessionGitSummaryPayload,
    signal: AbortSignal
  ) => Promise<WorktreeSnapshotCapture>;
  /** Unprivileged workload identity to drop privileges to when invoking git. */
  workload?: WorkloadIdentity;
  log?: (message: string) => void;
  onDiagnostic?: ControlDiagnosticReporter;
  timeoutMs?: number;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bounded(operation: ControlPlaneNativeOperation, value: unknown): unknown {
  if (operation.name !== 'session.messages') return value;
  if (!Array.isArray(value)) return value;
  const limit = operation.limit ?? CONTROL_PLANE_KILO_MESSAGE_LIMIT;
  return value.length <= limit ? value : value.slice(value.length - limit);
}

export function createControlPlaneKiloRequests(deps: ControlPlaneKiloRequestsDeps): {
  handle(frame: ControlPlaneKiloRequestFrame): Promise<void>;
} {
  const timeoutMs = deps.timeoutMs ?? KILO_REQUEST_TIMEOUT_MS;
  const captureSnapshot: (
    directory: string,
    payload: SessionGitSummaryPayload,
    signal: AbortSignal
  ) => Promise<WorktreeSnapshotCapture | ValidatedWorktreeSnapshotCapture> =
    deps.captureSnapshot ??
    ((directory, payload, signal) =>
      collectWorktreeSnapshotValidated(
        directory,
        payload,
        undefined,
        signal,
        deps.workload === undefined ? undefined : { workload: deps.workload }
      ));

  function fail(
    requestId: string,
    code: string,
    message: string,
    retryable: boolean
  ): ControlPlaneWrapperFrame {
    return { type: 'kilo.result', requestId, ok: false, error: { code, message, retryable } };
  }

  async function run(
    client: HarnessReads,
    directory: string,
    { sessionId, kiloSessionId }: ControlPlaneKiloRequestFrame['session'],
    operation: ControlPlaneNativeOperation,
    signal: AbortSignal,
    roots: readonly RouteRoot[] | undefined
  ): Promise<unknown> {
    switch (operation.name) {
      case 'session.get':
        return client.getSessionDetails(kiloSessionId, directory, signal);
      case 'session.messages':
        if (!client.getRecentSessionMessages) throw new UnsupportedOperationError();
        return client.getRecentSessionMessages(kiloSessionId, directory, signal);
      case 'session.status': {
        const statuses = await client.getSessionStatuses(directory, signal);
        const status = statuses[kiloSessionId];
        return status === undefined ? {} : { [kiloSessionId]: status };
      }
      case 'session.todo':
        return client.getSessionTodos(kiloSessionId, directory, signal);
      case 'session.background':
        if (!client.getBackgroundActivity) throw new UnsupportedOperationError();
        return client.getBackgroundActivity(kiloSessionId, directory, signal);
      case 'session.board':
        if (!client.getAgentBoard) throw new UnsupportedOperationError();
        return client.getAgentBoard(kiloSessionId, directory, signal, (event, fields) =>
          deps.onDiagnostic?.(event, { ...fields, sessionId })
        );
      case 'session.diff': {
        const nativeDiff = await client.getSessionDiff(kiloSessionId, directory, signal);
        if (!Array.isArray(nativeDiff))
          throw new Error('Native session diff returned an invalid array');
        if (nativeDiff.length > 0) return nativeDiff;
        // Cloud runtimes disable Kilo snapshots; reuse the bounded worktree patches instead.
        return runDirectoryOperation(directory, async () => {
          if (roots !== undefined && hasEnvironmentRoots(roots)) {
            // A V2 route compares each repository with its own base; the base of the request is the launch repository's.
            const { snapshot } = await captureRootSnapshotsDetailed({
              roots,
              revision: 1,
              capture: (rootDirectory, payload) => captureSnapshot(rootDirectory, payload, signal),
            });
            return snapshot.repositories.flatMap(({ directory: rootDirectory, capture }) =>
              snapshotFileDiffs(capture, rootPathPrefix(directory, rootDirectory), true)
            );
          }
          const capture = await captureSnapshot(
            directory,
            { revision: 1, baseRef: operation.baseRef },
            signal
          );
          return snapshotFileDiffs(capture, '');
        });
      }
      case 'question.list': {
        const questions = await client.getQuestions(directory, signal);
        return questions.filter(question => question.sessionID === kiloSessionId);
      }
      case 'permission.list': {
        const permissions = await client.getPermissions(directory, signal);
        return permissions.filter(permission => permission.sessionID === kiloSessionId);
      }
    }
  }

  async function handle(frame: ControlPlaneKiloRequestFrame): Promise<void> {
    const { requestId, session, operation } = frame;
    const route = deps.preparedRoute(session.sessionId);
    if (route === null || route.directory !== session.directory) {
      deps.emit(fail(requestId, 'not_ready', 'Session directory is not attached', false));
      return;
    }
    const client = deps.clientFor(route.runtimeKey);
    if (client === null) {
      deps.emit(fail(requestId, 'not_ready', 'Native runtime is not available', false));
      return;
    }
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const result = bounded(
        operation,
        await run(client, route.directory, session, operation, signal, route.roots)
      );
      const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
      if (bytes > CONTROL_PLANE_KILO_RESULT_MAX_BYTES) {
        deps.emit(
          fail(requestId, 'too_large', 'Native response exceeds the public response budget', false)
        );
        return;
      }
      deps.emit({ type: 'kilo.result', requestId, ok: true, result });
    } catch (error) {
      if (signal.aborted) {
        deps.emit(fail(requestId, 'timeout', 'Native request timed out', true));
        return;
      }
      if (
        error instanceof WorktreeFileCaptureError &&
        ['too_large', 'line_limit', 'budget_exhausted'].includes(error.reason)
      ) {
        deps.emit(
          fail(requestId, 'too_large', 'Native response exceeds the public response budget', false)
        );
        return;
      }
      if (error instanceof UnsupportedOperationError) {
        deps.emit(
          fail(
            requestId,
            'unsupported',
            `${operation.name} is not supported by this runtime`,
            false
          )
        );
        return;
      }
      if (error instanceof WorktreeDeletingError) {
        deps.emit(fail(requestId, 'not_ready', 'Session directory is not attached', false));
        return;
      }
      deps.log?.(`native request ${operation.name} failed: ${messageOf(error)}`);
      deps.emit(fail(requestId, 'native_failed', messageOf(error).slice(0, 4096), true));
    }
  }

  return { handle };
}
