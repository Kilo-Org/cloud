/* eslint-disable max-lines -- the coalesced save state machine keeps optimistic projection, rollback, flush ordering, and idle eviction together in one owner */
import { type QueryClient } from '@tanstack/react-query';

import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { AccountChangedError } from '@/lib/hooks/account-save-chain';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  type ConfigPatch,
  type ReviewConfigData,
  type ReviewerPlatform,
} from '@/lib/code-reviewer-config';
import { nextMutationGeneration } from '@/lib/hooks/mutation-generations';
import { type ReviewerBillingRefusal } from '@/lib/hooks/reviewer-refusal';

export const REVIEW_CONFIG_SAVE_DEBOUNCE_MS = 500;

/** Upper bound on remembered scope+platform senders before idle ones are evicted. */
export const REVIEW_CONFIG_SAVE_SENDERS_MAX = 32;

/** How long an idle sender (no timer, pending patch, or in-flight save) is kept. */
export const REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS = 10 * 60 * 1000;

/**
 * Everything one coalesced save needs to act on its own scope, even after the
 * hook instance that started it has re-rendered for another scope or unmounted.
 */
export type ReviewConfigSaveContext = {
  scope: string;
  platform: ReviewerPlatform;
  senderKey: string;
  queryKey: readonly unknown[];
  webhookWarningQueryKey: readonly unknown[];
  epoch: number;
  refusal: ReviewerBillingRefusal;
  queryClient: QueryClient;
};

/** One dispatched save, sent through the mutation so its callbacks stay fenced. */
export type ReviewConfigSaveVars = {
  patch: ConfigPatch;
  // The cache snapshot before the burst's first optimistic edit.
  baseline: ReviewConfigData | undefined;
  coalesced: true;
};

type ReviewConfigSaveBatch = {
  patch: ConfigPatch;
  baseline: ReviewConfigData | undefined;
  generation: number;
};

type ReviewConfigSaveHandler = (...args: unknown[]) => void;

export type ReviewConfigSaveCallOptions = {
  onSuccess?(...args: unknown[]): void;
  onError?(...args: unknown[]): void;
  onSettled?(...args: unknown[]): void;
};

export type ReviewConfigSaveDispatchMeta = {
  context: ReviewConfigSaveContext | null;
  senderKey: string;
  epoch: number;
  generation: number;
  batch: ReviewConfigSaveBatch;
  queryClient: QueryClient | null;
  released: boolean;
  // Per-call mutation options accumulated from every tap merged into this
  // batch, so each tap's callbacks still run when the merged save settles.
  callOptions: ReviewConfigSaveCallOptions | undefined;
  // Per-call callback phases already invoked for this dispatch. Callbacks run
  // from dispatch metadata instead of the shared observer's current call
  // options, which a newer batch would overwrite.
  callOptionsInvoked: {
    onSuccess: boolean;
    onError: boolean;
    onSettled: boolean;
  };
  // Set synchronously whenever a coalesced save is dispatched, so a toggle
  // queued next waits behind this save in user-action order.
  chainReservation: Promise<unknown> | null;
};

export type ReviewConfigSaveSender = {
  key: string;
  timer: ReturnType<typeof setTimeout> | null;
  // The merged patch for the burst waiting on the debounce timer.
  pendingPatch: ConfigPatch | null;
  // Per-call mutation options collected from the taps merged into the pending
  // burst, in tap order.
  pendingCallOptions: ReviewConfigSaveCallOptions[];
  // The pre-burst cache snapshot used to roll back a failed coalesced save.
  baseline: ReviewConfigData | undefined;
  // The mutation trigger of the hook instance that currently owns this key.
  mutate: ((vars: ReviewConfigSaveVars) => void) | null;
  mutateAsync: ((vars: ReviewConfigSaveVars) => Promise<void>) | null;
  // The flush trigger used by a reviewer toggle: it registers its save chain
  // slot synchronously so the toggle queues behind the save in FIFO order.
  flush: ((vars: ReviewConfigSaveVars) => Promise<void>) | null;
  // The scope-safe snapshot captured when the latest edit armed this sender.
  context: ReviewConfigSaveContext | null;
  // Cache coordinates from the latest edit, used to roll back a cancelled
  // pending patch even before a full scope context has been captured.
  queryClient: QueryClient | null;
  queryKey: readonly unknown[] | null;
  // The auth epoch this sender's state belongs to.
  epoch: number;
  // Coalesced saves waiting on the account save chain or the network.
  inFlight: number;
  // Last read/write time, used to bound the idle sender cache.
  touchedAt: number;
  // The cache snapshot before the earliest unsettled optimistic edit.
  baseData: ReviewConfigData | undefined;
  // Whether baseData holds a valid snapshot for the active/pending edits.
  hasBase: boolean;
  // Dispatched coalesced batches, in send order.
  active: ReviewConfigSaveBatch[];
  // The generation of the latest optimistic tap waiting on the debounce timer.
  pendingGeneration: number | null;
  // Toggles sharing this key whose save flush must defer its own settle.
  toggleWrites: number;
  // Whether the current burst already claimed its single post-write settle.
  settleClaimed: boolean;
  // Independent debounced state machines (repo selection, council) sharing this
  // scope+platform cache entry. Their timers and pending intents participate in
  // lifecycle, eviction, clearing, and pre-toggle flushing.
  aux: Map<string, ReviewConfigSaveAuxSlot>;
};

