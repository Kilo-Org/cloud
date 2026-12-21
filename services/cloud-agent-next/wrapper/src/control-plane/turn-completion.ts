import { DEFAULT_CONDENSE_TIMEOUT_MS } from '../condense-on-complete.js';
import { DrainSessionError } from '../kilo-api.js';
import {
  BACKGROUND_ACTIVITY_INVENTORY_LIMIT,
  type BackgroundActivityInventory,
} from '../../../src/shared/background-activity.js';
import type { Harness } from './harness.js';
import {
  emitControlDiagnostic,
  type ControlDiagnosticReporter,
} from '../../../src/shared/control-diagnostics.js';
import { createDrainWaiter, type DrainWaiter, type DrainWaitResult } from '../drain-wait.js';
import { isAssistantInterrupt } from '../../../src/shared/assistant-failure.js';
import type { KiloFeedEvent } from './kilo-event-feed.js';
import type { PendingPrompt, TurnKiloRuntime, TurnScheduler } from './turn.js';
import type { createReviewPublication } from './review-publication.js';

type CompletionRequest = {
  tail: PendingPrompt;
  delivery: Promise<void>;
  publicationSubmission?: Promise<void>;
  runtime: TurnKiloRuntime;
  client: Harness;
  nativeRuntimeId: string;
  abort: AbortController;
  waiter?: DrainWaiter;
  pair?: {
    token: string;
    marker(): void;
    refresh(): void;
    timed(): boolean;
  };
};

type OptionalOperation = {
  request: CompletionRequest;
  abort: AbortController;
  dispose(): void;
};

/**
 * Longest the quiet-drain background diagnostic may run after settlement. It is
 * read-only observability and never changes the outcome.
 */
export const QUIET_DRAIN_INVENTORY_TIMEOUT_MS = 2_000;

/**
 * Observations from one possibly partial inventory. The shared reader drops
 * shell jobs when shell verification fails, so these counts are best-effort:
 * zero observed jobs does not prove that no work was running. `sessionsInTree`
 * includes the root session, so it is never zero. `atLimit` is true when a
 * collection reached the reader's cap and may have more entries.
 */
function summarizeBackgroundInventory(inventory: BackgroundActivityInventory) {
  let shellJobs = 0;
  let subagentJobs = 0;
  for (const job of inventory.jobs) {
    if (job.kind === 'shell') shellJobs += 1;
    else subagentJobs += 1;
  }
  return {
    observation: 'best_effort' as const,
    runningJobs: inventory.jobs.length,
    shellJobs,
    subagentJobs,
    sessionsInTree: inventory.sessions.length,
    waits: inventory.waits.length,
    atLimit:
      inventory.jobs.length >= BACKGROUND_ACTIVITY_INVENTORY_LIMIT ||
      inventory.sessions.length >= BACKGROUND_ACTIVITY_INVENTORY_LIMIT ||
      inventory.waits.length >= BACKGROUND_ACTIVITY_INVENTORY_LIMIT,
  };
}

/** The bounded observation that becomes the quiet-drain inventory record. */
type QuietDrainInventoryObservation =
  | ({ status: 'ok' } & ReturnType<typeof summarizeBackgroundInventory>)
  | { status: 'timeout' }
  | { status: 'error'; errorKind: 'rejected' }
  | { status: 'unavailable' };

/** What the supervisor showed for the route's tree when an established feed ended. */
type FeedGap = {
  nativeRuntimeId: string;
  /** The root's live execution. */
  root?: number;
  /** Every live execution in the root's tree; undefined when observation was already lost. */
  tree?: number[];
};

type CompletionState = {
  readonly route: {
    sessionId: string;
    kiloSessionId: string;
    directory: string;
    runtimeKey: string;
  };
  readonly prompts: PendingPrompt[];
  readonly submitting: Promise<void>;
  readonly publication: ReturnType<typeof createReviewPublication> | undefined;
  completion?: CompletionRequest;
  completionRunner?: Promise<void>;
  operation?: OptionalOperation;
  nativeProof?: CompletionRequest;
  publicationSubmission?: Promise<void>;
  publicationDelivery?: Promise<void>;
  publicationOrigin?: CompletionRequest;
  publicationCleanup?: { request: CompletionRequest; release(): void };
  /** The last prompt dispatched when this process last closed the root `completed`. */
  closedThrough?: PendingPrompt;
  /** Native history may be missing until the same process reconciles after the gap. */
  gap?: FeedGap;
};

