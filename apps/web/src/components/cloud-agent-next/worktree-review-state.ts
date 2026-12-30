import type { QueryFunction, QueryKey, skipToken } from '@tanstack/react-query';
import type { SessionConfig } from '@kilocode/cloud-agent-sdk';
import { z } from 'zod';
import { resolveSendSelection } from './session-config';
import type {
  GetWorktreeChangesOutput,
  WorktreeChangesSnapshot,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { preserveNewerWorktreeChanges, validateWorktreeChangesOutput } from './worktree-changes';
import {
  addWorktreeReviewComment,
  createWorktreeReviewCapture,
  removeWorktreeReviewComment,
  sameWorktreeReviewCapture,
  sameWorktreeReviewScope,
  updateWorktreeReviewComment,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
  type WorktreeReviewResult,
} from './worktree-review';
import type { WorktreeReviewEditor } from './worktree-review-bindings';
import type { PersistedWorktreeReviewDraft } from './worktree-review-persistence-contract';
import { WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS } from './worktree-review-persistence-constants';
import type {
  WorktreeReviewConfiguration,
  WorktreeReviewSendResult,
  WorktreeReviewSubmission,
} from './worktree-review-send';

export type WorktreeReviewScope = Pick<
  WorktreeReviewCapture,
  'userId' | 'organizationId' | 'workspaceScope'
>;

type FrozenReviewBatch = {
  destinationKiloSessionId: string;
  submission: WorktreeReviewSubmission;
};

export type WorktreeReviewDraft = {
  scope: WorktreeReviewScope;
  comments: readonly WorktreeReviewComment[];
  editor: WorktreeReviewEditor | null;
  overall: string;
  destinationKiloSessionId: string | null;
  allowOlderCapture: boolean;
  delivery:
    | { phase: 'idle' }
    | { phase: 'preparing' }
    | { phase: 'sending' | 'unknown'; batch: FrozenReviewBatch };
  error?: string;
};

export type WorktreeReviewOutcome = WorktreeReviewSendResult;

export type { PersistedWorktreeReviewDraft };

export type WorktreeReviewPersistence = {
  load: (key: string) => Promise<PersistedWorktreeReviewDraft | null>;
  save: (key: string, value: PersistedWorktreeReviewDraft) => Promise<void> | void;
  clear: (key: string) => Promise<void> | void;
};

export type WorktreeReviewHydrationStatus = 'pending' | 'ready' | 'failed';

export { WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS };
export const WORKTREE_REVIEW_PERSISTENCE_DEBOUNCE_MS = 250;

type WorktreeReviewHydrationOverlay = {
  destinationKiloSessionId: string | null;
  overall: string;
};

const worktreeReviewScopeKeySchema = z.tuple([
  z.string().min(1).max(1_024),
  z.string().min(1).max(1_024).nullable(),
  z.string().min(1).max(1_024),
]);

export function worktreeReviewScopeKey(scope: WorktreeReviewScope): string {
  return JSON.stringify([scope.userId, scope.organizationId, scope.workspaceScope]);
}

export function parseWorktreeReviewScopeKey(key: string): WorktreeReviewScope | null {
  try {
    const parsed = worktreeReviewScopeKeySchema.safeParse(JSON.parse(key));
    if (!parsed.success) return null;
    return {
      userId: parsed.data[0],
      organizationId: parsed.data[1] ?? undefined,
      workspaceScope: parsed.data[2],
    };
  } catch {
    return null;
  }
}

export function createWorktreeReviewDraft(scope: WorktreeReviewScope): WorktreeReviewDraft {
  return {
    scope,
    comments: [],
    editor: null,
    overall: '',
    destinationKiloSessionId: null,
    allowOlderCapture: false,
    delivery: { phase: 'idle' },
  };
}

export function hasPendingWorktreeReview(draft: WorktreeReviewDraft): boolean {
  return (
    draft.comments.length > 0 ||
    draft.editor !== null ||
    draft.overall.trim().length > 0 ||
    draft.delivery.phase !== 'idle'
  );
}

export function getWorktreeReviewSourceSessionIds(draft: WorktreeReviewDraft | null): string[] {
  return [
    ...new Set([
      ...(draft?.comments.map(comment => comment.anchor.capture.sourceCloudAgentSessionId) ?? []),
      ...(draft?.editor ? [draft.editor.anchor.capture.sourceCloudAgentSessionId] : []),
    ]),
  ];
}

export function currentWorktreeReviewCapture(
  scope: WorktreeReviewScope,
  sourceCloudAgentSessionId: string,
  snapshot: WorktreeChangesSnapshot | null | undefined,
  file?: { path: string; scope?: WorktreeReviewCapture['scope'] }
): WorktreeReviewCapture | null {
  if (!snapshot) return null;
  if (!file) {
    return createWorktreeReviewCapture({ scope, sourceCloudAgentSessionId, snapshot });
  }
  const listed = snapshot.files.find(
    entry => entry.path === file.path && entry.scope === file.scope
  );
  if (!listed) return null;
  return createWorktreeReviewCapture({
    scope,
    sourceCloudAgentSessionId,
    snapshot,
    file: { revision: listed.revision, scope: file.scope },
  });
}

export function worktreeReviewSavedReadOptions<TQueryKey extends QueryKey>(
  queryFn: QueryFunction<GetWorktreeChangesOutput, TQueryKey> | typeof skipToken | undefined,
  { requireCapture = true }: { requireCapture?: boolean } = {}
) {
  return {
    structuralSharing: preserveNewerWorktreeChanges,
    queryFn: async (context: Parameters<QueryFunction<GetWorktreeChangesOutput, TQueryKey>>[0]) => {
      if (typeof queryFn !== 'function') throw new Error('The saved capture is unavailable.');
      const result = validateWorktreeChangesOutput(await queryFn(context));
      if (requireCapture && !result.snapshot) throw new Error('The saved capture is unavailable.');
      return result;
    },
  };
}

export function snapshotWorktreeReviewConfiguration(
  destinationKiloSessionId: string,
  activeKiloSessionId: string | null | undefined,
  sessionConfig:
    | Partial<Pick<SessionConfig, 'mode' | 'model' | 'variant' | 'runtimeAgents'>>
    | null
    | undefined
): WorktreeReviewConfiguration | undefined {
  if (destinationKiloSessionId !== activeKiloSessionId || !sessionConfig) return undefined;
  const selected = resolveSendSelection(sessionConfig);
  if (!selected.model.trim()) return undefined;
  return Object.freeze({
    mode: selected.mode,
    model: selected.model,
    variant: selected.variant,
  });
}

function sameEditorAnchor(left: WorktreeReviewEditor, right: WorktreeReviewEditor): boolean {
  return (
    left.commentId === right.commentId &&
    left.anchor.path === right.anchor.path &&
    sameWorktreeReviewCapture(left.anchor.capture, right.anchor.capture) &&
    left.anchor.range.side === right.anchor.range.side &&
    left.anchor.range.startLine === right.anchor.range.startLine &&
    left.anchor.range.endLine === right.anchor.range.endLine
  );
}

function sameWorktreeReviewAnchor(
  left: WorktreeReviewAnchor,
  right: WorktreeReviewAnchor
): boolean {
  if (left === right) return true;
  if (
    left.path !== right.path ||
    left.range.side !== right.range.side ||
    left.range.startLine !== right.range.startLine ||
    left.range.endLine !== right.range.endLine ||
    left.quote.source !== right.quote.source ||
    left.quote.lines.length !== right.quote.lines.length ||
    !sameWorktreeReviewCapture(left.capture, right.capture)
  ) {
    return false;
  }
  return left.quote.lines.every((line, index) => {
    const other = right.quote.lines[index];
    return (
      other !== undefined &&
      line.lineNumber === other.lineNumber &&
      line.kind === other.kind &&
      line.text === other.text
    );
  });
}

function sameReviewEditor(
  left: WorktreeReviewEditor | null,
  right: WorktreeReviewEditor | null
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.commentId === right.commentId &&
    left.text === right.text &&
    sameWorktreeReviewAnchor(left.anchor, right.anchor)
  );
}