export type ReviewConfigSaveAuxSlot = {
  isIdle(): boolean;
  hasPending(): boolean;
  clearTimer(): void;
  clearPending(): void;
  flush(): Promise<void> | null;
};

export type ReviewConfigSaveCoalescer<
  Result = unknown,
  Options extends ReviewConfigSaveCallOptions = ReviewConfigSaveCallOptions,
> = {
  mutate: (patch: ConfigPatch, options?: Options) => void;
  mutateAsync: (patch: ConfigPatch, options?: Options) => Promise<Result>;
};

type ReviewConfigSaveMutationTriggers<Result = unknown> = {
  mutate: (vars: ReviewConfigSaveVars) => void;
  mutateAsync: (vars: ReviewConfigSaveVars) => Promise<Result>;
  flush?: (vars: ReviewConfigSaveVars) => Promise<Result>;
};

export type ReviewConfigSaveCoalesceInput<Result = unknown> = {
  senderKey: string;
  epoch: number;
  queryKey: readonly unknown[];
  queryClient: QueryClient;
  mutation: ReviewConfigSaveMutationTriggers<Result>;
  context?: ReviewConfigSaveContext;
  nextGeneration?: () => number;
};

// One pending debounced send per scope+platform. The timer closes over the
// sender state, so a remount never retargets an older timer. Each entry records
// the auth epoch it was created under, and an entry created under another
// epoch is replaced before it is read.
const reviewConfigSaveSenders = new Map<string, ReviewConfigSaveSender>();

// Subscribers observing whether a scope+platform has an armed debounce or an
// unsettled save. `useSaveReviewConfig` publishes it as part of `isPending`.
const reviewConfigSaveStateListeners = new Set<() => void>();

export function notifyReviewConfigSaveState(): void {
  for (const listener of reviewConfigSaveStateListeners) {
    listener();
  }
}

export function subscribeReviewConfigSaveState(listener: () => void): () => void {
  reviewConfigSaveStateListeners.add(listener);
  return () => {
    reviewConfigSaveStateListeners.delete(listener);
  };
}

export function isReviewConfigSavePending(key: string, epoch: number): boolean {
  const sender = reviewConfigSaveSenders.get(key);
  if (sender === undefined || sender.epoch !== epoch) {
    return false;
  }
  return (
    sender.pendingPatch !== null ||
    sender.timer !== null ||
    sender.inFlight > 0 ||
    sender.active.length > 0 ||
    hasPendingReviewConfigSaveAux(sender)
  );
}

// Every dispatched patch object maps to the scope snapshot and batch that
// produced it. Callbacks look up this metadata from the variables they receive
// rather than from the hook closure, so a reused MutationObserver that has been
// re-rendered for another scope still acts on the patch's original scope.
const dispatchMetaByPatch = new WeakMap<object, ReviewConfigSaveDispatchMeta>();

/**
 * True while `epoch` is the current auth epoch and no sign-out teardown is in
 * flight. The debounce fire, the flush, and the save callbacks check it before
 * they read or write the shared sender entry.
 */
