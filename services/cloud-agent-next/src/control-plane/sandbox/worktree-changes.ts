import {
  worktreeChangesSnapshotSchema,
  worktreeFileIdentity,
  worktreeFileQuerySchema,
  selectWorktreeChangesFile,
  worktreeFileRecordSchema,
  type GetWorktreeFileOutput,
  type WorktreeChangesSnapshot,
  type WorktreeFileRecord,
  type WorktreeRecovery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  createWorktreeChanges,
  createWorktreeSnapshotCache,
  projectWorktreeChangesRefreshResult,
  readWorktreeChangeStatesProjection,
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_RECOVERY_KEY,
  WORKTREE_STATES_KEY,
  worktreeChangeStatesFromRecords,
  type WorktreeChangesContext,
  type WorktreeChangesRefreshRequest,
  type WorktreeChangesRefreshResult,
  type WorktreeChangeStatesProjection,
  type WorktreeSnapshotCacheOptions,
} from '../../sandbox-session/worktree-changes.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneWorktreeCaptureInput,
} from '../../shared/control-plane-protocol.js';
import { worktreeDeletionStarted } from './worktree-deletion.js';

export type SharedWorktreeChangesInput = {
  context: WorktreeChangesContext;
  saved?: {
    snapshot: WorktreeChangesSnapshot;
    files: WorktreeFileRecord[];
    recovery?: WorktreeRecovery;
  };
};

const WORKTREE_CHANGES_PURGE_BATCH_SIZE = 128;

/** The marker of a session that reads the worktree's changes and gets its ready notifications. */
export function worktreeSubscriberKey(worktreeId: string, sessionId: string): string {
  return `worktree_changes/${worktreeId}/subscribers/${sessionId}`;
}

