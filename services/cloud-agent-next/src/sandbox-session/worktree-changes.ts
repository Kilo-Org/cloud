import { z } from 'zod';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  finalizeWorktreeChangesSnapshot,
  worktreeChangesCaptureSchema,
  worktreeChangesSnapshotSchema,
  worktreeChangesRevisionSchema,
  worktreeFileQuerySchema,
  worktreeFileIdentity,
  selectWorktreeChangesFile,
  worktreeFileRecordSchema,
  type GetWorktreeChangesOutput,
  type GetWorktreeFileOutput,
  type RefreshWorktreeChangesOutput,
  type WorktreeChangesCaptureRequest,
  type WorktreeChangesSnapshot,
  type WorktreeFileQuery,
  type WorktreeFileRecord,
  type WorktreeSnapshotCapture,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import { getSandboxProvider } from '../persistence/session-metadata.js';
import type { AgentSandboxProvider } from '../types.js';
import {
  hostedWorkspaceChangeStateSchema,
  type HostedWorkspaceChangeState,
} from '../shared/hosted-workspace-changes.js';
import { sessionWorkspaceLayout } from '../control-plane/session/workspace-roots.js';
import { ISOLATED_CONTAINER_WORKSPACE_PATH } from '../shared/environment-workspace.js';
import { WORKTREE_CHANGED_EVENT, worktreeChangesBaseRef } from '../shared/worktree-changes-wire.js';
import { parseReportedSnapshot, type RouteRepository } from '../shared/worktree-groups.js';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  MAX_WORKTREE_CHANGES_FILES,
  MAX_WORKTREE_FILE_BYTES,
  WORKTREE_FILE_SCHEMA_VERSION,
  jsonStringUtf8ByteLength,
  worktreeFileOmissionReasonSchema,
  worktreeFileRecordJsonByteLength,
  worktreeRecoverySchema,
  type WorktreeRecovery,
} from '../shared/worktree-changes-wire.js';

export const WORKTREE_CHANGES_KEY = 'worktree_changes';
export const WORKTREE_FILE_PREFIX = 'worktree_file:';
export const WORKTREE_RECOVERY_KEY = 'worktree_recovery';
export const WORKTREE_STATES_KEY = 'worktree_states';

const worktreeTextEncoder = new TextEncoder();
const worktreeOmissionReasons = new Set<string>(worktreeFileOmissionReasonSchema.options);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function hasRequiredKeysWithOptional(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[]
): boolean {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) return false;
  }
  return required.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function reusablePriorDiff(raw: unknown, captured: WorktreeFileRecord['diff']): boolean {
  if (!isPlainRecord(raw)) return false;
  const status = raw.status;
  if (status !== captured.status) return false;
  if (status === 'available') {
    if (captured.status !== 'available') return false;
    if (!hasExactKeys(raw, ['status', 'patch'])) return false;
    const patch = raw.patch;
    return typeof patch === 'string' && patch.length > 0 && patch === captured.patch;
  }
  if (status === 'omitted') {
    if (captured.status !== 'omitted') return false;
    if (!hasExactKeys(raw, ['status', 'reason'])) return false;
    const reason = raw.reason;
    return (
      typeof reason === 'string' &&
      worktreeOmissionReasons.has(reason) &&
      reason === captured.reason
    );
  }
  return false;
}

function reusablePriorContent(
  raw: unknown,
  captured: WorktreeFileRecord['content'],
  listed: WorktreeChangesSnapshot['files'][number]
): boolean {
  if (!isPlainRecord(raw)) return false;
  const status = raw.status;
  if (status !== captured.status) return false;
  if (status === 'available') {
    if (captured.status !== 'available') return false;
    if (!hasExactKeys(raw, ['status', 'source', 'text'])) return false;
    const expectedSource = listed.status === 'deleted' ? 'deleted-original' : 'current';
    const source = raw.source;
    const text = raw.text;
    return (
      source === expectedSource &&
      source === captured.source &&
      typeof text === 'string' &&
      text === captured.text
    );
  }
  if (status === 'unavailable') {
    if (captured.status !== 'unavailable') return false;
    if (!hasExactKeys(raw, ['status', 'reason'])) return false;
    const reason = raw.reason;
    return (
      typeof reason === 'string' &&
      worktreeOmissionReasons.has(reason) &&
      reason === captured.reason
    );
  }
  return false;
}

