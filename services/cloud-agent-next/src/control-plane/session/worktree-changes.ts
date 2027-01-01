import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  WorktreeChangesSnapshot,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { SessionEventQueries } from './event-queries.js';
import { ingestKiloSessionId } from '../../sandbox-session/control-plane-ingest.js';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import {
  classifyWorktreeChangesEvent,
  createWorktreeChanges,
  worktreeChangesContext,
  type WorktreeChangesRefreshRequest,
  type WorktreeChangesRefreshResult,
} from '../../sandbox-session/worktree-changes.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneWorktreeCaptureInput,
} from '../../shared/control-plane-protocol.js';
import { WORKTREE_CHANGES_READY_EVENT } from '../../shared/worktree-changes-wire.js';
import type { SessionId } from '../../types/ids.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { SandboxControlV2 } from '../sandbox/sandbox-do.js';
import type { SharedWorktreeChangesInput } from '../sandbox/worktree-changes.js';
import type { WorktreeRecovery } from '../../shared/worktree-changes-wire.js';
import type { HostedWorkspaceChangeState } from '../../shared/hosted-workspace-changes.js';

export type { WorktreeChangesRefreshRequest, WorktreeChangesRefreshResult };

export type WorktreeChangeStates = {
  snapshot: WorktreeChangesSnapshot | null;
  states: HostedWorkspaceChangeState[];
};

export type SharedWorktreeChangesPeer = Pick<
  SandboxControlV2,
  | 'getWorktreeChanges'
  | 'getWorktreeFile'
  | 'getWorktreeChangeStates'
  | 'refreshWorktreeChanges'
  | 'getWorktreeRecovery'
>;

export type ControlPlaneWorktreeChangesDeps = {
  storage: DurableObjectStorage;
  sessionId: SessionId;
  eventQueries: SessionEventQueries;
  broadcast: (event: StoredEvent) => void;
  getMetadata: () => SessionMetadata | null;
  /** The registered route directory, set at registration (spec §3). */
  getDirectory: () => string | undefined;
  getSharedPeer: (sandboxId: string) => SharedWorktreeChangesPeer | null;
  /** Forwards one capture request to the Sandbox DO (spec §10). */
  capture: (
    sandboxId: string,
    input: ControlPlaneWorktreeCaptureInput
  ) => Promise<ControlPlaneControlResult>;
  waitUntil: (promise: Promise<unknown>) => void;
};

/**
 * The V2 Session DO's worktree-changes projection. It reuses the transport-
 * neutral manager (`sandbox-session/worktree-changes.ts`) and supplies the new
 * control-plane request path plus the shared event log (spec §10, plan B10).
 */
