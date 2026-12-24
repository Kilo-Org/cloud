/* eslint-disable max-lines -- Request, persistence, and auto-approve share one lock and one settle contract. */
import { atom, getDefaultStore } from 'jotai';
import type { AgentMode } from '@/src/shared/agent-conversation';
import type { PendingAgentMemoryDraft } from '@/src/shared/agent-memories';
import { loadMemorySettings } from '@/src/shared/agent-memory-settings';
import type { AgentMemorySettingsStorageArea } from '@/src/shared/agent-memory-settings';
import {
  addAgentMemory,
  captureMemoryWriteScope,
  clearPendingAgentMemoryDraft,
  savePendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import type {
  AgentMemoriesStorageArea,
  MemoryWriteScope,
} from '@/src/shared/agent-memories-storage';
import type { AgentWorkflowInput, PendingAgentWorkflowDraft } from '@/src/shared/agent-workflows';
import { hashWorkflowScript } from '@/src/shared/agent-workflows';
import {
  addAgentWorkflow,
  captureWorkflowWriteScope,
  clearPendingWorkflowDraft,
  loadWorkflowSettings,
  savePendingWorkflowDraft,
  updateAgentWorkflow,
} from '@/src/shared/agent-workflows-storage';
import type {
  AgentWorkflowsStorageArea,
  WorkflowWriteScope,
} from '@/src/shared/agent-workflows-storage';

export type ApprovalFailureCode = 'store_full';

/* AutoApproved is true only for saves applied without a card, enabled by the
   per-kind auto-approve setting. Every card approval reports false. */
export type ApprovalOutcome =
  | { status: 'approved'; savedId: string; autoApproved: boolean }
  | { status: 'rejected' }
  | { status: 'aborted' }
  | { status: 'failed'; reason: string; code?: ApprovalFailureCode };

export const isStoreFullError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'AgentMemoryStoreFullError' || error.name === 'AgentWorkflowStoreFullError');

const isMemoryScopeChangedError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AgentMemoryScopeChangedError';

const isWorkflowScopeChangedError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AgentWorkflowScopeChangedError';

export const isStoreFullApprovalOutcome = (
  outcome: ApprovalOutcome
): outcome is Extract<ApprovalOutcome, { status: 'failed' }> =>
  outcome.status === 'failed' && outcome.code === 'store_full';

export type ApprovalKind = 'workflow' | 'memory';

export type ApprovalDraft = PendingAgentMemoryDraft | PendingAgentWorkflowDraft;

export type PendingApprovalEntry =
  | {
      draft: PendingAgentMemoryDraft;
      kind: 'memory';
      memoryScope?: MemoryWriteScope;
      settle: (outcome: ApprovalOutcome) => void;
    }
  | {
      draft: PendingAgentWorkflowDraft;
      kind: 'workflow';
      settle: (outcome: ApprovalOutcome) => void;
      workflowScope?: WorkflowWriteScope;
    };

export type PendingLifecycle =
  | { phase: 'idle' }
  | { phase: 'locked' }
  | { phase: 'pending'; entry: PendingApprovalEntry }
  | { phase: 'settling'; entry: PendingApprovalEntry };

const idleLifecycle: PendingLifecycle = { phase: 'idle' };

// Canonical lifecycle state. Approval entry and single-flight lock derive from it.
export const pendingLifecycleAtom = atom<PendingLifecycle>(idleLifecycle);

export const pendingApprovalAtom = atom<
  PendingApprovalEntry | undefined,
  [PendingApprovalEntry | undefined],
  void
>(
  get => {
    const lifecycle = get(pendingLifecycleAtom);
    return lifecycle.phase === 'pending' || lifecycle.phase === 'settling'
      ? lifecycle.entry
      : undefined;
  },
  (get, set, entry) => {
    if (entry === undefined) {
      set(pendingLifecycleAtom, idleLifecycle);
      return;
    }
    const lifecycle = get(pendingLifecycleAtom);
    if (
      (lifecycle.phase === 'pending' || lifecycle.phase === 'settling') &&
      lifecycle.entry === entry
    ) {
      return;
    }
    set(pendingLifecycleAtom, { entry, phase: 'pending' });
  }
);

export const pendingLockAtom = atom<boolean, [boolean], void>(
  get => get(pendingLifecycleAtom).phase !== 'idle',
  (get, set, locked) => {
    const lifecycle = get(pendingLifecycleAtom);
    if (locked) {
      if (lifecycle.phase === 'idle') {
        set(pendingLifecycleAtom, { phase: 'locked' });
      }
      return;
    }
    if (lifecycle.phase === 'locked') {
      set(pendingLifecycleAtom, idleLifecycle);
    }
  }
);

