import { z } from 'zod';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  finalizeWorktreeChangesSnapshot,
  worktreeChangesSnapshotSchema,
  worktreeChangesRevisionSchema,
  worktreeFileQuerySchema,
  worktreeFileIdentity,
  selectWorktreeChangesFile,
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
  MAX_WORKTREE_CHANGES_FILES,
  sessionGitSummaryResultSchema,
  worktreeFileRecordSchema,
  worktreeRecoverySchema,
  type WorktreeRecovery,
} from '../shared/worktree-changes-wire.js';

export const WORKTREE_CHANGES_KEY = 'worktree_changes';
export const WORKTREE_FILE_PREFIX = 'worktree_file:';
export const WORKTREE_RECOVERY_KEY = 'worktree_recovery';

const worktreeTextEncoder = new TextEncoder();

// Room for the maximum file set plus snapshot entries in a shared cache.
export const WORKTREE_READ_CACHE_MAX_ENTRIES = MAX_WORKTREE_CHANGES_FILES + 64;
export const WORKTREE_READ_CACHE_TTL_MS = 5_000;

type WorktreeSnapshotCacheEntry = {
  kind: 'snapshot';
  rawSnapshot: unknown;
  value: WorktreeChangesSnapshot;
  expiresAt: number;
};

type WorktreeRecordStamp = {
  schemaVersion: unknown;
  revision: unknown;
  path: unknown;
  scope: unknown;
  diffStatus: unknown;
  diffReason: unknown;
  patchLength: number;
  contentStatus: unknown;
  contentSource: unknown;
  contentReason: unknown;
  textLength: number;
};

type WorktreeRecordCacheEntry = {
  kind: 'record';
  value: HostedWorkspaceChangeState;
  stamp: WorktreeRecordStamp;
  expiresAt: number;
};

type WorktreeReadCacheEntry = WorktreeSnapshotCacheEntry | WorktreeRecordCacheEntry;

export type WorktreeReadCache = {
  getSnapshot(key: string, raw: unknown): WorktreeChangesSnapshot | undefined;
  setSnapshot(key: string, raw: unknown, value: WorktreeChangesSnapshot): void;
  getRecordState(key: string, raw: unknown): HostedWorkspaceChangeState | undefined;
  setRecordState(key: string, raw: unknown, value: HostedWorkspaceChangeState): void;
  delete(key: string): void;
  deletePrefix(prefix: string): void;
};

function cloneComparison(
  comparison: WorktreeChangesSnapshot['comparison']
): WorktreeChangesSnapshot['comparison'] {
  return {
    ...comparison,
    ...(comparison.baseRefFallback === undefined
      ? {}
      : { baseRefFallback: { ...comparison.baseRefFallback } }),
  };
}

function cloneSnapshot(snapshot: WorktreeChangesSnapshot): WorktreeChangesSnapshot {
  return {
    ...snapshot,
    comparison: cloneComparison(snapshot.comparison),
    files: snapshot.files.map(file => ({ ...file })),
    ...(snapshot.repositories === undefined
      ? {}
      : {
          repositories: snapshot.repositories.map(repository => ({
            ...repository,
            comparison: cloneComparison(repository.comparison),
          })),
        }),
  };
}

function cloneChangeState(state: HostedWorkspaceChangeState): HostedWorkspaceChangeState {
  return {
    path: state.path,
    ...(state.scope === undefined ? {} : { scope: state.scope }),
    revision: state.revision,
    diff: { ...state.diff },
    content: { ...state.content },
  };
}

function clonePlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = clonePlain(item);
    }
    return result;
  }
  return value;
}