type CompletionInput = {
  route: CompletionState['route'];
  prompts(): PendingPrompt[];
  submission(): Promise<void>;
  publication(): CompletionState['publication'];
  runtime(): TurnKiloRuntime | undefined;
  isActive(): boolean;
  scheduler: TurnScheduler;
  /** Longest a drain may stay unanswered while the tree has no foreground execution. */
  quietDrainMs: number;
  /**
   * The preparation attempt that owns the route now, read when the quiet-drain
   * diagnostic is written so a same-binding re-registration is reflected.
   */
  attemptId: () => string | undefined;
  reserveDelivery(barrier: Promise<void>): void;
  submitPublication(client: Harness, signal: AbortSignal): Promise<void>;
  interruptAndFinalize(client: Harness, nativeRuntimeId: string): void;
  autoCommit: (
    client: Harness,
    signal: AbortSignal,
    beforeCommit?: (signal: AbortSignal) => Promise<boolean>,
    branchAccepted?: Promise<boolean>
  ) => Promise<void>;
  condense: (client: Harness, signal: AbortSignal) => Promise<void>;
  /** Reads the branch the agent left checked out; it never throws. */
  observeBranch(): Promise<{ branch: string; repoFullName?: string } | undefined>;
  observedBranch(branch: { branch: string; repoFullName?: string } | undefined): void;
  finalizing(): void;
  log(message: string): void;
  /** The control-log batch reporter; the inventory also becomes one uploaded record. */
  diagnostic?: ControlDiagnosticReporter;
  warn(message: string): void;
  outcome(status: 'completed' | 'failed', reason?: string): void;
  nativeFailure(error: unknown): void;
};

export type TurnCompletion = ReturnType<typeof createTurnCompletion>;