type ApprovalStore = ReturnType<typeof getDefaultStore>;
type EntryFinalizer = (outcome: ApprovalOutcome) => void;

const entryFinalizers = new WeakMap<PendingApprovalEntry, EntryFinalizer>();
// In-flight settlements keyed by entry; concurrent decisions await draft cleanup.
const entrySettlements = new WeakMap<PendingApprovalEntry, Promise<ApprovalOutcome | void>>();

interface ActiveLock {
  canceled: boolean;
  done: Promise<void>;
  complete: () => void;
}

// In-flight request locks keyed by store; cleanup invalidates ownership and waits for release.
const activeLocks = new WeakMap<ApprovalStore, ActiveLock>();

// In-flight reload-path decisions keyed by store. They own no lifecycle entry, so cleanup waits for them here.
const directDecisions = new WeakMap<ApprovalStore, Set<Promise<ApprovalOutcome>>>();

const clearLifecycleForEntry = (store: ApprovalStore, entry: PendingApprovalEntry): void => {
  const lifecycle = store.get(pendingLifecycleAtom);
  if (
    (lifecycle.phase === 'pending' || lifecycle.phase === 'settling') &&
    lifecycle.entry === entry
  ) {
    store.set(pendingLifecycleAtom, idleLifecycle);
  }
};

const finalizeEntry = (
  store: ApprovalStore,
  entry: PendingApprovalEntry,
  outcome: ApprovalOutcome
): void => {
  const finalize = entryFinalizers.get(entry);
  if (finalize === undefined) {
    clearLifecycleForEntry(store, entry);
    entry.settle(outcome);
    return;
  }
  finalize(outcome);
};

/**
 * Settle the pending approval for `kind`, if one is pending.
 *
 * Clears the lifecycle atom before invoking `entry.settle`, so repeated calls
 * are no-ops and at-most-once settlement holds by construction. Entries of the
 * other kind and an absent entry are left untouched.
 */
export const settlePendingApproval = (
  store: ApprovalStore,
  kind: ApprovalKind,
  outcome: ApprovalOutcome
): void => {
  const lifecycle = store.get(pendingLifecycleAtom);
  if (lifecycle.phase !== 'pending' || lifecycle.entry.kind !== kind) {
    return;
  }
  const { entry } = lifecycle;
  store.set(pendingLifecycleAtom, idleLifecycle);
  finalizeEntry(store, entry, outcome);
};

const clearActiveLifecycle = async (store: ApprovalStore): Promise<void> => {
  const lifecycle = store.get(pendingLifecycleAtom);
  if (lifecycle.phase === 'idle') {
    return;
  }
  if (lifecycle.phase === 'locked') {
    const lock = activeLocks.get(store);
    if (lock === undefined) {
      store.set(pendingLifecycleAtom, idleLifecycle);
      return;
    }
    // Keep the lock registered until its owner releases it.
    // Overlapping cleanup callers await the same in-flight request.
    lock.canceled = true;
    await lock.done;
    if (store.get(pendingLifecycleAtom).phase === 'locked' && activeLocks.get(store) === lock) {
      activeLocks.delete(store);
      store.set(pendingLifecycleAtom, idleLifecycle);
    }
    return;
  }
  if (lifecycle.phase === 'pending') {
    store.set(pendingLifecycleAtom, idleLifecycle);
    finalizeEntry(store, lifecycle.entry, { status: 'aborted' });
    return;
  }
  const settlement = entrySettlements.get(lifecycle.entry);
  if (settlement === undefined) {
    store.set(pendingLifecycleAtom, idleLifecycle);
    finalizeEntry(store, lifecycle.entry, { status: 'aborted' });
    return;
  }
  try {
    await settlement;
  } catch {
    // The owning settlement applies its own outcome; cleanup still waits for it to finish.
  }
  const current = store.get(pendingLifecycleAtom);
  if (
    (current.phase === 'pending' || current.phase === 'settling') &&
    current.entry === lifecycle.entry
  ) {
    store.set(pendingLifecycleAtom, idleLifecycle);
    finalizeEntry(store, lifecycle.entry, { status: 'aborted' });
  }
};