function samePlain(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => samePlain(item, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter(key => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter(key => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      key =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        samePlain(leftRecord[key], rightRecord[key])
    );
  }
  return false;
}

function recordStamp(raw: unknown): WorktreeRecordStamp | null {
  if (typeof raw !== 'object' || raw === null) return null;
  try {
    const record = raw as {
      schemaVersion?: unknown;
      revision?: unknown;
      path?: unknown;
      scope?: unknown;
      diff?: { status?: unknown; reason?: unknown; patch?: unknown };
      content?: { status?: unknown; source?: unknown; reason?: unknown; text?: unknown };
    };
    const patch = record.diff?.status === 'available' ? record.diff.patch : undefined;
    const text = record.content?.status === 'available' ? record.content.text : undefined;
    return {
      schemaVersion: record.schemaVersion,
      revision: record.revision,
      path: record.path,
      scope: record.scope,
      diffStatus: record.diff?.status,
      diffReason: record.diff?.reason,
      patchLength: typeof patch === 'string' ? patch.length : -1,
      contentStatus: record.content?.status,
      contentSource: record.content?.source,
      contentReason: record.content?.reason,
      textLength: typeof text === 'string' ? text.length : -1,
    };
  } catch {
    return null;
  }
}

function sameRecordStamp(left: WorktreeRecordStamp, right: WorktreeRecordStamp): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.revision === right.revision &&
    left.path === right.path &&
    left.scope === right.scope &&
    left.diffStatus === right.diffStatus &&
    left.diffReason === right.diffReason &&
    left.patchLength === right.patchLength &&
    left.contentStatus === right.contentStatus &&
    left.contentSource === right.contentSource &&
    left.contentReason === right.contentReason &&
    left.textLength === right.textLength
  );
}

/**
 * A bounded, expiring cache of validated saved snapshots and compact record
 * projections. Snapshot entries match the exact raw storage value, record
 * entries match their validated metadata stamp, and every successful write or
 * purge invalidates them.
 */
export function createWorktreeReadCache(): WorktreeReadCache {
  const entries = new Map<string, WorktreeReadCacheEntry>();

  function remove(key: string): void {
    entries.delete(key);
  }

  function put(key: string, entry: WorktreeReadCacheEntry): void {
    entries.delete(key);
    if (entries.size >= WORKTREE_READ_CACHE_MAX_ENTRIES) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    entries.set(key, entry);
  }

  function live(key: string): WorktreeReadCacheEntry | undefined {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() >= entry.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  }

  return {
    getSnapshot(key, raw) {
      const entry = live(key);
      if (entry?.kind !== 'snapshot') return undefined;
      if (!samePlain(raw, entry.rawSnapshot)) {
        remove(key);
        return undefined;
      }
      return cloneSnapshot(entry.value);
    },
    setSnapshot(key, raw, value) {
      put(key, {
        kind: 'snapshot',
        rawSnapshot: clonePlain(raw),
        value: cloneSnapshot(value),
        expiresAt: Date.now() + WORKTREE_READ_CACHE_TTL_MS,
      });
    },
    getRecordState(key, raw) {
      const entry = live(key);
      if (entry?.kind !== 'record') return undefined;
      const stamp = recordStamp(raw);
      if (stamp === null || !sameRecordStamp(entry.stamp, stamp)) {
        remove(key);
        return undefined;
      }
      return cloneChangeState(entry.value);
    },
    setRecordState(key, raw, value) {
      const stamp = recordStamp(raw);
      if (stamp === null) return;
      put(key, {
        kind: 'record',
        value: cloneChangeState(value),
        stamp,
        expiresAt: Date.now() + WORKTREE_READ_CACHE_TTL_MS,
      });
    },
    delete: remove,
    deletePrefix(prefix) {
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    },
  };
}

export function readCachedWorktreeSnapshot(
  cache: WorktreeReadCache,
  key: string,
  raw: unknown
): WorktreeChangesSnapshot | null {
  if (raw === undefined) {
    cache.delete(key);
    return null;
  }
  const hit = cache.getSnapshot(key, raw);
  if (hit !== undefined) return hit;
  const parsed = worktreeChangesSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    cache.delete(key);
    return null;
  }
  cache.setSnapshot(key, raw, parsed.data);
  return parsed.data;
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
  readCache?: WorktreeReadCache;
  cachePrefix?: string;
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

export type WorktreeChangesEventKind = 'worktree-change' | 'terminal' | 'idle' | 'status';

