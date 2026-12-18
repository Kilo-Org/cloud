import { z } from 'zod';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  finalizeWorktreeChangesSnapshot,
  worktreeChangesCaptureSchema,
  worktreeChangesSnapshotSchema,
  worktreeChangesRevisionSchema,
  worktreeFileQuerySchema,
  worktreeFileIdentity,
  worktreeFileRecordSchema,
  type GetWorktreeChangesOutput,
  type GetWorktreeFileOutput,
  type RefreshWorktreeChangesOutput,
  type WorktreeChangesCaptureRequest,
  type WorktreeChangesSnapshot,
  type WorktreeFileRecord,
  type WorktreeSnapshotCapture,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { getSandboxProvider } from '../persistence/session-metadata.js';
import type { AgentSandboxProvider } from '../types.js';
import type { HostedWorkspaceChangeState } from '../shared/hosted-workspace-changes.js';
import { sessionWorkspaceLayout } from '../control-plane/session/workspace-roots.js';
import { ISOLATED_CONTAINER_WORKSPACE_PATH } from '../shared/environment-workspace.js';
import { WORKTREE_CHANGED_EVENT, worktreeChangesBaseRef } from '../shared/worktree-changes-wire.js';
import { parseReportedSnapshot, type RouteRepository } from '../shared/worktree-groups.js';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  worktreeRecoverySchema,
  type WorktreeRecovery,
} from '../shared/worktree-changes-wire.js';

export const WORKTREE_CHANGES_KEY = 'worktree_changes';
export const WORKTREE_FILE_PREFIX = 'worktree_file:';
export const WORKTREE_RECOVERY_KEY = 'worktree_recovery';

const worktreeTextEncoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return worktreeTextEncoder.encode(value).byteLength;
}

const worktreeRecoverySnapshotSchema = z
  .object({
    revision: worktreeChangesRevisionSchema,
    recovery: worktreeRecoverySchema,
  })
  .strict();

/** Result of a control-plane worktree capture. */
export type WorktreeCaptureOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string; retryable: boolean };

export type WorktreeChangesContext = {
  session: { sessionId: string; kiloSessionId: string; directory: string };
  ownerId: string;
  orgId?: string;
  sandboxId: string;
  worktreeId?: NonNullable<SessionMetadata['workspace']>['worktreeId'];
  provider: AgentSandboxProvider;
  repository: { type: string; source: string };
  baseRef?: string;
  /** The explicit repository roots reported by the wrapper. */
  roots?: RouteRepository[];
};

type CaptureTrigger = { generation: number; context?: WorktreeChangesContext };

type WorktreeChangesDependencies = {
  storage: {
    kv: {
      get(key: string): unknown;
      put(
        key: string,
        value:
          | WorktreeChangesSnapshot
          | WorktreeFileRecord
          | z.infer<typeof worktreeRecoverySnapshotSchema>
      ): void;
      delete(key: string): boolean;
      list(options: { prefix: string }): Iterable<[string, unknown]>;
    };
    transactionSync<T>(callback: () => T): T;
  };
  saveSnapshotEvent?(snapshot: WorktreeChangesSnapshot): (() => void) | undefined;
  refreshSnapshot?(
    context: WorktreeChangesContext
  ): Promise<RefreshWorktreeChangesOutput | undefined>;
  readContext(): Promise<WorktreeChangesContext | null>;
  requestCapture(
    context: WorktreeChangesContext,
    payload: WorktreeChangesCaptureRequest,
    operation: 'snapshot' | 'summary'
  ): Promise<WorktreeCaptureOutcome>;
  waitUntil(promise: Promise<unknown>): void;
};

const idleStatusSchema = z.object({ status: z.object({ type: z.literal('idle') }) });

export function worktreeChangesContext(
  metadata: SessionMetadata,
  directory: string
): WorktreeChangesContext | null {
  const sandboxId = metadata.workspace?.sandboxId;
  const kiloSessionId = metadata.auth.kiloSessionId;
  const repository = metadata.repository;
  if (!sandboxId || !kiloSessionId || !repository || !directory) return null;
  const roots =
    metadata.hostedGitHubRepositories || metadata.environment?.repositories
      ? sessionWorkspaceLayout(metadata, ISOLATED_CONTAINER_WORKSPACE_PATH).roots.flatMap(root =>
          root.repository === null
            ? []
            : [
                {
                  directory: root.directory,
                  repoFullName: root.repository.repoFullName,
                  launch: root.launch,
                },
              ]
        )
      : undefined;
  return {
    session: { sessionId: metadata.identity.sessionId, kiloSessionId, directory },
    ownerId: metadata.identity.userId,
    orgId: metadata.identity.orgId,
    sandboxId,
    worktreeId: metadata.workspace?.worktreeId,
    provider: getSandboxProvider(metadata),
    repository: {
      type: repository.type,
      source: repository.type === 'github' ? repository.repo : repository.url,
    },
    // A multi-root route compares each repository with its own base, which the wrapper chooses.
    ...(roots === undefined
      ? { baseRef: worktreeChangesBaseRef(repository.baseBranch) }
      : { roots }),
  };
}