/**
 * Drop any in-flight approval without a user decision.
 *
 * Clears the lifecycle atom to idle, cancels a request that still holds the
 * lock, and waits for any active settlement and any reload-path decision to
 * finish before returning, so a previous account's card, lock, and storage work
 * cannot survive an account switch. A pending approval resolves as aborted.
 */
export const clearPendingApproval = async (
  store: ApprovalStore = getDefaultStore()
): Promise<void> => {
  await clearActiveLifecycle(store);

  const inFlight = directDecisions.get(store);
  if (inFlight === undefined) {
    return;
  }

  // A decision can start while an earlier one is awaited, so the set is drained rather than read once.
  while (inFlight.size > 0) {
    // eslint-disable-next-line no-await-in-loop -- each round waits for the decisions that joined during the last
    await Promise.allSettled(inFlight);
  }
};

/* Unified storage area that satisfies the memory, memory-settings, and
   workflow storage contracts. */
type UnifiedStorage = AgentMemoriesStorageArea &
  AgentMemorySettingsStorageArea &
  AgentWorkflowsStorageArea;

const isMemoryDraft = (draft: ApprovalDraft): draft is PendingAgentMemoryDraft => 'text' in draft;

const isWorkflowDraft = (draft: ApprovalDraft): draft is PendingAgentWorkflowDraft =>
  'script' in draft && 'scopeOrigin' in draft;

// eslint-disable-next-line max-params -- The store, kind, draft, and captured write scopes are separate inputs.
const persistDraft = async (
  storage: UnifiedStorage,
  kind: ApprovalKind,
  draft: ApprovalDraft,
  workflowScope?: WorkflowWriteScope,
  memoryScope?: MemoryWriteScope
): Promise<void> => {
  if (kind === 'memory' && isMemoryDraft(draft)) {
    await savePendingAgentMemoryDraft(storage, draft, memoryScope);
    return;
  }
  if (kind === 'workflow' && isWorkflowDraft(draft)) {
    await savePendingWorkflowDraft(storage, draft, workflowScope);
    return;
  }
  throw new Error('Approval draft does not match its kind.');
};

// eslint-disable-next-line max-params -- The store, kind, and captured write scopes are separate inputs.
const clearDraft = async (
  storage: UnifiedStorage,
  kind: ApprovalKind,
  workflowScope?: WorkflowWriteScope,
  memoryScope?: MemoryWriteScope
): Promise<void> => {
  if (kind === 'memory') {
    await clearPendingAgentMemoryDraft(storage, memoryScope);
    return;
  }
  await clearPendingWorkflowDraft(storage, workflowScope);
};

/**
 * Persist a save decision.
 *
 * Approve: persist the record FIRST, then clear the stored draft, return approved
 * with autoApproved false (a card approval).
 * Persist failure (e.g. store full): KEEP the draft and return { status: 'failed', reason }.
 * Reject: clear the draft, return rejected.
 *
 * The caller disables its buttons while applying so persist-then-clear cannot double-fire.
 */