/** Owns one Cloud batch's native confirmation, optional I/O, and success path. */
export function createTurnCompletion(input: CompletionInput) {
  const scheduler = input.scheduler;
  const turn: CompletionState = {
    route: input.route,
    get prompts() {
      return input.prompts();
    },
    get submitting() {
      return input.submission();
    },
    get publication() {
      return input.publication();
    },
  };
  function invalidateCompletion(turn: CompletionState): void {
    const request = turn.completion;
    turn.completion = undefined;
    request?.abort.abort();
    request?.waiter?.cancel();
  }

  function isCurrent(turn: CompletionState, request: CompletionRequest): boolean {
    return (
      input.isActive() &&
      turn.completion === request &&
      !request.abort.signal.aborted &&
      turn.prompts.at(-1) === request.tail &&
      turn.publicationSubmission === request.publicationSubmission
    );
  }

  function ownsNativeClient(turn: CompletionState, request: CompletionRequest): boolean {
    return (
      input.runtime() === request.runtime &&
      !request.runtime.isRetiredClient(request.client) &&
      request.runtime.nativeRuntimeId === request.nativeRuntimeId
    );
  }

  function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }

  function pairedDrain(
    turn: CompletionState,
    request: CompletionRequest,
    signal: AbortSignal,
    transportBudget?: number
  ): Promise<boolean> {
    // Only the v2 harness opts into this completion owner.
    const drain = request.client.drainSession;
    if (drain === undefined) return Promise.resolve(true);
    return new Promise((resolve, reject) => {
      const token = crypto.randomUUID();
      const transport = new AbortController();
      let http = false;
      let marker = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer !== undefined) scheduler.clearTimeout(timer);
        timer = undefined;
      };
      const clearQuietTimer = () => {
        if (quietTimer !== undefined) scheduler.clearTimeout(quietTimer);
        quietTimer = undefined;
      };
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimer();
        clearQuietTimer();
        signal.removeEventListener('abort', cancel);
        if (request.pair?.token === token) request.pair = undefined;
        transport.abort();
        if (error !== undefined) reject(error);
        else resolve(true);
      };
      const cancel = () => finish(signal.reason ?? new Error('Completion cancelled'));
      const refresh = () => {
        if (settled) return;
        if (!ownsNativeClient(turn, request)) {
          request.abort.abort();
          cancel();
          return;
        }
        // A pending drain with no foreground execution keeps compute active
        // (`hasPendingWork`); bound that phase so a drain Kilo never answers fails.
        const quiet =
          transportBudget === undefined &&
          !http &&
          !marker &&
          input.runtime()?.liveTreeExecutions(turn.route.kiloSessionId)?.length === 0;
        if (!quiet) clearQuietTimer();
        else if (quietTimer === undefined)
          quietTimer = scheduler.setTimeout(
            () =>
              finish(
                new DrainSessionError(
                  'quiet_drain',
                  'native drain stayed pending without foreground work'
                )
              ),
            input.quietDrainMs
          );
        // Missing halves and publication cleanup stay bounded during feed reconciliation.
        if (turn.gap !== undefined && !http && !marker && transportBudget === undefined) {
          clearTimer();
          return;
        }
        if (http && marker && turn.gap === undefined) {
          finish();
          return;
        }
        // Foreground-idle is not full-tree-idle: native background jobs and notice
        // delivery may still be running. Start the pair deadline only once native
        // drain has confirmed one half, not from the foreground execution snapshot.
        const timed = transportBudget !== undefined || http || marker;
        if (!timed) {
          clearTimer();
          return;
        }
        if (timer === undefined)
          timer = scheduler.setTimeout(
            () =>
              finish(
                new DrainSessionError(
                  'transient',
                  `native completion HTTP/marker pair was not confirmed (http=${http}, marker=${marker}, nativeFeedInterrupted=${turn.gap !== undefined})`
                )
              ),
            transportBudget ?? 10_000
          );
      };
      request.pair = {
        token,
        marker: () => {
          marker = true;
          refresh();
        },
        refresh,
        timed: () => timer !== undefined,
      };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) {
        cancel();
        return;
      }
      refresh();
      if (settled) return;
      void drain({
        sessionId: turn.route.kiloSessionId,
        directory: turn.route.directory,
        token,
        signal: transport.signal,
      }).then(value => {
        if (settled) return;
        if (value !== true) {
          finish(new DrainSessionError('anomalous', 'Session drain returned false'));
          return;
        }
        http = true;
        refresh();
      }, finish);
    });
  }

  async function drainNativeWork(
    turn: CompletionState,
    request: CompletionRequest,
    transportBudget?: number
  ): Promise<DrainWaitResult> {
    const waiter = createDrainWaiter(
      signal => pairedDrain(turn, request, signal, transportBudget),
      {
        slowFailureResetMs: Infinity,
        scheduler,
        onFailure: diagnostic =>
          input.log(
            `turn: drain failure ${JSON.stringify({
              sessionId: turn.route.sessionId,
              nativeRuntimeId: request.nativeRuntimeId,
              transport: 'sandbox_local_http',
              ...diagnostic,
            })}`
          ),
      }
    );
    request.waiter = waiter;
    const cancel = () => waiter.cancel();
    request.abort.signal.addEventListener('abort', cancel, { once: true });
    try {
      if (request.abort.signal.aborted) return { state: 'cancelled' };
      return await waiter.start();
    } finally {
      request.abort.signal.removeEventListener('abort', cancel);
      request.waiter = undefined;
    }
  }

  function requestCompletion(turn: CompletionState, nativeRuntimeId: string): void {
    if (turn.prompts.some(entry => !entry.dispatched) || turn.publicationCleanup) return;
    const runtime = input.runtime();
    const tail = turn.prompts.at(-1);
    if (!runtime || !tail || runtime.isRestarting() || runtime.isUnavailable()) return;
    const client = runtime.client;
    if (runtime.isRetiredClient(client)) return;
    if (
      turn.completion?.tail === tail &&
      turn.completion.client === client &&
      turn.completion.publicationSubmission === turn.publicationSubmission
    )
      return;
    // An optional operation's own close does not start another finalizer.
    if (turn.operation?.request.tail === tail) return;
    invalidateCompletion(turn);
    turn.completion = {
      tail,
      delivery: turn.submitting,
      publicationSubmission: turn.publicationSubmission,
      runtime,
      client,
      nativeRuntimeId,
      abort: new AbortController(),
    };
    startCompletionRunner(turn);
  }

  function startCompletionRunner(turn: CompletionState): void {
    if (turn.completionRunner) return;
    turn.completionRunner = runCompletion(turn).finally(() => {
      turn.completionRunner = undefined;
      if (turn.completion && input.isActive()) startCompletionRunner(turn);
    });
  }

  /**
   * Starts a best-effort background observation when a quiet drain expires. The
   * shared reader can return a partial inventory, so the counts describe what was
   * observed, not proof of the tree's work. The observation runs during
   * settlement: the interrupt and the failure outcome do not wait for it, and an
   * unavailable, failed or timed-out read changes only the diagnostic. The file
   * line and the uploaded control-log record carry the same bounded fields.
   */
  function reportQuietDrainInventory(
    turn: CompletionState,
    request: CompletionRequest
  ): Promise<void> {
    const reads = request.client.reads;
    const read = reads?.getBackgroundActivity;
    const identity = {
      sessionId: turn.route.sessionId,
      kiloSessionId: turn.route.kiloSessionId,
      messageId: request.tail.payload.messageId,
    };
    const logObservation = (diagnostic: QuietDrainInventoryObservation): void => {
      const attemptId = input.attemptId();
      const fields = {
        ...identity,
        ...(attemptId === undefined ? {} : { attemptId }),
        ...diagnostic,
      };
      input.log(`turn: quiet drain background inventory ${JSON.stringify(fields)}`);
      // The control-log record adds only the phase that identifies it; the Worker
      // projects the bounded fields to the Axiom log push. Emission is fail-open.
      emitControlDiagnostic(input.diagnostic, 'session.execution', {
        ...fields,
        phase: 'background_inventory',
      });
    };
    if (read === undefined) {
      logObservation({ status: 'unavailable' });
      return Promise.resolve();
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = scheduler.setTimeout(() => {
        abort.abort();
        resolve('timeout');
      }, QUIET_DRAIN_INVENTORY_TIMEOUT_MS);
    });
    return (async () => {
      let diagnostic: QuietDrainInventoryObservation;
      try {
        const result = await Promise.race([
          read.call(reads, turn.route.kiloSessionId, turn.route.directory, abort.signal),
          timeout,
        ]);
        diagnostic =
          result === 'timeout'
            ? { status: 'timeout' }
            : { status: 'ok', ...summarizeBackgroundInventory(result) };
      } catch {
        // Never copy exception text into the archive: it can quote native
        // responses. The fixed category is all a reader needs to count failures.
        diagnostic = { status: 'error', errorKind: 'rejected' };
      } finally {
        if (timer !== undefined) scheduler.clearTimeout(timer);
        abort.abort();
      }
      logObservation(diagnostic);
    })();
  }

  async function runCompletion(turn: CompletionState): Promise<void> {
    while (turn.completion && input.isActive()) {
      const request = turn.completion;
      try {
        const confirmed = turn.nativeProof === request;
        if (!confirmed) {
          await cancellable(
            Promise.all([request.delivery, request.publicationSubmission]),
            request.abort.signal
          );
          if (!isCurrent(turn, request) || !ownsNativeClient(turn, request)) continue;
          const drained = await drainNativeWork(turn, request);
          if (!isCurrent(turn, request) || !ownsNativeClient(turn, request)) continue;
          if (drained.state === 'failed') {
            input.warn(`Session completion was not confirmed: ${drained.reason}`);
            if (drained.kind === 'quiet_drain') {
              // Start a best-effort observation during settlement. The interrupt
              // and the outcome do not wait for it, and the shared reader can
              // return a partial inventory.
              const report = reportQuietDrainInventory(turn, request);
              input.interruptAndFinalize(request.client, request.nativeRuntimeId);
              input.outcome('failed', 'completion_quiet_drain');
              await report;
            } else input.outcome('failed', 'completion_unconfirmed');
            return;
          }
          if (drained.state !== 'drained') continue;
          turn.nativeProof = request;
        }
        const failure = turn.publication?.failure();
        if (failure !== undefined) {
          input.nativeFailure(failure);
          return;
        }
        if (turn.publication?.recover()) continue;
        if (!isCurrent(turn, request)) continue;
        input.finalizing();
        const ownsClient = ownsNativeClient(turn, request);
        const autoCommit =
          ownsClient && turn.prompts.some(entry => entry.payload.finalization?.autoCommit);
        const condense =
          ownsClient && turn.prompts.some(entry => entry.payload.finalization?.condenseOnComplete);
        const observedPromise = input.observeBranch();
        if (!autoCommit && !condense) {
          const observed = await observedPromise;
          if (!isCurrent(turn, request)) continue;
          input.observedBranch(observed);
          input.outcome('completed');
          continue;
        }
        // All optional work shares one operation and timeout so disposal, pending-work
        // tracking and `ownsOptionalFailure` cover every running step.
        let silent = false;
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = Promise.withResolvers<void>();
        const branchGate = Promise.withResolvers<boolean>();
        const tasks: Promise<void>[] = [];
        let activeTasks = 0;
        const closeOperation = () => {
          if (timer !== undefined) {
            scheduler.clearTimeout(timer);
            timer = undefined;
          }
          if (turn.operation === operation) turn.operation = undefined;
        };
        const discard = (reason: Error) => {
          silent = true;
          branchGate.resolve(false);
          if (!operation.abort.signal.aborted) operation.abort.abort(reason);
        };
        const operation: OptionalOperation = {
          request,
          abort: new AbortController(),
          dispose: () => {
            discard(new Error('Completion disposed'));
            closeOperation();
            timeout.resolve();
          },
        };
        const startOperation = () => {
          if (turn.operation === operation) return;
          turn.operation = operation;
          timer = scheduler.setTimeout(() => {
            timedOut = true;
            branchGate.resolve(false);
            operation.abort.abort(new Error('finalization timed out'));
            if (!silent && input.isActive()) input.warn('finalization timed out');
            closeOperation();
            timeout.resolve();
          }, DEFAULT_CONDENSE_TIMEOUT_MS);
        };
        const track = (
          run: (signal: AbortSignal) => Promise<void>,
          gate?: Promise<boolean>
        ): void => {
          startOperation();
          activeTasks += 1;
          let raw: Promise<void>;
          try {
            raw = Promise.resolve(run(operation.abort.signal));
          } catch (error) {
            raw = Promise.reject(error);
          }
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            activeTasks -= 1;
            if (activeTasks === 0) closeOperation();
          };
          tasks.push(
            raw.then(
              () => {
                settle();
              },
              async error => {
                settle();
                if (silent || timedOut) return;
                if (gate !== undefined) {
                  const proceed = await gate;
                  if (!proceed || silent || timedOut) return;
                }
                if (!input.isActive()) return;
                input.warn(error instanceof Error ? error.message : String(error));
              }
            )
          );
        };
        // The branch observation accepts or rejects every optional step. Auto-commit
        // preparation starts immediately as read-only speculation, so invalidation
        // while the branch read is still pending discards it. Condense mutates the
        // session and starts only once the branch read accepts the completion. Once
        // the branch read settles, this listener is removed so already-accepted
        // condense or authorized roots are not aborted by a later follow-up.
        const onRequestAbort = () => {
          discard(new Error('Completion superseded'));
        };
        request.abort.signal.addEventListener('abort', onRequestAbort, { once: true });
        if (request.abort.signal.aborted) onRequestAbort();
        if (autoCommit) {
          const beforeCommit = (signal: AbortSignal): Promise<boolean> =>
            new Promise<boolean>((resolve, reject) => {
              const abort = () => {
                signal.removeEventListener('abort', abort);
                reject(signal.reason ?? new Error('Completion cancelled'));
              };
              if (signal.aborted) {
                abort();
                return;
              }
              signal.addEventListener('abort', abort, { once: true });
              void branchGate.promise.then(accepted => {
                signal.removeEventListener('abort', abort);
                if (signal.aborted) {
                  reject(signal.reason ?? new Error('Completion cancelled'));
                  return;
                }
                const proceed =
                  accepted &&
                  !timedOut &&
                  isCurrent(turn, request) &&
                  ownsNativeClient(turn, request);
                resolve(proceed);
              });
            });
          track(
            signal => input.autoCommit(request.client, signal, beforeCommit, branchGate.promise),
            branchGate.promise
          );
        }
        let observed: { branch: string; repoFullName?: string } | undefined;
        let branchError: unknown;
        try {
          observed = await observedPromise;
        } catch (error) {
          branchError = error;
        } finally {
          request.abort.signal.removeEventListener('abort', onRequestAbort);
        }
        const proceed =
          branchError === undefined &&
          !timedOut &&
          !operation.abort.signal.aborted &&
          isCurrent(turn, request) &&
          ownsNativeClient(turn, request);
        branchGate.resolve(proceed);
        if (!proceed) {
          discard(branchError instanceof Error ? branchError : new Error('Completion superseded'));
        } else if (condense) {
          // Condense writes session state (model/instructions and the compaction
          // itself), so it must not run speculatively before branch acceptance.
          track(signal => input.condense(request.client, signal), branchGate.promise);
        }
        if (tasks.length > 0) {
          await Promise.race([Promise.all(tasks).then(() => undefined), timeout.promise]);
          closeOperation();
        }
        if (branchError !== undefined) throw branchError;
        if (!isCurrent(turn, request)) continue;
        input.observedBranch(observed);
        input.outcome('completed');
      } catch (error) {
        if (request.publicationSubmission && isCurrent(turn, request)) {
          invalidateCompletion(turn);
        } else if (isCurrent(turn, request) && ownsNativeClient(turn, request)) {
          input.warn(`Session completion was not confirmed: ${String(error)}`);
          input.outcome('failed', 'completion_unconfirmed');
        }
      } finally {
        if (turn.completion === request) turn.completion = undefined;
        request.abort.abort();
        request.waiter?.cancel();
      }
    }
  }

  /** Dispatched prompts after the one the native proof, or else the latest root close, covers. */
  function dispatchedAfter(turn: CompletionState, covered?: PendingPrompt): PendingPrompt[] {
    const through = Math.max(
      turn.nativeProof ? turn.prompts.indexOf(turn.nativeProof.tail) : -1,
      covered ? turn.prompts.indexOf(covered) : -1
    );
    return turn.prompts.slice(through + 1).filter(entry => entry.dispatched);
  }

  /** Kilo was handed work that no native proof covers yet. */
  function hasUnconfirmedWork(turn: CompletionState): boolean {
    return (
      dispatchedAfter(turn).length > 0 ||
      (turn.publicationSubmission !== undefined &&
        turn.nativeProof?.publicationSubmission !== turn.publicationSubmission)
    );
  }

  /** The publication submission was handed to Kilo, and no close has shown it yet. */
  function publicationUnclosed(turn: CompletionState): boolean {
    return (
      turn.publicationCleanup === undefined &&
      turn.publicationSubmission !== undefined &&
      turn.completion?.publicationSubmission !== turn.publicationSubmission &&
      turn.nativeProof?.publicationSubmission !== turn.publicationSubmission
    );
  }

  /**
   * The reconcile shows nothing the gap can hide. Either the root's execution continues, or the
   * root was idle and its tree's executions are all still live, so nothing ended to wake it. An
   * idle root closes observed work, so observed work without a seen close is hidden. Work that no
   * observation or close has shown must still be running at the root.
   */
  function gapHidNoWork(turn: CompletionState, gap: FeedGap, after: number[]): boolean {
    if (gap.tree === undefined) return false;
    const root = input.runtime()?.sessionState(turn.route.kiloSessionId)?.execution;
    if (gap.root !== undefined) return root === gap.root;
    if (!gap.tree.every(execution => after.includes(execution))) return false;
    const unclosed = dispatchedAfter(turn, turn.closedThrough);
    if (unclosed.some(entry => entry.nativeObserved)) return false;
    return root !== undefined || (unclosed.length === 0 && !publicationUnclosed(turn));
  }

  /** Decides a gap after the same process reconciles; returns whether the turn failed. */
  function settleGap(turn: CompletionState): boolean {
    const gap = turn.gap;
    const runtime = input.runtime();
    if (gap === undefined || runtime?.nativeRuntimeId !== gap.nativeRuntimeId) return false;
    const after = runtime.liveTreeExecutions(turn.route.kiloSessionId);
    if (after === undefined) return false;
    turn.gap = undefined;
    if (gapHidNoWork(turn, gap, after) || !hasUnconfirmedWork(turn)) return false;
    input.warn(
      `Session completion history is incomplete: native event feed interrupted (${gap.nativeRuntimeId})`
    );
    input.outcome(
      'failed',
      turn.closedThrough === turn.prompts.at(-1) ? 'completion_unconfirmed' : 'no_outcome'
    );
    return true;
  }

  async function cleanupPublication(turn: CompletionState): Promise<void> {
    const origin = turn.publicationOrigin;
    if (!origin || turn.publicationCleanup) return;
    const pending = turn.completion;
    invalidateCompletion(turn);
    if (turn.prompts.at(-1) !== origin.tail) {
      turn.publicationSubmission = Promise.resolve();
      if (pending && pending.tail === turn.prompts.at(-1))
        requestCompletion(turn, pending.nativeRuntimeId);
      return;
    }
    if (!ownsNativeClient(turn, origin)) return;
    const request: CompletionRequest = {
      ...origin,
      abort: new AbortController(),
      pair: undefined,
      waiter: undefined,
    };
    const barrier = Promise.withResolvers<void>();
    const cleanup = { request, release: () => barrier.resolve() };
    turn.publicationCleanup = cleanup;
    // Reserve dispatch ordering synchronously before the whole-session abort starts.
    input.reserveDelivery(barrier.promise);
    const timer = scheduler.setTimeout(
      () => request.abort.abort(new Error('Publication cleanup abort was not confirmed')),
      10_000
    );
    try {
      const aborted = await cancellable(
        request.client.interrupt({
          sessionId: turn.route.kiloSessionId,
          directory: turn.route.directory,
          signal: request.abort.signal,
        }),
        request.abort.signal
      );
      scheduler.clearTimeout(timer);
      if (!aborted) throw new Error('Publication cleanup abort was not confirmed');
      if (!ownsNativeClient(turn, request) || !input.isActive()) return;
      const drained = await drainNativeWork(turn, request, 10_000);
      if (!ownsNativeClient(turn, request) || !input.isActive()) return;
      if (drained.state !== 'drained')
        throw new Error('Publication cleanup native completion was not confirmed');
      turn.publicationSubmission = undefined;
      turn.publicationCleanup = undefined;
      barrier.resolve();
      // The cleanup cannot await the submission chain that contains its own barrier.
      queueMicrotask(() => {
        if (input.isActive() && turn.prompts.at(-1) === origin.tail)
          requestCompletion(turn, origin.nativeRuntimeId);
      });
    } catch (error) {
      if (input.isActive() && ownsNativeClient(turn, request)) {
        input.warn(error instanceof Error ? error.message : String(error));
        input.outcome('failed', 'completion_unconfirmed');
      }
    } finally {
      scheduler.clearTimeout(timer);
      request.abort.abort();
      request.waiter?.cancel();
      if (ownsNativeClient(turn, request) || !input.isActive()) {
        if (turn.publicationCleanup === cleanup) turn.publicationCleanup = undefined;
        barrier.resolve();
      }
    }
  }

  return {
    /** A completed root close; it covers every prompt dispatched before it. */
    request(nativeRuntimeId: string) {
      turn.closedThrough = turn.prompts.findLast(entry => entry.dispatched);
      requestCompletion(turn, nativeRuntimeId);
    },
    invalidate() {
      invalidateCompletion(turn);
    },
    refresh() {
      if (settleGap(turn)) return;
      turn.completion?.pair?.refresh();
      turn.publicationCleanup?.request.pair?.refresh();
    },
    dispose() {
      turn.gap = undefined;
      turn.closedThrough = undefined;
      invalidateCompletion(turn);
      turn.operation?.dispose();
      turn.publicationCleanup?.request.abort.abort();
      turn.publicationCleanup?.release();
    },

    async submitPublication(signal: AbortSignal): Promise<void> {
      const runtime = input.runtime();
      if (!runtime) throw new Error('Kilo runtime unavailable');
      turn.publicationOrigin = turn.completion;
      invalidateCompletion(turn);
      const submission = cancellable(input.submitPublication(runtime.client, signal), signal);
      turn.publicationSubmission = submission;
      turn.publicationDelivery = submission;
      try {
        await submission;
      } finally {
        if (turn.publicationDelivery === submission) turn.publicationDelivery = undefined;
      }
    },
    cleanupPublication() {
      void cleanupPublication(turn);
    },
    observe(event: KiloFeedEvent): boolean {
      const cleanup = turn.publicationCleanup?.request;
      const request = cleanup ?? turn.completion;
      if (event.type === 'session.drained') {
        if (
          request &&
          event.nativeRuntimeId === request.nativeRuntimeId &&
          event.properties.token === request.pair?.token &&
          ownsNativeClient(turn, request)
        )
          request.pair?.marker();
        return true;
      }
      if (
        cleanup &&
        event.nativeRuntimeId === cleanup.nativeRuntimeId &&
        ((event.type === 'session.error' && isAssistantInterrupt(event.properties.error)) ||
          (event.type === 'session.turn.close' && event.properties.reason === 'interrupted') ||
          event.type === 'session.drain.interrupted')
      )
        return true;
      return false;
    },
    ownsOptionalFailure(event: KiloFeedEvent): boolean {
      const operation = turn.operation;
      return (
        operation !== undefined &&
        !turn.prompts
          .slice(turn.prompts.indexOf(operation.request.tail) + 1)
          .some(entry => entry.dispatched) &&
        (event.type === 'session.error' ||
          (event.type === 'session.turn.close' && event.properties.reason !== 'completed'))
      );
    },
    /**
     * Records the tree before the runtime marks observation lost. The turn waits for the same
     * process to reconcile; a restart decides instead.
     */
    onFeedInterrupted(nativeRuntimeId: string) {
      if (turn.gap !== undefined) return;
      const runtime = input.runtime();
      const root = turn.route.kiloSessionId;
      const tree = runtime?.liveTreeExecutions(root);
      turn.gap = {
        nativeRuntimeId,
        tree,
        root: tree === undefined ? undefined : runtime?.sessionState(root)?.execution,
      };
    },
    onRestart(reason: string): boolean {
      turn.gap = undefined;
      turn.closedThrough = undefined;
      turn.publicationCleanup?.request.abort.abort();
      turn.publicationCleanup?.release();
      turn.publicationCleanup = undefined;
      if (!turn.nativeProof) {
        invalidateCompletion(turn);
        return false;
      }
      if (turn.nativeProof.tail !== turn.prompts.at(-1)) input.outcome('failed', reason);
      else if (turn.nativeProof.publicationSubmission !== turn.publicationSubmission) {
        invalidateCompletion(turn);
        turn.publication?.dispose();
        turn.publicationSubmission = turn.nativeProof.publicationSubmission;
        turn.completion = {
          ...turn.nativeProof,
          abort: new AbortController(),
          waiter: undefined,
          pair: undefined,
        };
        turn.nativeProof = turn.completion;
        input.warn('Review publication recovery stopped after the native runtime restarted');
        startCompletionRunner(turn);
      }
      return true;
    },
    hasPendingWork() {
      return (
        turn.operation !== undefined ||
        turn.publicationCleanup !== undefined ||
        turn.publicationDelivery !== undefined ||
        // Native background jobs can outlive every foreground execution. Keep
        // their drain active, but let a live user-blocked tree retain its idle policy.
        (turn.completion?.waiter?.active === true &&
          input.runtime()?.liveTreeExecutions(turn.route.kiloSessionId)?.length === 0) ||
        turn.completion?.pair?.timed() === true ||
        turn.completion?.waiter?.waitingToRetry === true
      );
    },
  };
}