function sameReviewComments(
  left: readonly WorktreeReviewComment[],
  right: readonly WorktreeReviewComment[]
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((comment, index) => {
    const other = right[index];
    if (comment === other) return true;
    return (
      other !== undefined &&
      comment.id === other.id &&
      comment.text === other.text &&
      sameWorktreeReviewAnchor(comment.anchor, other.anchor)
    );
  });
}

function sameReviewDelivery(
  left: WorktreeReviewDraft['delivery'],
  right: WorktreeReviewDraft['delivery']
): boolean {
  if (left === right) return true;
  if (left.phase !== right.phase) return false;
  if (left.phase === 'sending' || left.phase === 'unknown') {
    return right.phase === left.phase && left.batch === right.batch;
  }
  return true;
}

function sameWorktreeReviewDraft(left: WorktreeReviewDraft, right: WorktreeReviewDraft): boolean {
  if (left === right) return true;
  return (
    left.scope.userId === right.scope.userId &&
    left.scope.organizationId === right.scope.organizationId &&
    left.scope.workspaceScope === right.scope.workspaceScope &&
    left.overall === right.overall &&
    left.destinationKiloSessionId === right.destinationKiloSessionId &&
    left.allowOlderCapture === right.allowOlderCapture &&
    left.error === right.error &&
    sameReviewDelivery(left.delivery, right.delivery) &&
    sameReviewEditor(left.editor, right.editor) &&
    sameReviewComments(left.comments, right.comments)
  );
}