export function createSharedWorktreeChanges(deps: {
  storage: DurableObjectStorage;
  capture(input: ControlPlaneWorktreeCaptureInput): Promise<ControlPlaneControlResult>;
  onSnapshot(context: WorktreeChangesContext, revision: number): void;
  snapshotCache?: WorktreeSnapshotCacheOptions;
}) {
  const snapshotCache = createWorktreeSnapshotCache(deps.snapshotCache);
  const captures = new Map<
    string,
    {
      promise: Promise<WorktreeChangesRefreshResult>;
      pending?: { input: SharedWorktreeChangesInput; request?: WorktreeChangesRefreshRequest };
    }
  >();

  function manager(input: SharedWorktreeChangesInput) {
    const { context } = input;
    const { worktreeId } = context;
    if (!worktreeId) throw new Error('Shared worktree changes require a worktree');
    const prefix = `worktree_changes/${worktreeId}/`;
    const deleted = () => worktreeDeletionStarted(deps.storage.kv, worktreeId);
    const storage = {
      kv: {
        get: (key: string) => deps.storage.kv.get(`${prefix}${key}`),
        put: (key: string, value: unknown) => deps.storage.kv.put(`${prefix}${key}`, value),
        delete: (key: string) => deps.storage.kv.delete(`${prefix}${key}`),
        list: (options: { prefix: string }) =>
          Array.from(
            deps.storage.kv.list({ prefix: `${prefix}${options.prefix}` }),
            ([key, value]): [string, unknown] => [key.slice(prefix.length), value]
          ),
      },
      transactionSync: <T>(callback: () => T) => deps.storage.transactionSync(callback),
    };
    if (input.saved && !deleted()) {
      const saved = input.saved;
      const snapshot = worktreeChangesSnapshotSchema.parse(saved.snapshot);
      const stored = storage.kv.get(WORKTREE_CHANGES_KEY);
      const previous =
        stored === undefined ? undefined : worktreeChangesSnapshotSchema.safeParse(stored);
      const canPromote =
        stored === undefined ||
        (deps.storage.kv.get(`${prefix}source`) === 'migration' &&
          previous?.success === true &&
          Date.parse(snapshot.capturedAt) > Date.parse(previous.data.capturedAt));
      if (canPromote) {
        const revision = Math.max(
          snapshot.revision,
          previous?.success ? previous.data.revision + 1 : 1
        );
        if (!Number.isSafeInteger(revision)) throw new Error('Worktree revision exhausted');
        const listedRevisions = new Map(
          snapshot.files.map(listed => [worktreeFileIdentity(listed), listed.revision])
        );
        const files = saved.files
          .map(file => worktreeFileRecordSchema.parse(file))
          .filter(file => {
            const revision = listedRevisions.get(worktreeFileIdentity(file));
            return revision !== undefined && revision === file.revision;
          });
        const migratedSnapshot: WorktreeChangesSnapshot = {
          ...snapshot,
          revision,
          files: snapshot.files.map(file => ({ ...file, revision })),
        };
        const migratedFiles = files.map(file => ({ ...file, revision }));
        const migratedKeys = new Set(
          migratedFiles.map(file => `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file)}`)
        );
        const projection: WorktreeChangeStatesProjection = {
          revision,
          states: worktreeChangeStatesFromRecords(migratedSnapshot, migratedFiles),
        };
        snapshotCache.invalidate(worktreeId);
        try {
          storage.transactionSync(() => {
            for (const [key] of storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
              if (!migratedKeys.has(key)) storage.kv.delete(key);
            }
            for (const file of migratedFiles) {
              storage.kv.put(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file)}`, file);
            }
            storage.kv.put(WORKTREE_CHANGES_KEY, migratedSnapshot);
            storage.kv.put(WORKTREE_STATES_KEY, projection);
            if (saved.recovery === undefined) {
              deps.storage.kv.delete(`${prefix}${WORKTREE_RECOVERY_KEY}`);
            } else {
              deps.storage.kv.put(`${prefix}${WORKTREE_RECOVERY_KEY}`, {
                revision,
                recovery: saved.recovery,
              });
            }
            deps.storage.kv.put(`${prefix}source`, 'migration');
          });
        } finally {
          snapshotCache.invalidate(worktreeId);
        }
        deps.onSnapshot(context, revision);
      } else if (previous?.success && snapshot.revision > previous.data.revision) {
        const revision = snapshot.revision + 1;
        if (!Number.isSafeInteger(revision)) throw new Error('Worktree revision exhausted');
        const rebased: WorktreeChangesSnapshot = { ...previous.data, revision };
        snapshotCache.invalidate(worktreeId);
        try {
          storage.transactionSync(() => {
            let states = readWorktreeChangeStatesProjection(
              storage.kv.get(WORKTREE_STATES_KEY),
              previous.data
            );
            if (states === undefined) {
              const records: WorktreeFileRecord[] = [];
              for (const [, value] of storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })) {
                const parsed = worktreeFileRecordSchema.safeParse(value);
                if (parsed.success) records.push(parsed.data);
              }
              states = worktreeChangeStatesFromRecords(rebased, records);
            }
            storage.kv.put(WORKTREE_CHANGES_KEY, rebased);
            storage.kv.put(WORKTREE_STATES_KEY, { revision, states });
          });
        } finally {
          snapshotCache.invalidate(worktreeId);
        }
        deps.onSnapshot(context, revision);
      }
    }
    return createWorktreeChanges({
      storage,
      snapshotCache,
      snapshotCacheKey: worktreeId,
      readContext: async () => context,
      saveSnapshotEvent: snapshot => {
        deps.storage.kv.put(`${prefix}source`, 'live');
        return () => deps.onSnapshot(context, snapshot.revision);
      },
      requestCapture: async (_context, payload, operation) => {
        if (deleted())
          return { ok: false, code: 'not_ready', message: 'Worktree deleted', retryable: false };
        const result = await deps.capture({ operation, session: context.session, payload });
        if (deleted())
          return { ok: false, code: 'not_ready', message: 'Worktree deleted', retryable: false };
        if (!result.ok) return { ok: false, ...result.error };
        const current = worktreeChangesSnapshotSchema.safeParse(
          storage.kv.get(WORKTREE_CHANGES_KEY)
        );
        if (current.success && current.data.revision >= payload.revision) {
          return {
            ok: false,
            code: 'stale',
            message: 'Worktree snapshot advanced during capture',
            retryable: true,
          };
        }
        return result;
      },
      waitUntil: () => {},
    });
  }

  function savedPrefix(worktreeId: string): string {
    if (!worktreeId) throw new Error('Shared worktree changes require a worktree');
    return `worktree_changes/${worktreeId}/`;
  }

  function readSavedSnapshot(worktreeId: string): WorktreeChangesSnapshot | null {
    const prefix = savedPrefix(worktreeId);
    return snapshotCache.get(worktreeId, () =>
      deps.storage.kv.get(`${prefix}${WORKTREE_CHANGES_KEY}`)
    );
  }

  return {
    get: (input: SharedWorktreeChangesInput) => manager(input).get(),
    getFile: (input: SharedWorktreeChangesInput, query: unknown) => manager(input).getFile(query),
    savedStates: (input: SharedWorktreeChangesInput) => manager(input).savedStates(),
    recovery: (input: SharedWorktreeChangesInput) => manager(input).recovery(),
    getSavedSnapshot: (worktreeId: string) => readSavedSnapshot(worktreeId),
    getSavedFile: (worktreeId: string, query: unknown): GetWorktreeFileOutput => {
      const parsed = worktreeFileQuerySchema.safeParse(query);
      if (!parsed.success) throw new Error('Invalid worktree file query');
      const prefix = savedPrefix(worktreeId);
      return deps.storage.transactionSync((): GetWorktreeFileOutput => {
        const snapshot = readSavedSnapshot(worktreeId);
        if (!snapshot) return { status: 'not_captured' };
        const listed =
          parsed.data.expectedRevision !== undefined
            ? snapshot.files.find(
                file => worktreeFileIdentity(file) === worktreeFileIdentity(parsed.data)
              )
            : selectWorktreeChangesFile(snapshot, parsed.data.path, parsed.data.scope);
        if (!listed) return { status: 'no_longer_listed', currentRevision: snapshot.revision };
        if (
          parsed.data.expectedRevision !== undefined &&
          listed.revision !== parsed.data.expectedRevision
        )
          return { status: 'stale', currentRevision: listed.revision };
        const identity = worktreeFileIdentity(listed);
        const stored = deps.storage.kv.get(`${prefix}${WORKTREE_FILE_PREFIX}${identity}`);
        if (stored === undefined) return { status: 'not_captured' };
        const record = worktreeFileRecordSchema.safeParse(stored);
        if (!record.success) return { status: 'not_captured' };
        const matches =
          record.data.revision === listed.revision &&
          record.data.path === listed.path &&
          record.data.scope === listed.scope &&
          (record.data.content.status !== 'available' ||
            record.data.content.source ===
              (listed.status === 'deleted' ? 'deleted-original' : 'current'));
        if (!matches) return { status: 'not_captured' };
        return {
          status: record.data.diff.status,
          file: record.data,
          capturedAt: snapshot.capturedAt,
          comparison: snapshot.comparison,
        };
      });
    },
    async refresh(input: SharedWorktreeChangesInput, request?: WorktreeChangesRefreshRequest) {
      const key = input.context.worktreeId;
      if (!key) throw new Error('Shared worktree changes require a worktree');
      const existing = captures.get(key);
      if (existing) {
        existing.pending = { input, request };
        return existing.promise.then(result =>
          projectWorktreeChangesRefreshResult(result, request)
        );
      }
      const initial = manager(input);
      const entry: {
        promise: Promise<WorktreeChangesRefreshResult>;
        pending?: { input: SharedWorktreeChangesInput; request?: WorktreeChangesRefreshRequest };
      } = {
        promise: Promise.resolve().then(async () => {
          try {
            let next = initial;
            let nextRequest = request;
            while (true) {
              const result = await next.refresh(nextRequest);
              const pending = entry.pending;
              if (!pending) return result;
              next = manager(pending.input);
              nextRequest = pending.request;
              entry.pending = undefined;
            }
          } finally {
            captures.delete(key);
          }
        }),
      };
      captures.set(key, entry);
      return entry.promise.then(result => projectWorktreeChangesRefreshResult(result, request));
    },
    async purge(worktreeId: string): Promise<void> {
      const prefix = savedPrefix(worktreeId);
      snapshotCache.invalidate(worktreeId);
      try {
        let startAfter: string | undefined;
        while (true) {
          const page = Array.from(
            deps.storage.kv.list(
              startAfter === undefined
                ? { prefix, limit: WORKTREE_CHANGES_PURGE_BATCH_SIZE }
                : { prefix, limit: WORKTREE_CHANGES_PURGE_BATCH_SIZE, startAfter }
            )
          );
          if (page.length === 0) break;
          const keys = page.map(([key]) => key);
          deps.storage.transactionSync(() => {
            for (const key of keys) deps.storage.kv.delete(key);
          });
          if (page.length < WORKTREE_CHANGES_PURGE_BATCH_SIZE) break;
          const lastKey = keys[keys.length - 1];
          if (lastKey === undefined) break;
          startAfter = lastKey;
        }
      } finally {
        snapshotCache.invalidate(worktreeId);
      }
    },
  };
}