// eslint-disable-next-line max-params -- The public approval contract needs storage, kind, draft, decision, and optional write scopes.
export const applyApprovalDecision = async (
  storage: UnifiedStorage,
  kind: ApprovalKind,
  draft: ApprovalDraft,
  approved: boolean,
  approvalScope?: WorkflowWriteScope,
  approvalMemoryScope?: MemoryWriteScope
): Promise<ApprovalOutcome> => {
  const workflowScope =
    kind === 'workflow' ? (approvalScope ?? captureWorkflowWriteScope()) : undefined;
  const memoryScope =
    kind === 'memory' ? (approvalMemoryScope ?? captureMemoryWriteScope()) : undefined;
  if (!approved) {
    try {
      await clearDraft(storage, kind, workflowScope, memoryScope);
    } catch {
      // Draft could not be cleared — still report rejected so the caller does not throw.
    }
    return { status: 'rejected' };
  }

  if (kind === 'memory') {
    if (!isMemoryDraft(draft)) {
      return { reason: 'Approval draft does not match its kind.', status: 'failed' };
    }
    const memoryDraft = draft;
    const input = {
      createdAt: memoryDraft.createdAt,
      pageTitle: memoryDraft.pageTitle,
      pageUrl: memoryDraft.pageUrl,
      text: memoryDraft.text,
      ...(memoryDraft.truncated === undefined ? {} : { truncated: memoryDraft.truncated }),
      ...(memoryDraft.note !== undefined && memoryDraft.note.trim().length > 0
        ? { note: memoryDraft.note.trim() }
        : {}),
    };
    try {
      const saved = await addAgentMemory(storage, input, memoryScope);
      await clearPendingAgentMemoryDraft(storage, memoryScope);
      return { autoApproved: false, savedId: saved.id, status: 'approved' };
    } catch (error) {
      if (isStoreFullError(error)) {
        return { code: 'store_full', reason: 'Memory store is full.', status: 'failed' };
      }
      if (isMemoryScopeChangedError(error)) {
        return { status: 'aborted' };
      }
      return {
        reason: error instanceof Error ? error.message : 'Failed to save memory.',
        status: 'failed',
      };
    }
  }

  if (!isWorkflowDraft(draft)) {
    return { reason: 'Approval draft does not match its kind.', status: 'failed' };
  }
  const workflowDraft = draft;
  const approvedScriptHash = await hashWorkflowScript(workflowDraft.script);
  const input: AgentWorkflowInput = {
    approvedScriptHash,
    description: workflowDraft.description,
    name: workflowDraft.name,
    scopeOrigin: workflowDraft.scopeOrigin,
    script: workflowDraft.script,
    // Empty string is the "cleared" sentinel (survives JSON, never a valid real value).
    // Map it to undefined so updateAgentWorkflow detects the key via Object.hasOwn
    // And removes the field from storage. Params use the empty array the same way.
    ...(workflowDraft.params === undefined
      ? {}
      : { params: workflowDraft.params.length === 0 ? undefined : workflowDraft.params }),
    ...(workflowDraft.pathPrefix === undefined || workflowDraft.pathPrefix === null
      ? {}
      : { pathPrefix: workflowDraft.pathPrefix === '' ? undefined : workflowDraft.pathPrefix }),
    ...(workflowDraft.startUrl === undefined || workflowDraft.startUrl === null
      ? {}
      : { startUrl: workflowDraft.startUrl === '' ? undefined : workflowDraft.startUrl }),
  };

  try {
    if (workflowDraft.workflowId !== undefined) {
      const updated = await updateAgentWorkflow(
        storage,
        workflowDraft.workflowId,
        input,
        workflowScope
      );
      await clearPendingWorkflowDraft(storage, workflowScope);
      return { autoApproved: false, savedId: updated.id, status: 'approved' };
    }

    const saved = await addAgentWorkflow(storage, input, workflowScope);
    await clearPendingWorkflowDraft(storage, workflowScope);
    return { autoApproved: false, savedId: saved.id, status: 'approved' };
  } catch (error) {
    if (isStoreFullError(error)) {
      return { code: 'store_full', reason: 'Workflow store is full.', status: 'failed' };
    }
    if (isWorkflowScopeChangedError(error)) {
      return { status: 'aborted' };
    }
    return {
      reason: error instanceof Error ? error.message : 'Failed to save workflow.',
      status: 'failed',
    };
  }
};

export interface PendingDecisionOptions {
  readonly onOutcome?: (outcome: ApprovalOutcome) => void;
}

/**
 * Apply a card approve/reject decision against the active approval.
 *
 * Claims the pending entry (phase -> settling) before awaiting persistence and
 * draft cleanup, so an abort or concurrent decision cannot interleave. If an
 * abort already claimed settlement, returns aborted without touching storage.
 * Without an active in-memory entry (the reload path), applies the decision
 * directly and registers it so account cleanup waits for its storage writes.
 */