function sameContext(left: WorktreeChangesContext, right: WorktreeChangesContext | null): boolean {
  return right !== null && JSON.stringify(left) === JSON.stringify(right);
}

export function createWorktreeChanges(deps: WorktreeChangesDependencies) {
  let generation = 0;
  let revision = 0;
  let suppressed = false;
  let preparing = false;
  let inFlight: Promise<RefreshWorktreeChangesOutput> | undefined;
  let pending: CaptureTrigger | undefined;
  let pendingInterruption: { generation: number; context: WorktreeChangesContext } | undefined;

  function readSnapshot(): WorktreeChangesSnapshot | null {
    const parsed = worktreeChangesSnapshotSchema.safeParse(
      deps.storage.kv.get(WORKTREE_CHANGES_KEY)
    );
    return parsed.success ? parsed.data : null;
  }

  function listStoredRecords(): Map<string, unknown> {
    const stored = new Map<string, unknown>();
    for (const [key, value] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
      stored.set(key, value);
    }
    return stored;
  }

  function indexManifest(
    snapshot: WorktreeChangesSnapshot
  ): Map<string, WorktreeChangesSnapshot['files'][number]> {
    const listed = new Map<string, WorktreeChangesSnapshot['files'][number]>();
    for (const file of snapshot.files) listed.set(worktreeFileIdentity(file), file);
    return listed;
  }

  function validateRecord(
    listed: WorktreeChangesSnapshot['files'][number],
    value: unknown
  ): WorktreeFileRecord | null {
    const parsed = worktreeFileRecordSchema.safeParse(value);
    if (!parsed.success) return null;
    const record = parsed.data;
    if (
      record.revision !== listed.revision ||
      record.path !== listed.path ||
      record.scope !== listed.scope ||
      (record.content.status === 'available' &&
        record.content.source !== (listed.status === 'deleted' ? 'deleted-original' : 'current'))
    ) {
      return null;
    }
    return record;
  }

  function readStates(
    snapshot: WorktreeChangesSnapshot,
    stored: Map<string, unknown>
  ): HostedWorkspaceChangeState[] {
    return snapshot.files.map(listed => {
      const record = validateRecord(
        listed,
        stored.get(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`)
      );
      if (!record) {
        return {
          path: listed.path,
          ...(listed.scope === undefined ? {} : { scope: listed.scope }),
          revision: listed.revision,
          diff: { status: 'omitted', reason: 'inconsistent' },
          content: { status: 'unavailable', reason: 'inconsistent' },
        };
      }
      return {
        path: record.path,
        ...(record.scope === undefined ? {} : { scope: record.scope }),
        revision: record.revision,
        diff:
          record.diff.status === 'available'
            ? { status: 'available' }
            : { status: 'omitted', reason: record.diff.reason },
        content:
          record.content.status === 'available'
            ? { status: 'available', source: record.content.source }
            : { status: 'unavailable', reason: record.content.reason },
      };
    });
  }

  function readRecovery(loaded?: {
    snapshot: WorktreeChangesSnapshot;
    validated: Map<string, WorktreeFileRecord>;
  }): WorktreeRecovery | undefined {
    const snapshot = loaded?.snapshot ?? readSnapshot();
    if (!snapshot) return undefined;
    const savedRecovery = deps.storage.kv.get(WORKTREE_RECOVERY_KEY);
    if (savedRecovery !== undefined) {
      const parsed = worktreeRecoverySnapshotSchema.safeParse(savedRecovery);
      return parsed.success &&
        parsed.data.revision === snapshot.revision &&
        parsed.data.recovery.files.length > 0
        ? parsed.data.recovery
        : undefined;
    }
    if (snapshot.files.length === 0 || snapshot.files.some(file => file.scope !== undefined))
      return undefined;
    let validated = loaded?.validated;
    if (!validated) {
      const stored = listStoredRecords();
      validated = new Map<string, WorktreeFileRecord>();
      for (const listed of snapshot.files) {
        const record = validateRecord(
          listed,
          stored.get(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`)
        );
        if (record) validated.set(worktreeFileIdentity(listed), record);
      }
    }
    const files: WorktreeRecovery['files'] = snapshot.files.map(file => ({
      path: file.path,
      status: file.status,
    }));
    let remaining = MAX_WORKTREE_CHANGES_BYTES - utf8ByteLength(JSON.stringify({ files }));
    for (const [index, listed] of snapshot.files.entries()) {
      const file = files[index];
      if (!file) continue;
      const record = validated.get(worktreeFileIdentity(listed));
      if (record?.diff.status === 'available') {
        const extra = 9 + utf8ByteLength(JSON.stringify(record.diff.patch));
        if (extra <= remaining) {
          file.patch = record.diff.patch;
          remaining -= extra;
        }
      }
    }
    const parsed = worktreeRecoverySchema.safeParse({ files });
    return parsed.success ? parsed.data : undefined;
  }

  function sameDiff(left: WorktreeFileRecord['diff'], right: WorktreeFileRecord['diff']): boolean {
    if (left.status !== right.status) return false;
    if (left.status === 'available' && right.status === 'available') {
      return left.patch === right.patch;
    }
    if (left.status === 'omitted' && right.status === 'omitted') {
      return left.reason === right.reason;
    }
    return false;
  }

  function sameContent(
    left: WorktreeFileRecord['content'],
    right: WorktreeFileRecord['content']
  ): boolean {
    if (left.status !== right.status) return false;
    if (left.status === 'available' && right.status === 'available') {
      return left.source === right.source && left.text === right.text;
    }
    if (left.status === 'unavailable' && right.status === 'unavailable') {
      return left.reason === right.reason;
    }
    return false;
  }

  function canReuseFileRevision(previous: WorktreeFileRecord, next: WorktreeFileRecord): boolean {
    return (
      (next.diff.status === 'available' || next.content.status === 'available') &&
      sameDiff(previous.diff, next.diff) &&
      sameContent(previous.content, next.content)
    );
  }

  function canSkipFileRecordWrite(
    existingValue: unknown,
    next: WorktreeFileRecord,
    previous: WorktreeChangesSnapshot['files'][number] | undefined
  ): boolean {
    if (!previous) return false;
    const parsed = worktreeFileRecordSchema.safeParse(existingValue);
    if (!parsed.success) return false;
    const existing = parsed.data;
    const expectedSource = previous.status === 'deleted' ? 'deleted-original' : 'current';
    return (
      existing.path === previous.path &&
      existing.scope === previous.scope &&
      existing.revision === previous.revision &&
      (existing.content.status !== 'available' || existing.content.source === expectedSource) &&
      next.path === existing.path &&
      next.scope === existing.scope &&
      next.revision === existing.revision &&
      canReuseFileRevision(existing, next)
    );
  }

  async function capture(trigger: CaptureTrigger): Promise<RefreshWorktreeChangesOutput> {
    let snapshot: WorktreeChangesSnapshot | null = null;
    try {
      snapshot = readSnapshot();
      if (trigger.generation !== generation) return { status: 'failed', snapshot };
      if (suppressed || preparing) return { status: 'offline', snapshot };
      const context = await deps.readContext();
      if (trigger.generation !== generation) return { status: 'failed', snapshot };
      if (!context) return { status: 'offline', snapshot };
      if (trigger.context && !sameContext(trigger.context, context)) {
        return { status: 'failed', snapshot };
      }
      const shared = await deps.refreshSnapshot?.(context);
      if (shared !== undefined) {
        if (trigger.generation !== generation || suppressed || preparing) {
          return { status: 'failed', snapshot: shared.snapshot };
        }
        if (shared.status === 'refreshed' && shared.snapshot) {
          deps.saveSnapshotEvent?.(shared.snapshot)?.();
        }
        return shared;
      }
      revision = Math.max(revision, snapshot?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) return { status: 'failed', snapshot };
      const requestedRevision = revision;
      const payload = {
        revision: requestedRevision,
        ...(context.baseRef ? { baseRef: context.baseRef } : {}),
      };
      let outcome = await deps.requestCapture(context, payload, 'snapshot');
      if (trigger.generation !== generation) return { status: 'failed', snapshot };
      const legacy = !outcome.ok && outcome.code === 'unknown_operation';
      if (legacy) {
        outcome = await deps.requestCapture(context, payload, 'summary');
        if (trigger.generation !== generation) return { status: 'failed', snapshot };
      }
      if (!outcome.ok) {
        return { status: outcome.code === 'not_ready' ? 'offline' : 'failed', snapshot };
      }
      let captured: WorktreeSnapshotCapture;
      let repositories: WorktreeChangesSnapshot['repositories'];
      if (legacy) {
        const parsed = worktreeChangesCaptureSchema.safeParse(outcome.result);
        if (!parsed.success) return { status: 'failed', snapshot };
        captured = { summary: parsed.data, files: [] };
      } else {
        const reported = parseReportedSnapshot(
          outcome.result,
          context.session.directory,
          context.roots
        );
        if (reported === null) return { status: 'failed', snapshot };
        captured = reported.capture;
        repositories = reported.repositories;
      }
      const fallback = captured.summary.comparison.baseRefFallback;
      const comparisonBaseMatches =
        context.baseRef === undefined ||
        captured.summary.comparison.baseRef === context.baseRef ||
        (fallback?.requested === context.baseRef &&
          captured.summary.comparison.baseRef === fallback.used);
      if (
        captured.summary.revision !== requestedRevision ||
        new Set(captured.summary.files.map(worktreeFileIdentity)).size !==
          captured.summary.files.length ||
        !comparisonBaseMatches
      ) {
        return { status: 'failed', snapshot };
      }
      const current = await deps.readContext();
      if (
        suppressed ||
        preparing ||
        trigger.generation !== generation ||
        captured.summary.revision !== revision ||
        !sameContext(context, current)
      ) {
        return { status: 'failed', snapshot };
      }
      const capturedRecords = new Map(
        captured.files.map(file => [worktreeFileIdentity(file), file])
      );
      const persisted = deps.storage.transactionSync(() => {
        const stored = listStoredRecords();
        const previousListed = snapshot ? indexManifest(snapshot) : undefined;
        const selectedFiles = captured.summary.files.map(file => {
          const identity = worktreeFileIdentity(file);
          const capturedRecord = capturedRecords.get(identity);
          const previous = previousListed?.get(identity);
          const previousRecord =
            previous && capturedRecord
              ? validateRecord(previous, stored.get(`${WORKTREE_FILE_PREFIX}${identity}`))
              : null;
          const selectedRevision =
            previous &&
            previousRecord &&
            capturedRecord &&
            canReuseFileRevision(previousRecord, capturedRecord)
              ? previous.revision
              : requestedRevision;
          return { ...file, revision: selectedRevision };
        });
        const saved = finalizeWorktreeChangesSnapshot({
          ...captured.summary,
          schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
          capturedAt: new Date().toISOString(),
          files: selectedFiles,
          ...(repositories === undefined ? {} : { repositories }),
        });
        if (!saved) return null;
        const retainedRevisions = new Map(
          saved.files.map(file => [worktreeFileIdentity(file), file.revision])
        );
        const records = captured.files.flatMap(file => {
          const selectedRevision = retainedRevisions.get(worktreeFileIdentity(file));
          return selectedRevision === undefined ? [] : [{ ...file, revision: selectedRevision }];
        });
        const keys = new Set(
          records.map(file => `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file)}`)
        );
        for (const key of stored.keys()) {
          if (!keys.has(key)) deps.storage.kv.delete(key);
        }
        for (const file of records) {
          const identity = worktreeFileIdentity(file);
          const key = `${WORKTREE_FILE_PREFIX}${identity}`;
          if (canSkipFileRecordWrite(stored.get(key), file, previousListed?.get(identity))) {
            continue;
          }
          deps.storage.kv.put(key, file);
        }
        deps.storage.kv.put(WORKTREE_CHANGES_KEY, saved);
        if (captured.recovery === undefined) deps.storage.kv.delete(WORKTREE_RECOVERY_KEY);
        else
          deps.storage.kv.put(WORKTREE_RECOVERY_KEY, {
            revision: saved.revision,
            recovery: captured.recovery,
          });
        return { saved, broadcast: deps.saveSnapshotEvent?.(saved) };
      });
      if (!persisted) return { status: 'failed', snapshot };
      persisted.broadcast?.();
      return { status: 'refreshed', snapshot: persisted.saved };
    } catch {
      return { status: 'failed', snapshot };
    }
  }

  function start(trigger: CaptureTrigger): Promise<RefreshWorktreeChangesOutput> {
    if (inFlight) return inFlight;
    inFlight = Promise.resolve().then(async () => {
      try {
        let next = trigger;
        while (true) {
          const result = await capture(next);
          const trailing = pending;
          pending = undefined;
          if (!trailing) return result;
          next = trailing;
        }
      } finally {
        inFlight = undefined;
      }
    });
    return inFlight;
  }

  function schedule(context: WorktreeChangesContext): void {
    if (suppressed || preparing) return;
    const trigger = { generation, context };
    if (inFlight) pending = trigger;
    deps.waitUntil(start(trigger));
  }

  function invalidate(): void {
    generation++;
    pending = undefined;
    pendingInterruption = undefined;
  }

  return {
    saved():
      | {
          snapshot: WorktreeChangesSnapshot;
          files: WorktreeFileRecord[];
          recovery?: WorktreeRecovery;
        }
      | undefined {
      const snapshot = readSnapshot();
      if (!snapshot) return undefined;
      const stored = listStoredRecords();
      const validated = new Map<string, WorktreeFileRecord>();
      const files: WorktreeFileRecord[] = [];
      for (const listed of snapshot.files) {
        const identity = worktreeFileIdentity(listed);
        const record = validateRecord(listed, stored.get(`${WORKTREE_FILE_PREFIX}${identity}`));
        if (record) {
          validated.set(identity, record);
          files.push(record);
        }
      }
      const recovery = readRecovery({ snapshot, validated });
      return {
        snapshot,
        files,
        ...(recovery === undefined ? {} : { recovery }),
      };
    },
    recovery(): WorktreeRecovery | undefined {
      if (suppressed) return undefined;
      return readRecovery();
    },
    savedStates(): {
      snapshot: WorktreeChangesSnapshot | null;
      states: HostedWorkspaceChangeState[];
    } {
      const snapshot = readSnapshot();
      return {
        snapshot,
        states: snapshot === null ? [] : readStates(snapshot, listStoredRecords()),
      };
    },
    async get(): Promise<GetWorktreeChangesOutput> {
      return { snapshot: readSnapshot() };
    },

    getFile(input: unknown): GetWorktreeFileOutput {
      const query = worktreeFileQuerySchema.safeParse(input);
      if (!query.success) throw new Error('Invalid worktree file query');
      if (suppressed) return { status: 'not_captured' };
      return deps.storage.transactionSync((): GetWorktreeFileOutput => {
        const snapshot = readSnapshot();
        if (!snapshot) return { status: 'not_captured' };
        const identity = worktreeFileIdentity(query.data);
        const listed = snapshot.files.find(file => worktreeFileIdentity(file) === identity);
        if (!listed) return { status: 'no_longer_listed', currentRevision: snapshot.revision };
        if (listed.revision !== query.data.expectedRevision)
          return { status: 'stale', currentRevision: listed.revision };
        const record = validateRecord(
          listed,
          deps.storage.kv.get(`${WORKTREE_FILE_PREFIX}${identity}`)
        );
        if (!record) return { status: 'not_captured' };
        return {
          status: record.diff.status,
          file: record,
          capturedAt: snapshot.capturedAt,
          comparison: snapshot.comparison,
        };
      });
    },

    refresh(): Promise<RefreshWorktreeChangesOutput> {
      return start({ generation });
    },

    beginPreparation(): number {
      invalidate();
      preparing = true;
      return generation;
    },

    finishPreparation(preparationGeneration: number): void {
      if (preparationGeneration === generation) preparing = false;
    },

    attached(preparationGeneration: number, context: WorktreeChangesContext | null): void {
      if (preparationGeneration !== generation || suppressed) return;
      preparing = false;
      if (context) schedule(context);
    },

    markInterrupted(context: WorktreeChangesContext | null): void {
      if (context && !suppressed && !preparing) pendingInterruption = { generation, context };
    },

    onEvent(
      context: WorktreeChangesContext | null,
      eventKiloSessionId: string | undefined,
      type: string,
      properties: Record<string, unknown>
    ): void {
      if (!context || eventKiloSessionId !== context.session.kiloSessionId) return;
      if (type === WORKTREE_CHANGED_EVENT) {
        schedule(context);
        return;
      }
      const terminal =
        type === 'session.turn.close' ||
        type === 'session.error' ||
        type === 'session.message.outcome';
      const interruptionSettled =
        pendingInterruption?.generation === generation &&
        sameContext(pendingInterruption.context, context) &&
        (type === 'session.idle' ||
          (type === 'session.status' && idleStatusSchema.safeParse(properties).success));
      if (!terminal && !interruptionSettled) return;
      pendingInterruption = undefined;
      schedule(context);
    },

    suppress(): void {
      suppressed = true;
      invalidate();
    },

    purge(): void {
      deps.storage.kv.delete(WORKTREE_CHANGES_KEY);
      deps.storage.kv.delete(WORKTREE_RECOVERY_KEY);
      for (const [key] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
        deps.storage.kv.delete(key);
      }
    },
  };
}