function samePersistedWorktreeReviewDraft(
  left: WorktreeReviewDraft,
  right: WorktreeReviewDraft
): boolean {
  return (
    left.overall === right.overall &&
    left.destinationKiloSessionId === right.destinationKiloSessionId &&
    left.allowOlderCapture === right.allowOlderCapture &&
    sameReviewEditor(left.editor, right.editor) &&
    sameReviewComments(left.comments, right.comments)
  );
}

function persistedDraft(draft: WorktreeReviewDraft): PersistedWorktreeReviewDraft {
  return {
    version: 1,
    comments: [...draft.comments],
    editor: draft.editor,
    overall: draft.overall,
    destinationKiloSessionId: draft.destinationKiloSessionId,
    allowOlderCapture: draft.allowOlderCapture,
  };
}

function hasPersistedDraftContent(value: PersistedWorktreeReviewDraft): boolean {
  return (
    value.comments.length > 0 ||
    value.editor !== null ||
    value.overall.trim().length > 0 ||
    value.destinationKiloSessionId !== null ||
    value.allowOlderCapture
  );
}

function draftFromPersisted(
  scope: WorktreeReviewScope,
  persisted: PersistedWorktreeReviewDraft
): WorktreeReviewDraft {
  return {
    scope,
    comments: persisted.comments,
    editor: persisted.editor,
    overall: persisted.overall,
    destinationKiloSessionId: persisted.destinationKiloSessionId,
    allowOlderCapture: persisted.allowOlderCapture,
    delivery: { phase: 'idle' },
  };
}

function withTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs = WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS
) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Worktree review persistence timed out.')),
      timeoutMs
    );
    Promise.resolve(promise).then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export function createWorktreeReviewStore(persistence?: WorktreeReviewPersistence) {
  let drafts: ReadonlyMap<string, WorktreeReviewDraft> = new Map();
  const listeners = new Set<() => void>();
  const hydration = new Map<string, WorktreeReviewHydrationStatus>();
  const hydrationGeneration = new Map<string, number>();
  const persistGeneration = new Map<string, number>();
  const hydrationOverlays = new Map<string, WorktreeReviewHydrationOverlay>();
  const getHydrationOverlay = (key: string) =>
    hydrationOverlays.get(key) ?? {
      destinationKiloSessionId: null,
      overall: '',
    };

  const notify = () => {
    listeners.forEach(listener => listener());
  };

  const touch = () => {
    drafts = new Map(drafts);
    notify();
  };

  const getDraft = (scope: WorktreeReviewScope) => {
    const key = worktreeReviewScopeKey(scope);
    ensureHydration(scope);
    return drafts.get(key) ?? createWorktreeReviewDraft(scope);
  };

  type PersistLoop = {
    promise: Promise<void>;
    runExtra: (operation: () => void | Promise<void>) => void;
  };
  const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const persistDirty = new Set<string>();
  const persistLoops = new Map<string, PersistLoop>();

  const clearPersistTimer = (key: string) => {
    const timer = persistTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    persistTimers.delete(key);
  };

  const invalidatePersistedDraft = (key: string) => {
    persistGeneration.set(key, (persistGeneration.get(key) ?? 0) + 1);
    clearPersistTimer(key);
    persistDirty.delete(key);
  };

  const wrapPersistOperation = (
    key: string,
    generation: number,
    operation: PromiseLike<void> | void
  ): void | Promise<void> => {
    const result = operation;
    if (!result || typeof result.then !== 'function') {
      settlePersistOperation(key, generation);
      return;
    }
    const tracked = Promise.resolve(result);
    void tracked.then(
      () => settlePersistOperation(key, generation),
      () => settlePersistOperation(key, generation)
    );
    return withTimeout(tracked).then(
      () => undefined,
      () => undefined
    );
  };

  const persistSnapshotOnce = (key: string): void | Promise<void> => {
    if (!persistence) return;
    const generation = persistGeneration.get(key) ?? 0;
    const current = drafts.get(key);
    const value = current ? persistedDraft(current) : null;
    const operation =
      value && hasPersistedDraftContent(value)
        ? persistence.save(key, value)
        : persistence.clear(key);
    return wrapPersistOperation(key, generation, operation);
  };

  const clearSnapshotOnce = (key: string): void | Promise<void> => {
    if (!persistence) return;
    const generation = persistGeneration.get(key) ?? 0;
    return wrapPersistOperation(key, generation, persistence.clear(key));
  };

  const startPersistLoop = (key: string): PersistLoop => {
    const active = persistLoops.get(key);
    if (active) return active;
    let resolveLoop!: () => void;
    const promise = new Promise<void>(resolve => {
      resolveLoop = resolve;
    });
    let pendingOps = 0;
    let stepping = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (persistLoops.get(key) === loop) persistLoops.delete(key);
      resolveLoop();
    };
    const onOpSettled = () => {
      pendingOps -= 1;
      if (pendingOps === 0 && !stepping) step();
    };
    const trackOp = (op: void | Promise<void>) => {
      if (!op) return;
      pendingOps += 1;
      void op.then(onOpSettled, onOpSettled);
    };
    const step = () => {
      if (stepping || pendingOps > 0) return;
      stepping = true;
      try {
        while (pendingOps === 0) {
          if (!persistence || hydration.get(key) !== 'ready') {
            persistDirty.delete(key);
            finish();
            return;
          }
          if (!persistDirty.delete(key)) {
            finish();
            return;
          }
          let next: void | Promise<void>;
          try {
            next = persistSnapshotOnce(key);
          } catch {
            continue;
          }
          trackOp(next);
        }
      } finally {
        stepping = false;
      }
      if (pendingOps === 0 && !finished) step();
    };
    const loop: PersistLoop = {
      promise,
      runExtra(operation) {
        if (finished) return;
        let next: void | Promise<void>;
        try {
          next = operation();
        } catch {
          return;
        }
        trackOp(next);
      },
    };
    persistLoops.set(key, loop);
    step();
    return loop;
  };

  function settlePersistOperation(key: string, generation: number) {
    if ((persistGeneration.get(key) ?? 0) === generation) return;
    persistDirty.add(key);
    if (!persistence || hydration.get(key) !== 'ready') return;
    void startPersistLoop(key);
  }

  const requestImmediatePersist = (key: string) => {
    clearPersistTimer(key);
    if (!persistence || hydration.get(key) !== 'ready') return;
    persistDirty.add(key);
    void startPersistLoop(key);
  };

  const requestImmediateClear = (key: string) => {
    clearPersistTimer(key);
    if (!persistence || hydration.get(key) !== 'ready') return;
    const active = persistLoops.get(key);
    if (!active) {
      persistDirty.add(key);
      void startPersistLoop(key);
      return;
    }
    active.runExtra(() => clearSnapshotOnce(key));
  };

  const scheduleDebouncedPersist = (key: string) => {
    if (!persistence || hydration.get(key) !== 'ready') return;
    clearPersistTimer(key);
    const timer = setTimeout(() => {
      if (persistTimers.get(key) === timer) persistTimers.delete(key);
      requestImmediatePersist(key);
    }, WORKTREE_REVIEW_PERSISTENCE_DEBOUNCE_MS);
    persistTimers.set(key, timer);
  };

  type PersistMode = 'none' | 'debounced' | 'immediate';

  const write = (
    draft: WorktreeReviewDraft,
    mode: PersistMode = 'immediate',
    { force = false }: { force?: boolean } = {}
  ) => {
    const key = worktreeReviewScopeKey(draft.scope);
    const previous = drafts.get(key);
    const baseline = previous ?? createWorktreeReviewDraft(draft.scope);
    if (!force && sameWorktreeReviewDraft(baseline, draft)) return false;
    drafts = new Map(drafts).set(key, draft);
    if (
      mode !== 'none' &&
      persistence &&
      hydration.get(key) === 'ready' &&
      (force || !samePersistedWorktreeReviewDraft(baseline, draft))
    ) {
      if (mode === 'debounced') scheduleDebouncedPersist(key);
      else requestImmediatePersist(key);
    }
    notify();
    return true;
  };

  const failHydration = (key: string, generation: number) => {
    if (hydrationGeneration.get(key) !== generation) return;
    hydration.set(key, 'failed');
    touch();
  };

  const hydrate = async (scope: WorktreeReviewScope, key: string, generation: number) => {
    if (!persistence) return;
    let restored: PersistedWorktreeReviewDraft | null;
    try {
      restored = await withTimeout(persistence.load(key));
    } catch {
      failHydration(key, generation);
      return;
    }
    if (hydrationGeneration.get(key) !== generation) return;
    const current = drafts.get(key);
    const base = restored ? draftFromPersisted(scope, restored) : createWorktreeReviewDraft(scope);
    const overlay = hydrationOverlays.get(key);
    const merged = {
      ...base,
      destinationKiloSessionId: overlay?.destinationKiloSessionId ?? base.destinationKiloSessionId,
      overall: overlay?.overall.trim() ? overlay.overall : base.overall,
      allowOlderCapture: current?.allowOlderCapture || base.allowOlderCapture,
      delivery: { phase: 'idle' as const },
      error: undefined,
    };
    hydration.set(key, 'ready');
    hydrationOverlays.delete(key);
    write(merged, 'immediate', { force: true });
  };

  function ensureHydration(scope: WorktreeReviewScope) {
    if (!persistence) return;
    const key = worktreeReviewScopeKey(scope);
    if (hydration.has(key)) return;
    const generation = (hydrationGeneration.get(key) ?? 0) + 1;
    hydrationGeneration.set(key, generation);
    hydration.set(key, 'pending');
    void hydrate(scope, key, generation);
  }

  const edit = (
    scope: WorktreeReviewScope,
    update: (draft: WorktreeReviewDraft) => WorktreeReviewDraft,
    mode: PersistMode = 'immediate'
  ) => {
    const draft = getDraft(scope);
    if (draft.delivery.phase !== 'idle') return false;
    write(update(draft), mode);
    return true;
  };

  return {
    getSnapshot: () => drafts,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getDraft,
    getHydration(key: string): WorktreeReviewHydrationStatus {
      return hydration.get(key) ?? (persistence ? 'pending' : 'ready');
    },
    flushPersistence(scope?: WorktreeReviewScope): Promise<void> {
      const scopeKey = scope ? worktreeReviewScopeKey(scope) : null;
      const keys = new Set<string>();
      for (const key of persistTimers.keys()) {
        if (!scopeKey || key === scopeKey) keys.add(key);
      }
      for (const key of persistDirty) {
        if (!scopeKey || key === scopeKey) keys.add(key);
      }
      const waits: Promise<void>[] = [];
      for (const key of keys) {
        clearPersistTimer(key);
        if (!persistence || hydration.get(key) !== 'ready') {
          persistDirty.delete(key);
          continue;
        }
        persistDirty.add(key);
        waits.push(startPersistLoop(key).promise);
      }
      if (scopeKey) {
        const active = persistLoops.get(scopeKey);
        if (active && !keys.has(scopeKey)) waits.push(active.promise);
      } else {
        for (const [key, active] of persistLoops) {
          if (!keys.has(key)) waits.push(active.promise);
        }
      }
      return Promise.all(waits).then(() => undefined);
    },
    setDestination(scope: WorktreeReviewScope, destinationKiloSessionId: string | null) {
      if (persistence) {
        const key = worktreeReviewScopeKey(scope);
        const overlay = getHydrationOverlay(key);
        hydrationOverlays.set(key, {
          ...overlay,
          destinationKiloSessionId,
        });
      }
      edit(scope, draft => ({ ...draft, destinationKiloSessionId, error: undefined }));
    },
    setAllowOlderCapture(scope: WorktreeReviewScope, allowOlderCapture: boolean) {
      edit(scope, draft => ({ ...draft, allowOlderCapture, error: undefined }));
    },
    setOverall(scope: WorktreeReviewScope, overall: string) {
      if (persistence) {
        const key = worktreeReviewScopeKey(scope);
        const overlay = getHydrationOverlay(key);
        hydrationOverlays.set(key, { ...overlay, overall });
      }
      edit(scope, draft => ({ ...draft, overall, error: undefined }), 'debounced');
    },
    setEditor(scope: WorktreeReviewScope, editor: WorktreeReviewEditor | null) {
      ensureHydration(scope);
      const key = worktreeReviewScopeKey(scope);
      if (hydration.get(key) === 'pending') return false;
      return edit(
        scope,
        draft => {
          if (editor && !sameWorktreeReviewScope(scope, editor.anchor.capture)) return draft;
          if (draft.editor && editor && !sameEditorAnchor(draft.editor, editor)) {
            return {
              ...draft,
              error: 'Save or discard the open comment before selecting other lines.',
            };
          }
          return { ...draft, editor, error: undefined };
        },
        'debounced'
      );
    },
    saveEditor(scope: WorktreeReviewScope, newCommentId: string) {
      ensureHydration(scope);
      if (hydration.get(worktreeReviewScopeKey(scope)) === 'pending') return false;
      return edit(scope, draft => {
        const editor = draft.editor;
        if (!editor) return draft;
        const result = editor.commentId
          ? updateWorktreeReviewComment(draft.comments, editor.commentId, editor.text)
          : addWorktreeReviewComment(draft.comments, {
              id: newCommentId,
              anchor: editor.anchor,
              text: editor.text,
            });
        return result.ok
          ? {
              ...draft,
              comments: result.value,
              editor: null,
              allowOlderCapture: false,
              error: undefined,
            }
          : { ...draft, error: result.error };
      });
    },
    removeComment(scope: WorktreeReviewScope, id: string) {
      ensureHydration(scope);
      if (hydration.get(worktreeReviewScopeKey(scope)) === 'pending') return false;
      return edit(scope, draft => ({
        ...draft,
        comments: removeWorktreeReviewComment(draft.comments, id),
        editor: draft.editor?.commentId === id ? null : draft.editor,
        allowOlderCapture: false,
        error: undefined,
      }));
    },
    replacePathComments(
      scope: WorktreeReviewScope,
      path: string,
      comments: readonly WorktreeReviewComment[]
    ) {
      ensureHydration(scope);
      if (hydration.get(worktreeReviewScopeKey(scope)) === 'pending') return false;
      return edit(scope, draft => ({
        ...draft,
        comments: [
          ...draft.comments.filter(comment => comment.anchor.path !== path),
          ...comments.filter(comment => comment.anchor.path === path),
        ],
        error: undefined,
      }));
    },
    discardDraft(scope: WorktreeReviewScope) {
      if (getDraft(scope).delivery.phase !== 'idle') return false;
      const key = worktreeReviewScopeKey(scope);
      invalidatePersistedDraft(key);
      write(createWorktreeReviewDraft(scope), 'none');
      requestImmediateClear(key);
      return true;
    },
    async send({
      scope,
      activeKiloSessionId,
      activeSessionConfig,
      prepare,
      submit,
      isScopeCurrent,
      onAccepted,
    }: {
      scope: WorktreeReviewScope;
      activeKiloSessionId?: string | null;
      activeSessionConfig?: SessionConfig | null;
      prepare: (
        draft: WorktreeReviewDraft,
        configuration: WorktreeReviewConfiguration | undefined
      ) => Promise<WorktreeReviewResult<WorktreeReviewSubmission>>;
      submit: (submission: WorktreeReviewSubmission) => Promise<WorktreeReviewOutcome>;
      isScopeCurrent: () => boolean;
      onAccepted: (destinationKiloSessionId: string, delivery: 'sent' | 'queued') => void;
    }): Promise<WorktreeReviewOutcome | null> {
      const draft = getDraft(scope);
      if (draft.delivery.phase === 'preparing' || draft.delivery.phase === 'sending') return null;
      if (!isScopeCurrent()) return null;
      let batch: FrozenReviewBatch;
      if (draft.delivery.phase === 'unknown') {
        batch = draft.delivery.batch;
        write({ ...draft, delivery: { phase: 'sending', batch }, error: undefined }, 'none');
      } else {
        if (draft.editor || !draft.destinationKiloSessionId || draft.comments.length === 0) {
          write(
            {
              ...draft,
              error: draft.editor
                ? 'Save or discard the open comment before sending the review.'
                : 'Add feedback and choose a destination chat before sending.',
            },
            'none'
          );
          return null;
        }
        const configuration = snapshotWorktreeReviewConfiguration(
          draft.destinationKiloSessionId,
          activeKiloSessionId,
          activeSessionConfig
        );
        write({ ...draft, delivery: { phase: 'preparing' }, error: undefined }, 'none');
        let prepared: WorktreeReviewResult<WorktreeReviewSubmission>;
        try {
          prepared = await prepare(draft, configuration);
        } catch {
          prepared = {
            ok: false,
            error: 'Could not prepare this review. Check access and try again.',
          };
        }
        if (!prepared.ok || !isScopeCurrent()) {
          write(
            {
              ...draft,
              delivery: { phase: 'idle' },
              error: prepared.ok
                ? 'The account or organization changed. Review was not sent.'
                : prepared.error,
            },
            'none'
          );
          return null;
        }
        batch = {
          destinationKiloSessionId: draft.destinationKiloSessionId,
          submission: prepared.value,
        };
        write({ ...draft, delivery: { phase: 'sending', batch }, error: undefined }, 'none');
      }
      let outcome: WorktreeReviewOutcome;
      try {
        outcome = await submit(batch.submission);
      } catch {
        outcome = {
          status: 'unknown',
          error: 'Delivery could not be confirmed. Retry to check this same review batch.',
        };
      }
      if (outcome.status === 'accepted') {
        const key = worktreeReviewScopeKey(scope);
        invalidatePersistedDraft(key);
        hydrationGeneration.set(key, (hydrationGeneration.get(key) ?? 0) + 1);
        hydration.set(key, 'ready');
        hydrationOverlays.delete(key);
        write(createWorktreeReviewDraft(scope), 'none');
        if (persistence) {
          requestImmediatePersist(key);
          const active = persistLoops.get(key);
          if (active) {
            try {
              await withTimeout(active.promise);
            } catch {
              // An IDB failure must not block an accepted review or leave its memory state locked.
            }
          }
        }
        if (isScopeCurrent()) onAccepted(batch.destinationKiloSessionId, outcome.delivery);
      } else {
        write(
          {
            ...draft,
            delivery:
              outcome.status === 'unknown' ? { phase: 'unknown', batch } : { phase: 'idle' },
            error: outcome.error,
          },
          'none'
        );
      }
      return outcome;
    },
  };
}