function isReusablePriorRecord(
  raw: unknown,
  listed: WorktreeChangesSnapshot['files'][number],
  captured: WorktreeFileRecord
): boolean {
  if (!isPlainRecord(raw)) return false;
  if (
    !hasRequiredKeysWithOptional(
      raw,
      ['schemaVersion', 'revision', 'path', 'diff', 'content'],
      ['scope']
    )
  ) {
    return false;
  }
  if (raw.schemaVersion !== WORKTREE_FILE_SCHEMA_VERSION) return false;
  const rawRevision = raw.revision;
  if (typeof rawRevision !== 'number' || rawRevision !== listed.revision) return false;
  const rawPath = raw.path;
  if (typeof rawPath !== 'string' || rawPath !== listed.path) return false;
  if (raw.scope !== listed.scope) return false;
  if (captured.diff.status !== 'available' && captured.content.status !== 'available') return false;
  if (!reusablePriorDiff(raw.diff, captured.diff)) return false;
  if (!reusablePriorContent(raw.content, captured.content, listed)) return false;
  const capturedBytes = worktreeFileRecordJsonByteLength(captured);
  const priorBytes =
    capturedBytes -
    String(captured.revision).length +
    String(rawRevision).length -
    jsonStringUtf8ByteLength(captured.path) +
    jsonStringUtf8ByteLength(rawPath);
  return priorBytes <= MAX_WORKTREE_FILE_BYTES;
}

const worktreeRecoverySnapshotSchema = z
  .object({
    revision: worktreeChangesRevisionSchema,
    recovery: worktreeRecoverySchema,
  })
  .strict();

export const worktreeChangeStatesProjectionSchema = z
  .object({
    revision: worktreeChangesRevisionSchema,
    states: z.array(hostedWorkspaceChangeStateSchema).max(MAX_WORKTREE_CHANGES_FILES),
  })
  .strict();

export type WorktreeChangeStatesProjection = z.infer<typeof worktreeChangeStatesProjectionSchema>;

export type WorktreeSnapshotCacheOptions = {
  maxSize?: number;
  ttlMs?: number;
  now?: () => number;
};

export type WorktreeSnapshotCache = {
  get(worktreeId: string, load: () => unknown): WorktreeChangesSnapshot | null;
  invalidate(worktreeId?: string): void;
};

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  if (Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  Object.freeze(value);
  return value;
}