// eslint-disable-next-line max-params -- The decision contract needs store, storage, kind, draft, and decision.
export const decidePendingApproval = async (
  store: ApprovalStore,
  storage: UnifiedStorage,
  kind: ApprovalKind,
  draft: ApprovalDraft,
  approved: boolean,
  options?: PendingDecisionOptions
): Promise<ApprovalOutcome> => {
  const applyDecision = async (
    workflowScope?: WorkflowWriteScope,
    memoryScope?: MemoryWriteScope
  ): Promise<ApprovalOutcome> => {
    try {
      return await applyApprovalDecision(
        storage,
        kind,
        draft,
        approved,
        workflowScope,
        memoryScope
      );
    } catch (error) {
      return {
        reason: error instanceof Error ? error.message : `Failed to save ${kind}.`,
        status: 'failed',
      };
    }
  };

  const lifecycle = store.get(pendingLifecycleAtom);
  if (lifecycle.phase === 'settling' && lifecycle.entry.kind === kind) {
    // Another settlement owns draft cleanup; wait so callers cannot reload mid-cleanup.
    const settlement = entrySettlements.get(lifecycle.entry);
    if (settlement !== undefined) {
      try {
        await settlement;
      } catch {
        // The owning settlement already applied its outcome; report aborted.
      }
    }
    return { status: 'aborted' };
  }
  if (lifecycle.phase !== 'pending' || lifecycle.entry.kind !== kind) {
    // The outcome handler is part of the decision: it can touch storage too.
    const decision = (async (): Promise<ApprovalOutcome> => {
      const outcome = await applyDecision();
      options?.onOutcome?.(outcome);
      return outcome;
    })();
    const inFlight = directDecisions.get(store) ?? new Set<Promise<ApprovalOutcome>>();
    directDecisions.set(store, inFlight.add(decision));
    try {
      return await decision;
    } finally {
      inFlight.delete(decision);
    }
  }

  const { entry } = lifecycle;
  store.set(pendingLifecycleAtom, { entry, phase: 'settling' });
  const settlement = (async (): Promise<ApprovalOutcome> => {
    const outcome = await applyDecision(
      entry.kind === 'workflow' ? entry.workflowScope : undefined,
      entry.kind === 'memory' ? entry.memoryScope : undefined
    );
    try {
      options?.onOutcome?.(outcome);
    } finally {
      entrySettlements.delete(entry);
      finalizeEntry(store, entry, outcome);
    }
    return outcome;
  })();
  entrySettlements.set(entry, settlement);
  return settlement;
};

export interface RequestApprovalOptions {
  readonly mode?: AgentMode | undefined;
}

/**
 * Request user approval for a save. Persists the draft to storage FIRST, then sets the atom,
 * and returns a Promise that settles exactly once (first-wins).
 *
 * Only Dangerous Mode checks auto-approve settings: a workflow save reads
 * autoApproveWorkflowChanges, a memory save reads autoApproveMemorySaves. When the
 * setting enables it, the save applies immediately without a card and returns
 * approved with autoApproved true. Safe Mode (or an omitted mode) never reads or
 * honors those settings and always shows the approval card. A failed settings read
 * falls back to the approval card (the cautious path, since auto-approve cannot be
 * verified); a hash failure returns failed.
 *
 * Single-flight: if another approval is already pending, returns failed immediately.
 * Persist failure: returns failed without setting the atom — the card never shows.
 *
 * On signal abort: clears the atom and the stored draft and settles aborted.
 * On settle: ALWAYS clears the atom entry.
 */