export function createControlPlaneWorktreeChanges(deps: ControlPlaneWorktreeChangesDeps) {
  let seededWorktree: string | undefined;
  const seeding = new Map<string, Promise<GetWorktreeChangesOutput | undefined>>();
  function context() {
    const metadata = deps.getMetadata();
    if (metadata === null) return null;
    const directory = deps.getDirectory() ?? metadata.workspace?.workspacePath;
    if (directory === undefined) return null;
    return worktreeChangesContext(metadata, directory);
  }

  function saveReadyEvent(revision: number): (() => void) | undefined {
    const payload = JSON.stringify({ revision });
    const timestamp = Date.now();
    const id = deps.eventQueries.insertUnique({
      executionId: '',
      sessionId: deps.sessionId,
      streamEventType: WORKTREE_CHANGES_READY_EVENT,
      payload,
      timestamp,
      entityId: `worktree-changes/${revision}`,
    });
    if (id === null) return undefined;
    return () => {
      try {
        deps.broadcast({
          id,
          execution_id: '',
          session_id: deps.sessionId,
          stream_event_type: WORKTREE_CHANGES_READY_EVENT,
          payload,
          timestamp,
        });
      } catch {
        // Best effort: a missed broadcast is replayed from the event log.
      }
    };
  }

  const manager = createWorktreeChanges({
    storage: deps.storage,
    readContext: async () => context(),
    saveSnapshotEvent: snapshot => saveReadyEvent(snapshot.revision),
    refreshSnapshot: async (current, request) => {
      if (!current.worktreeId) return undefined;
      return shared(current, async (peer, input, migrated) => {
        const result = await peer.refreshWorktreeChanges(input, request);
        if (
          result.status !== 'refreshed' &&
          result.snapshot === null &&
          migrated !== undefined &&
          !request?.includeChangeStates
        ) {
          return { ...result, snapshot: migrated.snapshot };
        }
        return result;
      });
    },
    requestCapture: async (worktreeContext, payload, operation) => {
      const sandboxId = worktreeContext.sandboxId;
      try {
        const result = await deps.capture(sandboxId, {
          operation,
          session: worktreeContext.session,
          payload,
        });
        return result.ok
          ? { ok: true, result: result.result }
          : {
              ok: false,
              code: result.error.code,
              message: result.error.message,
              retryable: result.error.retryable,
            };
      } catch {
        // An unreachable Sandbox DO is "no information" (offline), not a
        // failed capture: the previous snapshot is kept and retried later.
        return {
          ok: false,
          code: 'not_ready',
          message: 'Worktree capture failed',
          retryable: true,
        };
      }
    },
    waitUntil: deps.waitUntil,
  });

  function seedLegacyWorktree(
    current: NonNullable<ReturnType<typeof context>>,
    peer: SharedWorktreeChangesPeer
  ): Promise<GetWorktreeChangesOutput | undefined> {
    const worktreeId = current.worktreeId;
    if (!worktreeId) return Promise.resolve(undefined);
    const pending = seeding.get(worktreeId);
    if (pending) return pending;
    const promise = (async () => {
      const saved = manager.saved();
      let migrated: GetWorktreeChangesOutput | undefined;
      if (saved !== undefined) {
        migrated = await peer.getWorktreeChanges({ context: current, saved });
        deps.storage.transactionSync(() => manager.purge());
      }
      seededWorktree = worktreeId;
      return migrated;
    })();
    seeding.set(worktreeId, promise);
    const settle = () => {
      if (seeding.get(worktreeId) === promise) seeding.delete(worktreeId);
    };
    void promise.then(settle, settle);
    return promise;
  }

  async function shared<T>(
    current: NonNullable<ReturnType<typeof context>>,
    operation: (
      peer: SharedWorktreeChangesPeer,
      input: SharedWorktreeChangesInput,
      migrated: GetWorktreeChangesOutput | undefined
    ) => Promise<T>
  ): Promise<T> {
    const peer = deps.getSharedPeer(current.sandboxId);
    if (!peer) throw new Error('Sandbox is not available');
    let migrated: GetWorktreeChangesOutput | undefined;
    if (current.worktreeId && seededWorktree !== current.worktreeId) {
      migrated = await seedLegacyWorktree(current, peer);
    }
    return operation(peer, { context: current, saved: undefined }, migrated);
  }

  return {
    ready(revision: number): void {
      saveReadyEvent(revision)?.();
    },
    async recovery(): Promise<WorktreeRecovery | undefined> {
      const current = context();
      if (current?.worktreeId)
        return shared(current, (peer, input) => peer.getWorktreeRecovery(input));
      return manager.recovery();
    },
    get(): Promise<GetWorktreeChangesOutput> {
      const current = context();
      if (current?.worktreeId)
        return shared(current, async (peer, input, migrated) => {
          return migrated ?? peer.getWorktreeChanges(input);
        });
      return manager.get();
    },
    async getFile(query: unknown): Promise<GetWorktreeFileOutput> {
      const current = context();
      if (current?.worktreeId)
        return shared(current, (peer, input) => peer.getWorktreeFile(input, query));
      return manager.getFile(query);
    },
    async changeStates(options: { seedLegacy?: boolean } = {}): Promise<WorktreeChangeStates> {
      const current = context();
      if (current?.worktreeId) {
        if (options.seedLegacy !== false) {
          return shared(current, (peer, input) => peer.getWorktreeChangeStates(input));
        }
        const peer = deps.getSharedPeer(current.sandboxId);
        if (!peer) throw new Error('Sandbox is not available');
        if (seededWorktree !== current.worktreeId) {
          const local = manager.savedStates();
          if (local.snapshot !== null) return local;
        }
        return peer.getWorktreeChangeStates({ context: current, saved: undefined });
      }
      return manager.savedStates();
    },
    async refresh(request?: WorktreeChangesRefreshRequest): Promise<WorktreeChangesRefreshResult> {
      const result = await manager.refresh(request);
      const current = context();
      if (current?.worktreeId && result.status !== 'refreshed' && result.snapshot === null) {
        if (request?.includeChangeStates) {
          const saved = await shared(current, (peer, input) => peer.getWorktreeChangeStates(input));
          return { ...result, snapshot: saved.snapshot, states: saved.states };
        }
        const saved = await shared(current, async (peer, input, migrated) => {
          return migrated ?? peer.getWorktreeChanges(input);
        });
        return { ...result, snapshot: saved.snapshot };
      }
      return result;
    },
    /**
     * A `session.*` event carries its own kilo session id; child-session events
     * (a different id) must never start a capture for this session.
     */
    onEvent(type: string, properties: Record<string, unknown>): void {
      if (classifyWorktreeChangesEvent(type) === null) return;
      manager.onEvent(context(), ingestKiloSessionId(type, properties), type, properties);
    },
    /** A wrapper outcome has no session id of its own; it belongs to this route. */
    onOutcome(properties: Record<string, unknown>): void {
      const current = context();
      manager.onEvent(
        current,
        current?.session.kiloSessionId,
        'session.message.outcome',
        properties
      );
    },
    beginPreparation(): number {
      return manager.beginPreparation();
    },
    finishPreparation(preparationGeneration: number): void {
      manager.finishPreparation(preparationGeneration);
    },
    attached(preparationGeneration: number): void {
      manager.attached(preparationGeneration, context());
    },
    markInterrupted(): void {
      manager.markInterrupted(context());
    },
    suppress(): void {
      manager.suppress();
    },
  };
}

export type ControlPlaneWorktreeChanges = ReturnType<typeof createControlPlaneWorktreeChanges>;