export function createWorktreeSnapshotCache(
  options: WorktreeSnapshotCacheOptions = {}
): WorktreeSnapshotCache {
  const maxSize = Math.max(1, options.maxSize ?? 16);
  const ttlMs = Math.max(0, options.ttlMs ?? 30_000);
  const now = options.now ?? Date.now;
  const entries = new Map<string, { snapshot: WorktreeChangesSnapshot; expiresAt: number }>();

  return {
    get(worktreeId, load) {
      const at = now();
      const cached = entries.get(worktreeId);
      if (cached !== undefined) {
        if (cached.expiresAt > at) return cached.snapshot;
        entries.delete(worktreeId);
      }
      const parsed = worktreeChangesSnapshotSchema.safeParse(load());
      if (!parsed.success) return null;
      const snapshot = deepFreeze(parsed.data);
      entries.delete(worktreeId);
      entries.set(worktreeId, { snapshot, expiresAt: at + ttlMs });
      while (entries.size > maxSize) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      return snapshot;
    },
    invalidate(worktreeId) {
      if (worktreeId === undefined) entries.clear();
      else entries.delete(worktreeId);
    },
  };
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

export function parseWorktreeFileQuery(query: unknown): WorktreeFileQuery {
  const parsed = worktreeFileQuerySchema.safeParse(query);
  if (!parsed.success) throw new Error('Invalid worktree file query');
  return parsed.data;
}

function parseRecord(value: unknown): WorktreeFileRecord | null {
  const parsed = worktreeFileRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function resolveWorktreeFileListing(
  snapshot: WorktreeChangesSnapshot,
  query: WorktreeFileQuery
): { listed: WorktreeChangesSnapshot['files'][number] } | GetWorktreeFileOutput {
  const listed =
    query.expectedRevision !== undefined
      ? snapshot.files.find(file => worktreeFileIdentity(file) === worktreeFileIdentity(query))
      : selectWorktreeChangesFile(snapshot, query.path, query.scope);
  if (!listed) return { status: 'no_longer_listed', currentRevision: snapshot.revision };
  if (query.expectedRevision !== undefined && listed.revision !== query.expectedRevision)
    return { status: 'stale', currentRevision: listed.revision };
  return { listed };
}

export function parseWorktreeFileRecord(
  value: unknown,
  listed: WorktreeChangesSnapshot['files'][number]
): WorktreeFileRecord | null {
  const record = parseRecord(value);
  return record && matchesListed(listed, record) ? record : null;
}

export function worktreeFileOutput(
  snapshot: WorktreeChangesSnapshot,
  record: WorktreeFileRecord
): GetWorktreeFileOutput {
  const { capturedAt, comparison } = snapshot;
  return { status: record.diff.status, file: record, capturedAt, comparison };
}

function changeStateFor(
  listed: WorktreeChangesSnapshot['files'][number],
  record: WorktreeFileRecord | null
): HostedWorkspaceChangeState {
  if (record === null) {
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
}

export function worktreeChangeStatesFromRecords(
  snapshot: WorktreeChangesSnapshot,
  records: Iterable<WorktreeFileRecord>
): HostedWorkspaceChangeState[] {
  const byIdentity = new Map<string, WorktreeFileRecord>();
  for (const record of records) {
    byIdentity.set(worktreeFileIdentity(record), record);
  }
  return snapshot.files.map(listed => {
    const record = byIdentity.get(worktreeFileIdentity(listed));
    return changeStateFor(listed, record && matchesListed(listed, record) ? record : null);
  });
}

export function readWorktreeChangeStatesProjection(
  value: unknown,
  snapshot: WorktreeChangesSnapshot
): HostedWorkspaceChangeState[] | undefined {
  const parsed = worktreeChangeStatesProjectionSchema.safeParse(value);
  if (!parsed.success || parsed.data.revision !== snapshot.revision) return undefined;
  const { states } = parsed.data;
  if (states.length !== snapshot.files.length) return undefined;
  for (const [index, state] of states.entries()) {
    const listed = snapshot.files[index];
    if (
      listed === undefined ||
      state.path !== listed.path ||
      state.scope !== listed.scope ||
      state.revision !== listed.revision
    ) {
      return undefined;
    }
  }
  return states;
}

function worktreeStatesProjectionRevision(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const revision = (value as { revision?: unknown }).revision;
  return typeof revision === 'number' && Number.isSafeInteger(revision) ? revision : undefined;
}

/** Result of a control-plane worktree capture. */
export type WorktreeCaptureOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string; retryable: boolean };

export type WorktreeChangesRefreshRequest = {
  includeChangeStates?: boolean;
};

export type WorktreeChangesRefreshResult = RefreshWorktreeChangesOutput & {
  states?: HostedWorkspaceChangeState[];
};

/** Keeps bundled change states only on results for callers that requested them. */
export function projectWorktreeChangesRefreshResult(
  result: WorktreeChangesRefreshResult,
  request?: WorktreeChangesRefreshRequest
): WorktreeChangesRefreshResult {
  if (request?.includeChangeStates || result.states === undefined) return result;
  const { states: _states, ...withoutStates } = result;
  return withoutStates;
}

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

type CaptureTrigger = {
  generation: number;
  context?: WorktreeChangesContext;
  request?: WorktreeChangesRefreshRequest;
};

type WorktreeChangesDependencies = {
  storage: {
    kv: {
      get(key: string): unknown;
      put(
        key: string,
        value:
          | WorktreeChangesSnapshot
          | WorktreeFileRecord
          | WorktreeChangeStatesProjection
          | z.infer<typeof worktreeRecoverySnapshotSchema>
      ): void;
      delete(key: string): boolean;
      list(options: { prefix: string }): Iterable<[string, unknown]>;
    };
    transactionSync<T>(callback: () => T): T;
  };
  snapshotCache?: WorktreeSnapshotCache;
  snapshotCacheKey?: string;
  saveSnapshotEvent?(snapshot: WorktreeChangesSnapshot): (() => void) | undefined;
  refreshSnapshot?(
    context: WorktreeChangesContext,
    request?: WorktreeChangesRefreshRequest
  ): Promise<WorktreeChangesRefreshResult | undefined>;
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
  const snapshotCache = deps.snapshotCache ?? createWorktreeSnapshotCache();
  const snapshotCacheKey = deps.snapshotCacheKey ?? 'default';
  let generation = 0;
  let revision = 0;
  let suppressed = false;
  let preparing = false;
  let inFlight: Promise<RefreshWorktreeChangesOutput> | undefined;
  let pending: CaptureTrigger | undefined;
  let pendingInterruption: { generation: number; context: WorktreeChangesContext } | undefined;

  function readSnapshot(): WorktreeChangesSnapshot | null {
    if (suppressed) return null;
    return snapshotCache.get(snapshotCacheKey, () => deps.storage.kv.get(WORKTREE_CHANGES_KEY));
  }

  function listRecords(): Map<string, WorktreeFileRecord | null> {
    const records = new Map<string, WorktreeFileRecord | null>();
    for (const [key, value] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
      records.set(key.slice(WORKTREE_FILE_PREFIX.length), parseRecord(value));
    }
    return records;
  }

  function listRawRecords(): Map<string, unknown> {
    const records = new Map<string, unknown>();
    for (const [key, value] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
      records.set(key.slice(WORKTREE_FILE_PREFIX.length), value);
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

  function readStates(snapshot: WorktreeChangesSnapshot): HostedWorkspaceChangeState[] {
    const records = listRecords();
    return snapshot.files.map(listed => changeStateFor(listed, findRecord(listed, records)));
  }

  function readProjection(
    snapshot: WorktreeChangesSnapshot
  ): HostedWorkspaceChangeState[] | undefined {
    const stored = deps.storage.kv.get(WORKTREE_STATES_KEY);
    if (stored === undefined) return undefined;
    return readWorktreeChangeStatesProjection(stored, snapshot);
  }

  function statesForSnapshot(
    snapshot: WorktreeChangesSnapshot,
    verifyStored = false
  ): HostedWorkspaceChangeState[] {
    const projected = readProjection(snapshot);
    if (projected !== undefined) return projected;
    const states = readStates(snapshot);
    try {
      deps.storage.transactionSync(() => {
        if (suppressed) return;
        if (verifyStored) {
          const stored = worktreeChangesSnapshotSchema.safeParse(
            deps.storage.kv.get(WORKTREE_CHANGES_KEY)
          );
          if (!stored.success || stored.data.revision !== snapshot.revision) return;
        }
        const existingRevision = worktreeStatesProjectionRevision(
          deps.storage.kv.get(WORKTREE_STATES_KEY)
        );
        if (existingRevision !== undefined && existingRevision > snapshot.revision) return;
        deps.storage.kv.put(WORKTREE_STATES_KEY, { revision: snapshot.revision, states });
      });
    } catch {
      // Projection backfill is an optimization; keep serving the derived states.
    }
    return states;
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

  async function capture(trigger: CaptureTrigger): Promise<WorktreeChangesRefreshResult> {
    let snapshot: WorktreeChangesSnapshot | null = null;
    function local(
      result: RefreshWorktreeChangesOutput,
      precomputedStates?: HostedWorkspaceChangeState[]
    ): WorktreeChangesRefreshResult {
      if (!trigger.request?.includeChangeStates) return result;
      return {
        ...result,
        states:
          result.snapshot === null
            ? []
            : (precomputedStates ?? statesForSnapshot(result.snapshot, true)),
      };
    }
    try {
      // Each capture attempt must observe the latest stored snapshot, even when
      // the shared cache was populated by an earlier read or failed capture.
      snapshotCache.invalidate(snapshotCacheKey);
      snapshot = readSnapshot();
      if (trigger.generation !== generation) return local({ status: 'failed', snapshot });
      if (suppressed || preparing) return local({ status: 'offline', snapshot });
      const context = await deps.readContext();
      if (trigger.generation !== generation) return local({ status: 'failed', snapshot });
      if (!context) return local({ status: 'offline', snapshot });
      if (trigger.context && !sameContext(trigger.context, context)) {
        return local({ status: 'failed', snapshot });
      }
      const shared = await deps.refreshSnapshot?.(context, trigger.request);
      if (shared !== undefined) {
        if (trigger.generation !== generation || suppressed || preparing) {
          return {
            status: 'failed',
            snapshot: shared.snapshot,
            ...(shared.states === undefined ? {} : { states: shared.states }),
          };
        }
        if (shared.status === 'refreshed' && shared.snapshot) {
          deps.saveSnapshotEvent?.(shared.snapshot)?.();
        }
        return shared;
      }
      revision = Math.max(revision, snapshot?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) return local({ status: 'failed', snapshot });
      const requestedRevision = revision;
      const payload = {
        revision: requestedRevision,
        ...(context.baseRef ? { baseRef: context.baseRef } : {}),
      };
      let outcome = await deps.requestCapture(context, payload, 'snapshot');
      if (trigger.generation !== generation) return local({ status: 'failed', snapshot });
      const legacy = !outcome.ok && outcome.code === 'unknown_operation';
      if (legacy) {
        outcome = await deps.requestCapture(context, payload, 'summary');
        if (trigger.generation !== generation) return local({ status: 'failed', snapshot });
      }
      if (!outcome.ok) {
        return local({
          status: outcome.code === 'not_ready' ? 'offline' : 'failed',
          snapshot,
        });
      }
      let captured: WorktreeSnapshotCapture;
      let repositories: WorktreeChangesSnapshot['repositories'];
      if (legacy) {
        const parsed = worktreeChangesCaptureSchema.safeParse(outcome.result);
        if (!parsed.success) return local({ status: 'failed', snapshot });
        captured = { summary: parsed.data, files: [] };
      } else {
        const reported = parseReportedSnapshot(
          outcome.result,
          context.session.directory,
          context.roots
        );
        if (reported === null) return local({ status: 'failed', snapshot });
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
        return local({ status: 'failed', snapshot });
      }
      const current = await deps.readContext();
      if (
        suppressed ||
        preparing ||
        trigger.generation !== generation ||
        captured.summary.revision !== revision ||
        !sameContext(context, current)
      ) {
        return local({ status: 'failed', snapshot });
      }
      const capturedRecords = new Map(
        captured.files.map(file => [worktreeFileIdentity(file), file])
      );
      const stored = listRawRecords();
      const previousListings = new Map(
        (snapshot?.files ?? []).map(listed => [worktreeFileIdentity(listed), listed])
      );
      const reusableRawRevisions = new Map<string, number>();
      const selectedFiles = captured.summary.files.map(file => {
        const identity = worktreeFileIdentity(file);
        const capturedRecord = capturedRecords.get(identity);
        const listed = previousListings.get(identity);
        const raw = stored.get(identity);
        const reusable =
          capturedRecord !== undefined &&
          listed !== undefined &&
          raw !== undefined &&
          isReusablePriorRecord(raw, listed, capturedRecord);
        if (reusable) reusableRawRevisions.set(identity, listed.revision);
        return { ...file, revision: reusable ? listed.revision : requestedRevision };
      });
      const saved = finalizeWorktreeChangesSnapshot({
        ...captured.summary,
        schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
        capturedAt: new Date().toISOString(),
        files: selectedFiles,
        ...(repositories === undefined ? {} : { repositories }),
      });
      if (!saved) return local({ status: 'failed', snapshot });
      const retainedRevisions = new Map(
        saved.files.map(file => [worktreeFileIdentity(file), file.revision])
      );
      const records = captured.files.flatMap(file => {
        const selectedRevision = retainedRevisions.get(worktreeFileIdentity(file));
        return selectedRevision === undefined ? [] : [{ ...file, revision: selectedRevision }];
      });
      const keys = new Set(records.map(file => worktreeFileIdentity(file)));
      const deletedIdentities = [...stored.keys()].filter(identity => !keys.has(identity));
      const filesToPut = records.filter(
        file => reusableRawRevisions.get(worktreeFileIdentity(file)) !== file.revision
      );
      const states = worktreeChangeStatesFromRecords(saved, records);
      snapshotCache.invalidate(snapshotCacheKey);
      let persisted: {
        saved: WorktreeChangesSnapshot;
        broadcast?: () => void;
        states: HostedWorkspaceChangeState[];
      } | null;
      try {
        persisted = deps.storage.transactionSync(() => {
          for (const identity of deletedIdentities) {
            deps.storage.kv.delete(`${WORKTREE_FILE_PREFIX}${identity}`);
          }
          for (const file of filesToPut) {
            deps.storage.kv.put(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file)}`, file);
          }
          deps.storage.kv.put(WORKTREE_CHANGES_KEY, saved);
          deps.storage.kv.put(WORKTREE_STATES_KEY, {
            revision: saved.revision,
            states,
          });
          if (captured.recovery === undefined) deps.storage.kv.delete(WORKTREE_RECOVERY_KEY);
          else
            deps.storage.kv.put(WORKTREE_RECOVERY_KEY, {
              revision: saved.revision,
              recovery: captured.recovery,
            });
          return { saved, broadcast: deps.saveSnapshotEvent?.(saved), states };
        });
      } finally {
        snapshotCache.invalidate(snapshotCacheKey);
      }
      if (!persisted) return local({ status: 'failed', snapshot });
      persisted.broadcast?.();
      return local({ status: 'refreshed', snapshot: persisted.saved }, persisted.states);
    } catch {
      return local({ status: 'failed', snapshot });
    }
  }

  function start(trigger: CaptureTrigger): Promise<WorktreeChangesRefreshResult> {
    if (inFlight) {
      pending = trigger;
      return inFlight.then(result => projectWorktreeChangesRefreshResult(result, trigger.request));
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
    return inFlight.then(result => projectWorktreeChangesRefreshResult(result, trigger.request));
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
      if (snapshot === null) return { snapshot: null, states: [] };
      return { snapshot, states: statesForSnapshot(snapshot) };
    },
    async get(): Promise<GetWorktreeChangesOutput> {
      return { snapshot: readSnapshot() };
    },

    getFile(input: unknown): GetWorktreeFileOutput {
      const query = parseWorktreeFileQuery(input);
      if (suppressed) return { status: 'not_captured' };
      return deps.storage.transactionSync((): GetWorktreeFileOutput => {
        const snapshot = readSnapshot();
        if (!snapshot) return { status: 'not_captured' };
        const listed = resolveWorktreeFileListing(snapshot, query);
        if (!('listed' in listed)) return listed;
        const record = parseWorktreeFileRecord(
          deps.storage.kv.get(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed.listed)}`),
          listed.listed
        );
        if (!record) return { status: 'not_captured' };
        return worktreeFileOutput(snapshot, record);
      });
    },

    refresh(request?: WorktreeChangesRefreshRequest): Promise<WorktreeChangesRefreshResult> {
      return start({ generation, request });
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
      snapshotCache.invalidate(snapshotCacheKey);
    },

    purge(): void {
      snapshotCache.invalidate(snapshotCacheKey);
      try {
        deps.storage.transactionSync(() => {
          deps.storage.kv.delete(WORKTREE_CHANGES_KEY);
          deps.storage.kv.delete(WORKTREE_RECOVERY_KEY);
          deps.storage.kv.delete(WORKTREE_STATES_KEY);
          for (const [key] of deps.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
            deps.storage.kv.delete(key);
          }
        });
      } finally {
        snapshotCache.invalidate(snapshotCacheKey);
      }
    },
  };
}