/** Classifies manager triggers so the Session DO prefilter and scheduling agree. */
export function classifyWorktreeChangesEvent(type: string): WorktreeChangesEventKind | null {
  switch (type) {
    case WORKTREE_CHANGED_EVENT:
      return 'worktree-change';
    case 'session.turn.close':
    case 'session.error':
    case 'session.message.outcome':
      return 'terminal';
    case 'session.idle':
      return 'idle';
    case 'session.status':
      return 'status';
    default:
      return null;
  }
}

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
  const readCache = deps.readCache ?? createWorktreeReadCache();
  const cachePrefix = deps.cachePrefix ?? '';
  const snapshotCacheKey = `${cachePrefix}${WORKTREE_CHANGES_KEY}`;
  const recordCachePrefix = `${cachePrefix}${WORKTREE_FILE_PREFIX}`;

  function readSnapshot(): WorktreeChangesSnapshot | null {
    return readCachedWorktreeSnapshot(
      readCache,
      snapshotCacheKey,
      deps.storage.kv.get(WORKTREE_CHANGES_KEY)
    );
  }

  function parseRecord(value: unknown): WorktreeFileRecord | null {
    const parsed = worktreeFileRecordSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  }

  function projectRecord(record: WorktreeFileRecord): HostedWorkspaceChangeState {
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
  }

  function parseRecordState(identity: string, value: unknown): HostedWorkspaceChangeState | null {
    const key = `${recordCachePrefix}${identity}`;
    const cached = readCache.getRecordState(key, value);
    if (cached !== undefined) return cached;
    const parsed = worktreeFileRecordSchema.safeParse(value);
    if (!parsed.success) {
      readCache.delete(key);
      return null;
    }
    const state = projectRecord(parsed.data);
    readCache.setRecordState(key, value, state);
    return state;
  }

  function matchesListed(
    listed: WorktreeChangesSnapshot['files'][number],
    record: WorktreeFileRecord
  ): boolean {
    return (
      record.revision === listed.revision &&
      record.path === listed.path &&
      record.scope === listed.scope &&
      (record.content.status !== 'available' ||
        record.content.source === (listed.status === 'deleted' ? 'deleted-original' : 'current'))
    );
  }

  function listRecords(): Map<string, WorktreeFileRecord | null> {
    const records = new Map<string, WorktreeFileRecord | null>();
    for (const [key, value] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
      records.set(key.slice(WORKTREE_FILE_PREFIX.length), parseRecord(value));
    }
    return records;
  }

  function findRecord(
    listed: WorktreeChangesSnapshot['files'][number],
    records: Map<string, WorktreeFileRecord | null>
  ): WorktreeFileRecord | null {
    const record = records.get(worktreeFileIdentity(listed)) ?? null;
    return record && matchesListed(listed, record) ? record : null;
  }

  function matchesListedState(
    listed: WorktreeChangesSnapshot['files'][number],
    state: HostedWorkspaceChangeState
  ): boolean {
    return (
      state.revision === listed.revision &&
      state.path === listed.path &&
      state.scope === listed.scope &&
      (state.content.status !== 'available' ||
        state.content.source === (listed.status === 'deleted' ? 'deleted-original' : 'current'))
    );
  }

  function listRecordStates(): Map<string, HostedWorkspaceChangeState | null> {
    const records = new Map<string, HostedWorkspaceChangeState | null>();
    for (const [key, value] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
      const identity = key.slice(WORKTREE_FILE_PREFIX.length);
      records.set(identity, parseRecordState(identity, value));
    }
    return records;
  }

  function findRecordState(
    listed: WorktreeChangesSnapshot['files'][number],
    records: Map<string, HostedWorkspaceChangeState | null>
  ): HostedWorkspaceChangeState | null {
    const state = records.get(worktreeFileIdentity(listed)) ?? null;
    return state && matchesListedState(listed, state) ? state : null;
  }

  function readStates(snapshot: WorktreeChangesSnapshot): HostedWorkspaceChangeState[] {
    const records = listRecordStates();
    return snapshot.files.map(listed => {
      const state = findRecordState(listed, records);
      if (!state) {
        return {
          path: listed.path,
          ...(listed.scope === undefined ? {} : { scope: listed.scope }),
          revision: listed.revision,
          diff: { status: 'omitted', reason: 'inconsistent' },
          content: { status: 'unavailable', reason: 'inconsistent' },
        };
      }
      return state;
    });
  }

  function readRecovery(
    snapshot: WorktreeChangesSnapshot | null = readSnapshot(),
    listedRecords?: Map<string, WorktreeFileRecord | null>
  ): WorktreeRecovery | undefined {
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
    const records = listedRecords ?? listRecords();
    const files: WorktreeRecovery['files'] = snapshot.files.map(file => ({
      path: file.path,
      status: file.status,
    }));
    let remaining =
      MAX_WORKTREE_CHANGES_BYTES - worktreeTextEncoder.encode(JSON.stringify({ files })).byteLength;
    for (const [index, file] of files.entries()) {
      const record = findRecord(snapshot.files[index], records);
      if (record?.diff.status === 'available') {
        const extra = worktreeTextEncoder.encode(
          `,"patch":${JSON.stringify(record.diff.patch)}`
        ).byteLength;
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
    if (left.status === 'available') {
      return right.status === 'available' && left.patch === right.patch;
    }
    return right.status === 'omitted' && left.reason === right.reason;
  }

  function sameContent(
    left: WorktreeFileRecord['content'],
    right: WorktreeFileRecord['content']
  ): boolean {
    if (left.status !== right.status) return false;
    if (left.status === 'available') {
      return (
        right.status === 'available' && left.source === right.source && left.text === right.text
      );
    }
    return right.status === 'unavailable' && left.reason === right.reason;
  }

  function canReuseFileRevision(previous: WorktreeFileRecord, next: WorktreeFileRecord): boolean {
    return (
      (next.diff.status === 'available' || next.content.status === 'available') &&
      sameDiff(previous.diff, next.diff) &&
      sameContent(previous.content, next.content)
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
        const parsed = sessionGitSummaryResultSchema.safeParse(outcome.result);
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
      // Validate stored records and compare for revision reuse before the
      // transaction, with no intervening await; the transaction only writes.
      const stored = listRecords();
      const previousRecords = new Map<string, WorktreeFileRecord>();
      for (const listed of snapshot?.files ?? []) {
        const identity = worktreeFileIdentity(listed);
        const record = findRecord(listed, stored);
        if (record) previousRecords.set(identity, record);
      }
      const reuseDecisions = new Map<string, boolean>();
      const selectedFiles = captured.summary.files.map(file => {
        const identity = worktreeFileIdentity(file);
        const capturedRecord = capturedRecords.get(identity);
        const previousRecord = previousRecords.get(identity);
        const reuse =
          previousRecord !== undefined &&
          capturedRecord !== undefined &&
          canReuseFileRevision(previousRecord, capturedRecord);
        if (previousRecord !== undefined) reuseDecisions.set(identity, reuse);
        const selectedRevision =
          reuse && previousRecord !== undefined ? previousRecord.revision : requestedRevision;
        return { ...file, revision: selectedRevision };
      });
      const saved = finalizeWorktreeChangesSnapshot({
        ...captured.summary,
        schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
        capturedAt: new Date().toISOString(),
        files: selectedFiles,
        ...(repositories === undefined ? {} : { repositories }),
      });
      if (!saved) return { status: 'failed', snapshot };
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
      const deletedKeys: string[] = [];
      for (const identity of stored.keys()) {
        const key = `${WORKTREE_FILE_PREFIX}${identity}`;
        if (!keys.has(key)) deletedKeys.push(key);
      }
      const recordsToWrite: WorktreeFileRecord[] = [];
      for (const file of records) {
        const identity = worktreeFileIdentity(file);
        const previousRecord = previousRecords.get(identity);
        if (
          previousRecord &&
          file.revision === previousRecord.revision &&
          reuseDecisions.get(identity) === true
        ) {
          continue;
        }
        recordsToWrite.push(file);
      }
      const persisted = deps.storage.transactionSync(() => {
        for (const key of deletedKeys) deps.storage.kv.delete(key);
        for (const file of recordsToWrite) {
          deps.storage.kv.put(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file)}`, file);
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
      readCache.deletePrefix(recordCachePrefix);
      readCache.setSnapshot(snapshotCacheKey, persisted.saved, persisted.saved);
      persisted.broadcast?.();
      return { status: 'refreshed', snapshot: persisted.saved };
    } catch {
      return { status: 'failed', snapshot };
    }
  }

  function start(trigger: CaptureTrigger): Promise<RefreshWorktreeChangesOutput> {
    if (inFlight) {
      pending = trigger;
      return inFlight;
    }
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
    deps.waitUntil(start({ generation, context }));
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
      const stored = listRecords();
      const records = snapshot.files.map(file => findRecord(file, stored));
      const recovery = readRecovery(snapshot, stored);
      return {
        snapshot,
        files: records.filter((record): record is WorktreeFileRecord => record !== null),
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
      return { snapshot, states: snapshot === null ? [] : readStates(snapshot) };
    },
    async get(): Promise<GetWorktreeChangesOutput> {
      return { snapshot: readSnapshot() };
    },

    getFile(input: unknown): GetWorktreeFileOutput {
      const query = worktreeFileQuerySchema.safeParse(input);
      if (!query.success) throw new Error('Invalid worktree file query');
      if (suppressed) return { status: 'not_captured' };
      const captured = deps.storage.transactionSync(
        ():
          | { kind: 'result'; result: GetWorktreeFileOutput }
          | {
              kind: 'record';
              snapshot: WorktreeChangesSnapshot;
              listed: WorktreeChangesSnapshot['files'][number];
              rawRecord: unknown;
            } => {
          const snapshot = readSnapshot();
          if (!snapshot) return { kind: 'result', result: { status: 'not_captured' } };
          const listed =
            query.data.expectedRevision !== undefined
              ? snapshot.files.find(
                  file => worktreeFileIdentity(file) === worktreeFileIdentity(query.data)
                )
              : selectWorktreeChangesFile(snapshot, query.data.path, query.data.scope);
          if (!listed) {
            return {
              kind: 'result',
              result: { status: 'no_longer_listed', currentRevision: snapshot.revision },
            };
          }
          if (
            query.data.expectedRevision !== undefined &&
            listed.revision !== query.data.expectedRevision
          ) {
            return {
              kind: 'result',
              result: { status: 'stale', currentRevision: listed.revision },
            };
          }
          const rawRecord = deps.storage.kv.get(
            `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`
          );
          if (rawRecord === undefined) {
            return { kind: 'result', result: { status: 'not_captured' } };
          }
          return { kind: 'record', snapshot, listed, rawRecord };
        }
      );
      if (captured.kind === 'result') return captured.result;
      const record = parseRecord(captured.rawRecord);
      if (!record || !matchesListed(captured.listed, record)) {
        return { status: 'not_captured' };
      }
      return {
        status: record.diff.status,
        file: record,
        capturedAt: captured.snapshot.capturedAt,
        comparison: captured.snapshot.comparison,
      };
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
      const kind = classifyWorktreeChangesEvent(type);
      if (!context || eventKiloSessionId !== context.session.kiloSessionId || kind === null) return;
      if (kind === 'worktree-change') {
        schedule(context);
        return;
      }
      const interruptionSettled =
        pendingInterruption?.generation === generation &&
        sameContext(pendingInterruption.context, context) &&
        (kind === 'idle' || (kind === 'status' && idleStatusSchema.safeParse(properties).success));
      if (kind !== 'terminal' && !interruptionSettled) return;
      pendingInterruption = undefined;
      schedule(context);
    },

    suppress(): void {
      suppressed = true;
      invalidate();
    },

    purge(): void {
      readCache.delete(snapshotCacheKey);
      readCache.deletePrefix(recordCachePrefix);
      deps.storage.kv.delete(WORKTREE_CHANGES_KEY);
      deps.storage.kv.delete(WORKTREE_RECOVERY_KEY);
      for (const [key] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
        deps.storage.kv.delete(key);
      }
    },
  };
}