// eslint-disable-next-line max-params -- The public approval contract needs storage, kind, draft, signal, and mode options.
export const requestApproval = async (
  storage: UnifiedStorage,
  kind: ApprovalKind,
  draft: ApprovalDraft,
  signal: AbortSignal,
  options?: RequestApprovalOptions
): Promise<ApprovalOutcome> => {
  const atomStore = getDefaultStore();
  const workflowScope = kind === 'workflow' ? captureWorkflowWriteScope() : undefined;
  const memoryScope = kind === 'memory' ? captureMemoryWriteScope() : undefined;

  if (atomStore.get(pendingLifecycleAtom).phase !== 'idle') {
    return { reason: 'Another approval is already pending.', status: 'failed' };
  }

  const { promise: lockDone, resolve: completeLock } = Promise.withResolvers<void>();
  const lock: ActiveLock = { canceled: false, complete: completeLock, done: lockDone };
  activeLocks.set(atomStore, lock);
  atomStore.set(pendingLifecycleAtom, { phase: 'locked' });

  const ownsLockEntry = (): boolean => activeLocks.get(atomStore) === lock;
  const stillOwnsLock = (): boolean => ownsLockEntry() && !lock.canceled;

  const releaseLock = (): void => {
    if (ownsLockEntry()) {
      activeLocks.delete(atomStore);
      if (atomStore.get(pendingLifecycleAtom).phase === 'locked') {
        atomStore.set(pendingLifecycleAtom, idleLifecycle);
      }
    }
    lock.complete();
  };

  try {
    let autoApprove = false;
    if (options?.mode === 'dangerous') {
      try {
        if (kind === 'workflow') {
          const workflowSettings = await loadWorkflowSettings(storage);
          autoApprove = workflowSettings.autoApproveWorkflowChanges;
        } else {
          const memorySettings = await loadMemorySettings(storage);
          autoApprove = memorySettings.autoApproveMemorySaves;
        }
      } catch {
        // A failed settings read must not block the save.
        // Auto-approve cannot be verified, so fall through to the approval card.
        autoApprove = false;
      }
    }

    // Cleanup may have canceled this request while it awaited settings.
    if (!stillOwnsLock() || signal.aborted) {
      return { status: 'aborted' };
    }

    if (autoApprove) {
      try {
        if (signal.aborted) {
          return { status: 'aborted' };
        }
        const outcome = await applyApprovalDecision(
          storage,
          kind,
          draft,
          true,
          workflowScope,
          memoryScope
        );
        if (!stillOwnsLock()) {
          return { status: 'aborted' };
        }
        if (outcome.status === 'approved') {
          return { autoApproved: true, savedId: outcome.savedId, status: 'approved' };
        }
        return outcome;
      } catch (error) {
        if (!stillOwnsLock()) {
          return { status: 'aborted' };
        }
        return {
          reason: error instanceof Error ? error.message : `Failed to save ${kind}.`,
          status: 'failed',
        };
      }
    }

    try {
      await persistDraft(storage, kind, draft, workflowScope, memoryScope);
    } catch (error) {
      if (
        !stillOwnsLock() ||
        isMemoryScopeChangedError(error) ||
        isWorkflowScopeChangedError(error)
      ) {
        return { status: 'aborted' };
      }
      return {
        reason: error instanceof Error ? error.message : 'Failed to persist draft.',
        status: 'failed',
      };
    }

    if (!stillOwnsLock() || signal.aborted) {
      // Canceled or aborted after persisting: remove the draft without publishing an entry.
      try {
        await clearDraft(storage, kind, workflowScope, memoryScope);
      } catch {
        // Best-effort draft cleanup on abort must not reject settlement.
      }
      return { status: 'aborted' };
    }

    // eslint-disable-next-line promise/avoid-new -- intentional promise for first-wins abort handling
    return await new Promise<ApprovalOutcome>(resolve => {
      let settled = false;
      // eslint-disable-next-line init-declarations -- assigned before the atom publishes it.
      let entry!: PendingApprovalEntry;

      const finalize = (outcome: ApprovalOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entrySettlements.delete(entry);
        clearLifecycleForEntry(atomStore, entry);
        resolve(outcome);
      };

      const entrySettle = (outcome: ApprovalOutcome): void => {
        if (settled) {
          return;
        }
        const lifecycle = atomStore.get(pendingLifecycleAtom);
        if (lifecycle.phase !== 'pending' || lifecycle.entry !== entry) {
          return;
        }
        finalize(outcome);
      };

      const abortSettlement = (): Promise<void> => {
        const lifecycle = atomStore.get(pendingLifecycleAtom);
        if (lifecycle.phase !== 'pending' || lifecycle.entry !== entry) {
          return Promise.resolve();
        }
        atomStore.set(pendingLifecycleAtom, { entry, phase: 'settling' });
        const settlement = (async () => {
          try {
            await clearDraft(storage, kind, workflowScope, memoryScope);
          } catch {
            // Best-effort draft cleanup on abort must not reject settlement.
          }
          finalize({ status: 'aborted' });
        })();
        entrySettlements.set(entry, settlement);
        return settlement;
      };

      const onAbort = (): void => {
        void abortSettlement();
      };

      // Branch on kind so TypeScript can narrow the discriminated union.
      if (kind === 'memory' && isMemoryDraft(draft)) {
        const memoryDraft = draft;
        entry = {
          draft: memoryDraft,
          kind: 'memory',
          ...(memoryScope === undefined ? {} : { memoryScope }),
          settle: entrySettle,
        };
      } else if (kind === 'workflow' && isWorkflowDraft(draft)) {
        const workflowDraft = draft;
        entry = {
          draft: workflowDraft,
          kind: 'workflow',
          settle: entrySettle,
          ...(workflowScope === undefined ? {} : { workflowScope }),
        };
      } else {
        releaseLock();
        resolve({ reason: 'Approval draft does not match its kind.', status: 'failed' });
        return;
      }

      // A cleanup that canceled the request must not publish a stale entry.
      if (!stillOwnsLock()) {
        resolve({ status: 'aborted' });
        return;
      }

      entryFinalizers.set(entry, finalize);
      activeLocks.delete(atomStore);
      atomStore.set(pendingLifecycleAtom, { entry, phase: 'pending' });
      lock.complete();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  } finally {
    releaseLock();
  }
};