export function isReviewConfigSaveEpochCurrent(epoch: number): boolean {
  return isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

function hasPendingReviewConfigSaveAux(sender: ReviewConfigSaveSender): boolean {
  return [...sender.aux.values()].some(slot => slot.hasPending());
}

function isIdleReviewConfigSaveSender(sender: ReviewConfigSaveSender): boolean {
  return (
    sender.timer === null &&
    sender.pendingPatch === null &&
    sender.pendingCallOptions.length === 0 &&
    sender.inFlight === 0 &&
    sender.toggleWrites === 0 &&
    sender.active.length === 0 &&
    [...sender.aux.values()].every(slot => slot.isIdle())
  );
}

function clearReviewConfigSaveSenderTimers(sender: ReviewConfigSaveSender): void {
  clearTimeout(sender.timer ?? undefined);
  sender.timer = null;
  for (const slot of sender.aux.values()) {
    slot.clearTimer();
  }
}

function pruneReviewConfigSaveSenders(now: number, limit: number, protectedKey?: string): void {
  for (const [key, sender] of reviewConfigSaveSenders) {
    if (
      isIdleReviewConfigSaveSender(sender) &&
      now - sender.touchedAt >= REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS
    ) {
      reviewConfigSaveSenders.delete(key);
    }
  }
  if (reviewConfigSaveSenders.size <= limit) {
    return;
  }
  const idle = [...reviewConfigSaveSenders.entries()]
    .filter(([, sender]) => isIdleReviewConfigSaveSender(sender))
    .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
  for (const [key] of idle) {
    if (reviewConfigSaveSenders.size <= limit) {
      break;
    }
    if (key !== protectedKey) {
      reviewConfigSaveSenders.delete(key);
    }
  }
}

export function getReviewConfigSaveSender(key: string, epoch: number): ReviewConfigSaveSender {
  const now = Date.now();
  const existing = reviewConfigSaveSenders.get(key);
  const existingExpired =
    existing === undefined
      ? false
      : existing.epoch === epoch &&
        isIdleReviewConfigSaveSender(existing) &&
        now - existing.touchedAt >= REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS;
  if (existing?.epoch === epoch && !existingExpired) {
    existing.touchedAt = now;
    // Drop excess idle entries on hits too, without evicting the sender the
    // caller is about to reuse.
    pruneReviewConfigSaveSenders(now, REVIEW_CONFIG_SAVE_SENDERS_MAX, key);
    return existing;
  }
  if (existing !== undefined) {
    clearReviewConfigSaveSenderTimers(existing);
    reviewConfigSaveSenders.delete(key);
    notifyReviewConfigSaveState();
  }
  // Leave one slot for the new entry when an idle sender can make room; active
  // senders never get evicted because their pending edits still need to flush.
  pruneReviewConfigSaveSenders(now, REVIEW_CONFIG_SAVE_SENDERS_MAX - 1);
  const sender: ReviewConfigSaveSender = {
    key,
    timer: null,
    pendingPatch: null,
    pendingCallOptions: [],
    baseline: undefined,
    mutate: null,
    mutateAsync: null,
    flush: null,
    context: null,
    queryClient: null,
    queryKey: null,
    epoch,
    inFlight: 0,
    touchedAt: now,
    baseData: undefined,
    hasBase: false,
    active: [],
    pendingGeneration: null,
    toggleWrites: 0,
    settleClaimed: false,
    aux: new Map(),
  };
  reviewConfigSaveSenders.set(key, sender);
  return sender;
}

/**
 * Drops every pending debounced send together with its armed timer.
 * `clearSessionScopedState` calls this from the account boundary.
 */
export function clearReviewConfigSaveSenders(): void {
  for (const sender of reviewConfigSaveSenders.values()) {
    clearReviewConfigSaveSenderTimers(sender);
  }
  reviewConfigSaveSenders.clear();
  notifyReviewConfigSaveState();
}

/**
 * Drops the pending state of one auxiliary sender kind across every retained
 * scope+platform entry, leaving the main config sender and other auxiliary
 * kinds untouched.
 */
export function clearReviewConfigSaveAuxSlot(kind: string): void {
  for (const sender of reviewConfigSaveSenders.values()) {
    const slot = sender.aux.get(kind);
    if (slot !== undefined) {
      slot.clearPending();
      sender.aux.delete(kind);
    }
  }
  notifyReviewConfigSaveState();
}

/** Test-only: how many scope+platform senders are currently retained. */
export function reviewConfigSaveSenderCount(): number {
  return reviewConfigSaveSenders.size;
}

function isReviewConfigSaveVars(
  vars: ConfigPatch | ReviewConfigSaveVars
): vars is ReviewConfigSaveVars {
  return 'coalesced' in vars;
}

export function getReviewConfigSaveDispatchMeta(
  patch: ConfigPatch | undefined
): ReviewConfigSaveDispatchMeta | null {
  if (patch === undefined) {
    return null;
  }
  return dispatchMetaByPatch.get(patch) ?? null;
}

export function mergePendingReviewConfigPatch(
  sender: ReviewConfigSaveSender,
  patch: ConfigPatch,
  options: {
    baseline?: ReviewConfigData;
    callOptions?: ReviewConfigSaveCallOptions;
  } = {}
): void {
  const { baseline, callOptions } = options;
  if (sender.pendingPatch === null) {
    sender.pendingPatch = { ...patch };
    sender.baseline = baseline;
    sender.pendingCallOptions = callOptions === undefined ? [] : [callOptions];
  } else {
    sender.pendingPatch = { ...sender.pendingPatch, ...patch };
    if (callOptions !== undefined) {
      sender.pendingCallOptions.push(callOptions);
    }
  }
  sender.settleClaimed = false;
  sender.touchedAt = Date.now();
  notifyReviewConfigSaveState();
}

export function takeReviewConfigSaveCallHandler(
  meta: ReviewConfigSaveDispatchMeta | null,
  phase: 'onSuccess' | 'onError' | 'onSettled'
): ReviewConfigSaveCallOptions['onSuccess'] {
  if (meta === null || meta.callOptionsInvoked[phase]) {
    return undefined;
  }
  meta.callOptionsInvoked[phase] = true;
  return meta.callOptions?.[phase];
}

type PendingReviewConfigPatch = {
  vars: ReviewConfigSaveVars;
  callOptions: ReviewConfigSaveCallOptions[];
  generation: number;
};

function rollbackPendingPatch(sender: ReviewConfigSaveSender): void {
  const patch = sender.pendingPatch;
  if (patch === null) {
    return;
  }
  const context = sender.context;
  const queryClient = context?.queryClient ?? sender.queryClient;
  const queryKey = context?.queryKey ?? sender.queryKey;
  if (
    !sender.hasBase ||
    sender.baseData === undefined ||
    queryClient === null ||
    queryKey === null
  ) {
    return;
  }
  let projected = sender.baseData;
  for (const batch of sender.active) {
    projected = mergeConfigPatch(projected, batch.patch);
  }
  const keys = Object.keys(patch) as (keyof ReviewConfigData)[];
  const restoredFields = pickConfigFields(projected, keys);
  queryClient.setQueryData<ReviewConfigData>(queryKey, old => {
    if (!old) {
      return old;
    }
    return { ...old, ...restoredFields };
  });
}

function clearPendingReviewConfigPatch(sender: ReviewConfigSaveSender): void {
  if (sender.timer !== null) {
    clearTimeout(sender.timer);
    sender.timer = null;
  }
  // The optimistic edit was already written when the tap armed the timer.
  // Restore the fields whose send was cancelled so a transient sign-out that
  // does not clear the cache cannot leave unsent values behind. An epoch
  // change owns a new cache, so leave that cache untouched.
  if (isCurrentAuthEpoch(sender.epoch)) {
    rollbackPendingPatch(sender);
  }
  sender.pendingPatch = null;
  sender.pendingCallOptions = [];
  sender.baseline = undefined;
  sender.pendingGeneration = null;
  if (sender.active.length === 0 && sender.inFlight === 0) {
    sender.baseData = undefined;
    sender.hasBase = false;
  }
  notifyReviewConfigSaveState();
}

function takePendingReviewConfigPatch(
  sender: ReviewConfigSaveSender
): PendingReviewConfigPatch | null {
  if (sender.timer !== null) {
    clearTimeout(sender.timer);
    sender.timer = null;
  }
  const patch = sender.pendingPatch;
  if (patch === null) {
    sender.baseline = undefined;
    sender.pendingCallOptions = [];
    sender.pendingGeneration = null;
    return null;
  }
  const baseline = sender.baseline;
  const callOptions = sender.pendingCallOptions;
  const generation = sender.pendingGeneration ?? 0;
  sender.pendingPatch = null;
  sender.pendingCallOptions = [];
  sender.baseline = undefined;
  sender.pendingGeneration = null;
  sender.touchedAt = Date.now();
  notifyReviewConfigSaveState();
  return { vars: { patch, baseline, coalesced: true }, callOptions, generation };
}

function beginReviewConfigSave(sender: ReviewConfigSaveSender): void {
  sender.inFlight += 1;
  sender.settleClaimed = false;
  sender.touchedAt = Date.now();
  notifyReviewConfigSaveState();
}

function endReviewConfigSave(sender: ReviewConfigSaveSender): void {
  if (sender.inFlight > 0) {
    sender.inFlight -= 1;
  }
  sender.touchedAt = Date.now();
  pruneReviewConfigSaveSenders(sender.touchedAt, REVIEW_CONFIG_SAVE_SENDERS_MAX);
  notifyReviewConfigSaveState();
}

function hasPendingReviewConfigPatch(sender: ReviewConfigSaveSender): boolean {
  return sender.pendingPatch !== null || sender.timer !== null;
}

export function hasPendingReviewConfigSave(key: string, epoch: number): boolean {
  const sender = reviewConfigSaveSenders.get(key);
  return (
    sender?.epoch === epoch &&
    (hasPendingReviewConfigPatch(sender) || hasPendingReviewConfigSaveAux(sender))
  );
}

export function beginReviewerToggleWrite(key: string, epoch: number): void {
  const sender = getReviewConfigSaveSender(key, epoch);
  sender.toggleWrites += 1;
  sender.settleClaimed = false;
  sender.touchedAt = Date.now();
}

export function endReviewerToggleWrite(key: string, epoch: number): void {
  const sender = reviewConfigSaveSenders.get(key);
  if (sender === undefined || sender.epoch !== epoch) {
    return;
  }
  if (sender.toggleWrites > 0) {
    sender.toggleWrites -= 1;
  }
  sender.touchedAt = Date.now();
  pruneReviewConfigSaveSenders(sender.touchedAt, REVIEW_CONFIG_SAVE_SENDERS_MAX);
}

const REVIEW_CONFIG_SAVE_HANDLER_KEYS = ['onSuccess', 'onError', 'onSettled'] as const;

/**
 * Fans out the per-call mutation handlers accumulated from every coalesced
 * tap so each caller's onSuccess/onError/onSettled still runs once when the
 * merged save settles.
 */
function mergeReviewConfigSaveCallOptions(
  optionsList: readonly ReviewConfigSaveCallOptions[]
): ReviewConfigSaveCallOptions | undefined {
  if (optionsList.length === 0) {
    return undefined;
  }
  if (optionsList.length === 1) {
    return optionsList[0];
  }
  const merged: ReviewConfigSaveCallOptions = {};
  for (const key of REVIEW_CONFIG_SAVE_HANDLER_KEYS) {
    const handlers = optionsList
      .map(options => options[key])
      .filter((handler): handler is ReviewConfigSaveHandler => handler !== undefined);
    if (handlers.length === 1) {
      merged[key] = handlers[0];
    } else if (handlers.length > 1) {
      merged[key] = (...args) => {
        let failure: unknown = undefined;
        let hasFailure = false;
        for (const handler of handlers) {
          try {
            handler(...args);
          } catch (error) {
            if (!hasFailure) {
              failure = error;
              hasFailure = true;
            }
          }
        }
        if (hasFailure) {
          throw failure;
        }
      };
    }
  }
  return merged;
}

type ReviewConfigSaveDispatchInput = {
  senderKey: string;
  epoch: number;
  patch: ConfigPatch;
  baseline: ReviewConfigData | undefined;
  generation: number;
  callOptions: ReviewConfigSaveCallOptions | undefined;
};

function prepareReviewConfigSaveDispatch(
  sender: ReviewConfigSaveSender,
  input: ReviewConfigSaveDispatchInput
): ReviewConfigSaveVars {
  const vars: ReviewConfigSaveVars = {
    patch: input.patch,
    baseline: input.baseline,
    coalesced: true,
  };
  const batch: ReviewConfigSaveBatch = {
    patch: input.patch,
    baseline: input.baseline,
    generation: input.generation,
  };
  sender.active.push(batch);
  beginReviewConfigSave(sender);
  const context = sender.context;
  const meta: ReviewConfigSaveDispatchMeta = {
    context,
    senderKey: input.senderKey,
    epoch: input.epoch,
    generation: input.generation,
    batch,
    queryClient: context?.queryClient ?? sender.queryClient,
    released: false,
    callOptions: input.callOptions,
    callOptionsInvoked: { onSuccess: false, onError: false, onSettled: false },
    chainReservation: null,
  };
  dispatchMetaByPatch.set(input.patch, meta);
  return vars;
}

function defaultGeneration(queryKey: readonly unknown[]): number {
  return nextMutationGeneration(JSON.stringify(queryKey));
}

/**
 * Schedules the trailing-edge debounced send. Each call resets the timer, so
 * rapid edits merge into the sender's pending patch and flush once.
 */
export function scheduleReviewConfigSend(sender: ReviewConfigSaveSender): void {
  sender.touchedAt = Date.now();
  if (sender.timer !== null) {
    clearTimeout(sender.timer);
  }
  sender.timer = setTimeout(() => {
    sender.timer = null;
    sender.touchedAt = Date.now();
    if (!isReviewConfigSaveEpochCurrent(sender.epoch)) {
      clearPendingReviewConfigPatch(sender);
      pruneReviewConfigSaveSenders(sender.touchedAt, REVIEW_CONFIG_SAVE_SENDERS_MAX);
      return;
    }
    // Do not clear the pending edit when its trigger is missing: keeping it
    // lets a later tap or flush retry instead of silently losing the edit.
    const mutate = sender.mutate;
    if (mutate === null || sender.pendingPatch === null) {
      return;
    }
    const pending = takePendingReviewConfigPatch(sender);
    if (pending === null) {
      return;
    }
    const prepared = prepareReviewConfigSaveDispatch(sender, {
      senderKey: sender.key,
      epoch: sender.epoch,
      patch: pending.vars.patch,
      baseline: pending.vars.baseline,
      generation: pending.generation,
      callOptions: mergeReviewConfigSaveCallOptions(pending.callOptions),
    });
    mutate(prepared);
  }, REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
  notifyReviewConfigSaveState();
}

/**
 * Flushes a pending debounced save immediately, awaiting its settlement. The
 * reviewer toggle calls this before queueing itself so the config edit the
 * user made first reaches the server first.
 */
// eslint-disable-next-line typescript-eslint/promise-function-async -- must return null synchronously when no debounced save is pending
export function flushPendingReviewConfigSave(key: string, epoch: number): Promise<void> | null {
  const sender = reviewConfigSaveSenders.get(key);
  if (sender === undefined || sender.epoch !== epoch) {
    return null;
  }
  if (!isReviewConfigSaveEpochCurrent(epoch)) {
    clearPendingReviewConfigPatch(sender);
    for (const slot of sender.aux.values()) {
      slot.clearPending();
    }
    pruneReviewConfigSaveSenders(Date.now(), REVIEW_CONFIG_SAVE_SENDERS_MAX);
    return null;
  }
  const pendingFlushes: Promise<void>[] = [];
  const trigger = sender.flush ?? sender.mutateAsync;
  if (trigger !== null && sender.pendingPatch !== null) {
    const pending = takePendingReviewConfigPatch(sender);
    if (pending !== null) {
      const prepared = prepareReviewConfigSaveDispatch(sender, {
        senderKey: sender.key,
        epoch,
        patch: pending.vars.patch,
        baseline: pending.vars.baseline,
        generation: pending.generation,
        callOptions: mergeReviewConfigSaveCallOptions(pending.callOptions),
      });
      pendingFlushes.push(
        (async () => {
          try {
            await trigger(prepared);
          } catch {
            // The save mutation reports its own failure and rolls back its baseline.
          }
        })()
      );
    }
  }
  for (const slot of sender.aux.values()) {
    const flush = slot.flush();
    if (flush !== null) {
      pendingFlushes.push(flush);
    }
  }
  if (pendingFlushes.length === 0) {
    return null;
  }
  if (pendingFlushes.length === 1) {
    return pendingFlushes[0] ?? null;
  }
  return (async () => {
    await Promise.all(pendingFlushes);
  })();
}

/**
 * Marks one dispatched coalesced batch settled. The sender folds a successful
 * patch into its confirmed baseline, or removes a failed patch from the
 * optimistic projection while keeping newer active/pending edits intact.
 */
export function releaseReviewConfigSave(
  meta: ReviewConfigSaveDispatchMeta,
  outcome: 'success' | 'failure',
  options: { applyCache?: boolean } = {}
): boolean {
  if (meta.released) {
    return false;
  }
  const sender = reviewConfigSaveSenders.get(meta.senderKey);
  if (sender === undefined || sender.epoch !== meta.epoch) {
    meta.released = true;
    return false;
  }
  const index = sender.active.indexOf(meta.batch);
  if (index === -1) {
    meta.released = true;
    return false;
  }
  sender.active.splice(index, 1);
  if (sender.inFlight > 0) {
    sender.inFlight -= 1;
  }
  meta.released = true;
  sender.touchedAt = Date.now();
  if (outcome === 'success') {
    if (sender.baseData !== undefined) {
      sender.baseData = mergeConfigPatch(sender.baseData, meta.batch.patch);
    }
  } else if (options.applyCache !== false) {
    applyFailedPatchRollback(sender, meta);
  }
  if (sender.active.length === 0 && sender.pendingPatch === null && sender.inFlight === 0) {
    sender.baseData = undefined;
    sender.hasBase = false;
    sender.pendingGeneration = null;
  }
  // A burst of more than REVIEW_CONFIG_SAVE_SENDERS_MAX simultaneous live keys
  // is allowed to exceed the cap only while those writes are active; once a
  // write settles, fold the idle entries back under the cap.
  pruneReviewConfigSaveSenders(sender.touchedAt, REVIEW_CONFIG_SAVE_SENDERS_MAX);
  notifyReviewConfigSaveState();
  return true;
}

function mergeConfigPatch(data: ReviewConfigData, patch: ConfigPatch): ReviewConfigData {
  const next: ReviewConfigData = { ...data };
  return Object.assign(next, patch);
}

// eslint-disable-next-line typescript-eslint/no-unnecessary-type-parameters -- K keeps the restored-field assignment correlated with ReviewConfigData's keys
function pickConfigFields<K extends keyof ReviewConfigData>(
  data: ReviewConfigData,
  keys: readonly K[]
): Partial<ReviewConfigData> {
  const picked: Partial<ReviewConfigData> = {};
  for (const key of keys) {
    picked[key] = data[key];
  }
  return picked;
}

function applyFailedPatchRollback(
  sender: ReviewConfigSaveSender,
  meta: ReviewConfigSaveDispatchMeta
): void {
  if (!sender.hasBase || sender.baseData === undefined) {
    return;
  }
  let projected = sender.baseData;
  for (const batch of sender.active) {
    projected = mergeConfigPatch(projected, batch.patch);
  }
  if (sender.pendingPatch !== null) {
    projected = mergeConfigPatch(projected, sender.pendingPatch);
  }
  const queryClient = meta.queryClient ?? sender.queryClient;
  const queryKey = meta.context?.queryKey ?? sender.queryKey;
  if (queryClient === null || queryKey === null) {
    return;
  }
  const keys = Object.keys(meta.batch.patch) as (keyof ReviewConfigData)[];
  const restoredFields = pickConfigFields(projected, keys);
  queryClient.setQueryData<ReviewConfigData>(queryKey, old => {
    if (!old) {
      return old;
    }
    return { ...old, ...restoredFields };
  });
}

function releaseSettleVars(
  sender: ReviewConfigSaveSender,
  vars?: ConfigPatch | ReviewConfigSaveVars
): void {
  if (vars === undefined || !isReviewConfigSaveVars(vars)) {
    return;
  }
  const meta = dispatchMetaByPatch.get(vars.patch);
  if (meta !== undefined) {
    releaseReviewConfigSave(meta, 'success');
  } else {
    endReviewConfigSave(sender);
  }
}

function isReviewConfigSaveWorkActive(sender: ReviewConfigSaveSender): boolean {
  return hasPendingReviewConfigPatch(sender) || sender.inFlight > 0 || sender.toggleWrites > 0;
}

/**
 * Claims the single post-write settle for the current burst. Returns false
 * when newer work is still active or another callback already claimed this
 * burst's settle, so overlapping batches refresh the config and audit log once.
 */
export function claimReviewConfigSettle(
  senderKey: string,
  vars?: ConfigPatch | ReviewConfigSaveVars
): boolean {
  const sender = reviewConfigSaveSenders.get(senderKey);
  if (sender === undefined) {
    return true;
  }
  releaseSettleVars(sender, vars);
  if (isReviewConfigSaveWorkActive(sender) || sender.settleClaimed) {
    return false;
  }
  sender.settleClaimed = true;
  return true;
}

function applyOptimisticPatch(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  patch: ConfigPatch
): void {
  queryClient.setQueryData<ReviewConfigData>(queryKey, old =>
    old ? mergeConfigPatch(old, patch) : old
  );
}

type ApplyReviewConfigSaveInput = {
  senderKey: string;
  epoch: number;
  queryKey: readonly unknown[];
  queryClient: QueryClient;
  patch: ConfigPatch;
  generation?: number | undefined;
  context?: ReviewConfigSaveContext | undefined;
  sender?: ReviewConfigSaveSender | undefined;
  callOptions?: ReviewConfigSaveCallOptions | undefined;
};

/**
 * Applies the optimistic cache update and schedules the debounced send for a
 * rapid `save.mutate` call.
 */
function applyReviewConfigSave(input: ApplyReviewConfigSaveInput): void {
  const { senderKey, epoch, queryKey, queryClient, patch } = input;
  if (!isReviewConfigSaveEpochCurrent(epoch)) {
    return;
  }
  const sender = input.sender ?? getReviewConfigSaveSender(senderKey, epoch);
  if (input.context !== undefined) {
    sender.context = input.context;
  }
  sender.queryClient = queryClient;
  sender.queryKey = queryKey;
  const generation = input.generation ?? defaultGeneration(queryKey);
  const dirty = sender.active.length > 0 || sender.pendingPatch !== null || sender.inFlight > 0;
  if (!dirty || !sender.hasBase) {
    sender.baseData = queryClient.getQueryData<ReviewConfigData>(queryKey);
    sender.hasBase = true;
  }
  if (sender.pendingPatch === null) {
    sender.pendingPatch = { ...patch };
    sender.baseline = sender.baseData;
    sender.pendingCallOptions = [];
  } else {
    sender.pendingPatch = { ...sender.pendingPatch, ...patch };
  }
  if (input.callOptions !== undefined) {
    sender.pendingCallOptions.push(input.callOptions);
  }
  sender.settleClaimed = false;
  sender.pendingGeneration = generation;
  sender.touchedAt = Date.now();
  void queryClient.cancelQueries({ queryKey });
  applyOptimisticPatch(queryClient, queryKey, patch);
  scheduleReviewConfigSend(sender);
}

/**
 * Wraps a mounted hook's mutation triggers with optimistic updates and a
 * trailing-edge debounce. The sender triggers are bound on each user tap (never
 * during render), so an evicted sender is rebound before its timer can fire and
 * a scope switch never retargets a pending edit.
 */
export function coalesce<
  Result = unknown,
  Options extends ReviewConfigSaveCallOptions = ReviewConfigSaveCallOptions,
>(input: ReviewConfigSaveCoalesceInput<Result>): ReviewConfigSaveCoalescer<Result, Options> {
  const { senderKey, epoch, queryKey, queryClient, mutation } = input;
  const getGeneration = input.nextGeneration ?? (() => defaultGeneration(queryKey));
  const context = input.context ?? null;

  const bindSender = (): ReviewConfigSaveSender | null => {
    if (!isReviewConfigSaveEpochCurrent(epoch)) {
      return null;
    }
    const sender = getReviewConfigSaveSender(senderKey, epoch);
    sender.mutate = vars => {
      mutation.mutate(vars);
    };
    sender.mutateAsync = async vars => {
      await mutation.mutateAsync(vars);
    };
    const flush = mutation.flush;
    sender.flush = flush
      ? async vars => {
          await flush(vars);
        }
      : null;
    sender.queryClient = queryClient;
    sender.queryKey = queryKey;
    if (context !== null) {
      sender.context = context;
    }
    sender.touchedAt = Date.now();
    return sender;
  };

  const mutate = (patch: ConfigPatch, callOptions?: Options) => {
    if (!isReviewConfigSaveEpochCurrent(epoch)) {
      return;
    }
    const generation = getGeneration();
    const sender = bindSender();
    if (sender === null) {
      return;
    }
    applyReviewConfigSave({
      senderKey,
      epoch,
      queryKey,
      queryClient,
      patch,
      generation,
      context: context ?? undefined,
      sender,
      callOptions,
    });
  };

  // eslint-disable-next-line typescript-eslint/promise-function-async -- returns the mutation promise directly
  const mutateAsync = (patch: ConfigPatch, callOptions?: Options): Promise<Result> => {
    if (!isReviewConfigSaveEpochCurrent(epoch)) {
      return Promise.reject(new AccountChangedError());
    }
    const sender = bindSender();
    if (sender === null) {
      return Promise.reject(new AccountChangedError());
    }
    const generation = getGeneration();
    let mergedPatch: ConfigPatch = patch;
    let baseline: ReviewConfigData | undefined = undefined;
    let pendingCallOptions: ReviewConfigSaveCallOptions[] = [];
    if (sender.pendingPatch !== null) {
      if (!sender.hasBase) {
        sender.baseData = queryClient.getQueryData<ReviewConfigData>(queryKey);
        sender.hasBase = true;
      }
      if (sender.timer !== null) {
        clearTimeout(sender.timer);
        sender.timer = null;
      }
      mergedPatch = { ...sender.pendingPatch, ...patch };
      baseline = sender.baseline ?? sender.baseData;
      pendingCallOptions = sender.pendingCallOptions;
      sender.pendingPatch = null;
      sender.pendingCallOptions = [];
      sender.baseline = undefined;
      sender.pendingGeneration = null;
    } else {
      const dirty = sender.active.length > 0 || sender.inFlight > 0;
      if (!dirty || !sender.hasBase) {
        sender.baseData = queryClient.getQueryData<ReviewConfigData>(queryKey);
        sender.hasBase = true;
      }
      mergedPatch = { ...patch };
      baseline = sender.baseData;
      pendingCallOptions = sender.pendingCallOptions;
      sender.pendingCallOptions = [];
    }
    sender.pendingGeneration = null;
    const mergedCallOptions = mergeReviewConfigSaveCallOptions(
      callOptions === undefined ? pendingCallOptions : [...pendingCallOptions, callOptions]
    );
    void queryClient.cancelQueries({ queryKey });
    applyOptimisticPatch(queryClient, queryKey, patch);
    const vars = prepareReviewConfigSaveDispatch(sender, {
      senderKey,
      epoch,
      patch: mergedPatch,
      baseline,
      generation,
      callOptions: mergedCallOptions,
    });
    return mutation.mutateAsync(vars);
  };

  return { mutate, mutateAsync };
}
