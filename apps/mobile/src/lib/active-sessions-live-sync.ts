/* eslint-disable max-lines -- one owner: the socket-write and fetch serialization,
   its pending-reason bookkeeping, and the attachment/scope fences are a single
   state machine; splitting it would scatter the ordering guarantees it keeps */
/** Serialized socket writes and accepted server refreshes for one tray scope. */
import {
  hashKey,
  type QueryClient,
  type QueryFunction,
  type QueryKey,
} from '@tanstack/react-query';
import { type UserWebConnection, type UserWebSystemEvent } from '@kilocode/cloud-agent-sdk';

import {
  type CachedActiveSession,
  type CachedActiveSessionsData,
  hasUnenrichedLiveId,
  planLiveSystemEventActions,
} from './active-sessions-live';
import { currentAuthEpoch, isCurrentAuthEpoch } from './auth/auth-epoch';
import { isSignOutActive } from './auth/sign-out-state';
import {
  buildActiveSessionsStormReasons,
  reportActiveSessionsRefreshStorm,
} from './telemetry/active-sessions-storm';
import { isTerminalTrpcCode, readTrpcErrorField } from './trpc-error';
import {
  captureActiveSessionsQueryRefresh,
  fenceActiveSessionsQuery,
  hasActiveSessionsServerOutcome,
} from './query-client';

const ENRICHMENT_RETRY_MIN_INTERVAL_MS = 10_000;
/**
 * How many of a scope's attempts its own socket writes may cancel while it has
 * no server outcome. Past this a write waits for the attempt instead, so a
 * response slower than the heartbeat period still settles.
 */
const MAX_UNACCEPTED_CANCELS = 2;
/**
 * A batch of refresh triggers this large is a storm worth one telemetry line.
 * A single trigger, and the ordinary pair of a foreground refresh with a
 * reconnect, stay quiet.
 */
const REFRESH_STORM_MIN_TRIGGERS = 3;
/**
 * How long a socket write waits for the replacement it must not restart. A
 * paused query (offline `networkMode`) never settles, and a retrying one can
 * back off for seconds, so the queue must not sit behind it: past this the
 * write applies to the cache and the replacement lands over it (the status
 * merge keeps a dated event from beating a newer fetched row).
 */
const WRITE_YIELD_MAX_WAIT_MS = 1_000;
type LiveSyncReason = 'enrichment' | 'cli-connected' | 'cli-disconnected' | 'reconnect' | 'manual';
/**
 * `reconcile` is not a refresh trigger of its own: it records that this scope
 * still has no server outcome, so the attempt a socket write's cancel would
 * otherwise kill must be replaced.
 */
type RefreshReason = LiveSyncReason | 'reconcile' | 'foreground';
type WriteUpdater = (current: CachedActiveSession[]) => CachedActiveSession[];
export type LiveSyncConnection = Pick<
  UserWebConnection,
  'retain' | 'isConnected' | 'onConnectionChange' | 'onSystemEvent'
>;
export type LiveSyncQueryClient = QueryClient;
type CreateLiveSyncOptions = {
  connection: LiveSyncConnection;
  queryClient: LiveSyncQueryClient;
  queryKey: QueryKey;
  queryFn: QueryFunction<CachedActiveSessionsData>;
  now?: () => number;
};

export class ActiveSessionsLiveSync {
  private readonly now: () => number;
  private writeQueue: Promise<void> = Promise.resolve();
  private fetchQueue: Promise<void> = Promise.resolve();
  private fetchStartCount = 0;
  private readonly fetchStartWaiters: (() => void)[] = [];
  private lastGetFetchQueueCount = 0;
  private readonly fetchCompletionWaiters: (() => void)[] = [];
  private readonly pendingReasons = new Set<RefreshReason>();
  private inFlightReasons: Set<RefreshReason> | null = null;
  private isFetchInFlight = false;
  private inFlightFetchCanceled = false;
  /** Tasks queued or running; a trigger joins them instead of adding one. */
  private queuedProcessCount = 0;
  /** A refresh trigger arrived while this read was in flight. */
  private readonly flightTriggeredReasons = new Set<RefreshReason>();
  /** The read about to start replaces a predecessor (telemetry). */
  private replacementDue = false;
  /** The read about to start replaces a read a socket write canceled. */
  private writeCanceledReplacementDue = false;
  /** The read in flight replaced a write-canceled read, so a write must yield. */
  private writeCanceledReplacementInFlight = false;
  /** A write gave up waiting for this flight; later writes apply directly. */
  private writeYieldStalled = false;
  /** Writes applied while the read was already sent, to replay on its result. */
  private readonly deferredWrites: WriteUpdater[] = [];
  /** Reason counts since the last read start; the storm line's fixed schema. */
  private readonly triggerCounts = new Map<RefreshReason, number>();
  private lastEnrichmentAttemptAt: number | null = null;
  /** Consecutive cancels with no server outcome; reset once the scope gains an outcome. */
  private unacceptedCancelCount = 0;
  /**
   * The scope's last attempt failed with a code a retry cannot fix. Such a
   * failure is an outcome even though its query can leave the cache (a
   * permission denial drops an unobserved query, and its metadata with it), so
   * the reason must not come back and replace a fetch that can only fail the
   * same way again.
   */
  private terminalFailureSeen = false;
  private lastConnectedState: boolean;
  private attachmentEpoch = 0;
  private authEpoch = currentAuthEpoch();
  private releaseRetain: (() => void) | null = null;
  private systemListenerUnsubscribe: (() => void) | null = null;
  private connectionListenerUnsubscribe: (() => void) | null = null;

  private readonly options: CreateLiveSyncOptions;

  constructor(options: CreateLiveSyncOptions) {
    // Copy the inputs so a caller cannot retarget this owner by changing them.
    this.options = { ...options };
    this.now = options.now ?? (() => Date.now());
    this.lastConnectedState = options.connection.isConnected();
  }

  attach(): () => void {
    if (this.releaseRetain) {
      throw new Error('ActiveSessionsLiveSync already attached');
    }
    this.attachmentEpoch += 1;
    this.authEpoch = currentAuthEpoch();
    // A terminal failure belongs to the attempt that reported it; a fresh
    // attachment starts learning its scope again.
    this.terminalFailureSeen = false;
    const { connection } = this.options;
    // Re-attachment while connected must not look like a rising edge.
    this.lastConnectedState = connection.isConnected();
    this.releaseRetain = connection.retain();
    // eslint-disable-next-line typescript-eslint/no-this-alias, unicorn/no-this-assignment
    attachedSync = this;
    this.systemListenerUnsubscribe = connection.onSystemEvent(event => {
      this.handleSystemEvent(event);
    });
    this.connectionListenerUnsubscribe = connection.onConnectionChange(connected => {
      this.handleConnectionChange(connected);
    });
    return () => {
      this.detach();
    };
  }

  detach(): void {
    this.attachmentEpoch += 1;
    this.pendingReasons.clear();
    this.triggerCounts.clear();
    this.flightTriggeredReasons.clear();
    this.replacementDue = false;
    this.writeCanceledReplacementDue = false;
    this.writeCanceledReplacementInFlight = false;
    this.writeYieldStalled = false;
    this.deferredWrites.length = 0;
    this.systemListenerUnsubscribe?.();
    this.connectionListenerUnsubscribe?.();
    this.releaseRetain?.();
    this.systemListenerUnsubscribe = null;
    this.connectionListenerUnsubscribe = null;
    this.releaseRetain = null;
    if (attachedSync === this) {
      attachedSync = null;
    }
    void this.options.queryClient.cancelQueries({ queryKey: this.options.queryKey, exact: true });
  }

  private isCurrentAttachment(epoch: number): boolean {
    const isAttached = this.releaseRetain !== null && epoch === this.attachmentEpoch;
    return isAttached && isCurrentAuthEpoch(this.authEpoch) && !isSignOutActive();
  }

  scheduleRefresh(reason: RefreshReason): void {
    if (!this.isCurrentAttachment(this.attachmentEpoch)) {
      return;
    }
    this.pendingReasons.add(reason);
    this.triggerCounts.set(reason, (this.triggerCounts.get(reason) ?? 0) + 1);
    if (this.isFetchInFlight) {
      this.flightTriggeredReasons.add(reason);
    }
    this.kickFetch();
  }

  /** False means no matching owner; canceled marks a detached owner result. */
  async refreshNow(queryKey: QueryKey): Promise<false | { accepted: boolean; canceled?: true }> {
    const epoch = this.attachmentEpoch;
    if (!this.isCurrentAttachment(epoch) || hashKey(queryKey) !== hashKey(this.options.queryKey)) {
      return false;
    }
    const refresh = captureActiveSessionsQueryRefresh(this.options.queryClient, queryKey);
    this.scheduleRefresh('manual');
    // Cached-data cancellation can fulfill. Follow the replacement fetches.
    /* eslint-disable no-await-in-loop */
    while (this.pendingReasons.has('manual') && this.isCurrentAttachment(epoch)) {
      const queue = this.fetchQueue;
      await queue;
      if (this.fetchQueue === queue) {
        break;
      }
    }
    /* eslint-enable no-await-in-loop */
    if (!this.isCurrentAttachment(epoch)) {
      return { accepted: false, canceled: true };
    }
    return { accepted: !this.pendingReasons.has('manual') && refresh.hasAcceptedResult() };
  }

  async getWriteQueue(): Promise<void> {
    await this.writeQueue;
  }

  async getFetchQueue(): Promise<void> {
    if (this.pendingReasons.size === 0) {
      return;
    }
    if (this.fetchStartCount <= this.lastGetFetchQueueCount) {
      await new Promise<void>(resolve => {
        this.fetchStartWaiters.push(resolve);
      });
    }
    this.lastGetFetchQueueCount = this.fetchStartCount;
  }

  async getFetchCompletion(): Promise<void> {
    if (this.isFetchInFlight) {
      await new Promise<void>(resolve => {
        this.fetchCompletionWaiters.push(resolve);
      });
    }
  }

  /** True while the in-flight read is paused, for example on an offline device. */
  private isFetchPaused(): boolean {
    if (!this.isFetchInFlight) {
      return false;
    }
    return this.options.queryClient.getQueryState(this.options.queryKey)?.fetchStatus === 'paused';
  }

  /**
   * Wait for the in-flight read to settle, but not longer than `timeoutMs`.
   * False means the bound expired and the caller must apply its write anyway.
   */
  private waitForFetchCompletionWithin(timeoutMs: number): Promise<boolean> {
    if (!this.isFetchInFlight) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (completed: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(completed);
      };
      const waiter = (): void => {
        clearTimeout(timer);
        finish(true);
      };
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
        const index = this.fetchCompletionWaiters.indexOf(waiter);
        if (index !== -1) {
          this.fetchCompletionWaiters.splice(index, 1);
        }
        finish(false);
      }, timeoutMs);
      this.fetchCompletionWaiters.push(waiter);
    });
  }

  getPendingReasons(): Set<RefreshReason> {
    return new Set(this.pendingReasons);
  }

  private handleSystemEvent(event: UserWebSystemEvent): void {
    for (const action of planLiveSystemEventActions(event)) {
      if (action.type === 'write') {
        this.enqueueWrite(action.updater);
      } else {
        this.scheduleRefresh(action.reason);
      }
    }
  }

  private handleConnectionChange(connected: boolean): void {
    // Rising edge only; disconnect relies on refetchInterval.
    if (!this.lastConnectedState && connected) {
      this.scheduleRefresh('reconnect');
    }
    this.lastConnectedState = connected;
  }

  private enqueueWrite(updater: WriteUpdater): void {
    if (!this.isCurrentAttachment(this.attachmentEpoch)) {
      return;
    }
    const attachmentEpoch = this.attachmentEpoch;
    const { queryClient, queryKey } = this.options;
    // Serialized cancel+setQueryData; never awaits network unless this write
    // yields to an attempt it may no longer cancel (see the budget below).
    this.writeQueue = (async () => {
      await this.writeQueue;
      if (!this.isCurrentAttachment(attachmentEpoch)) {
        return;
      }
      const settled = hasActiveSessionsServerOutcome(queryClient, queryKey);
      // A paused query never settles until the device is online again, and a
      // retrying one can back off for seconds. Either way the write queue must
      // not sit behind it, or live writes stop applying while socket events keep
      // arriving. A paused read has not sent its request, so the write lands now
      // and the read starts after it; a write that times out lands now and the
      // replacement lands over it (the status merge keeps a dated event from
      // beating a newer fetched row).
      const fetchPaused = this.isFetchPaused();
      // The scope never reached a server outcome and this write already spent
      // its share of cancels, or this read is the one replacement a storm
      // already collapsed into: let the in-flight attempt land, then apply this
      // write on top of what the server published. A write after the first one
      // of a storm must not restart the replacement, or the storm costs one
      // read per write again.
      const yieldToFetch =
        this.isFetchInFlight &&
        !fetchPaused &&
        !this.writeYieldStalled &&
        (settled
          ? this.writeCanceledReplacementInFlight
          : this.unacceptedCancelCount >= MAX_UNACCEPTED_CANCELS);
      let deferAfterFetch = false;
      if (yieldToFetch) {
        const completed = await this.waitForFetchCompletionWithin(WRITE_YIELD_MAX_WAIT_MS);
        if (!completed) {
          this.writeYieldStalled = true;
          // The read was already sent, so its snapshot can predate this write.
          // Apply now and replay the write over the result when it lands.
          deferAfterFetch = this.isFetchInFlight;
        }
      } else if (!fetchPaused && !this.writeYieldStalled) {
        if (this.isFetchInFlight) {
          this.inFlightFetchCanceled = true;
          this.unacceptedCancelCount += settled ? 0 : 1;
        }
        await queryClient.cancelQueries({ queryKey, exact: true });
      } else if (this.isFetchInFlight && !fetchPaused) {
        // A previous write gave up waiting for this flight; this one applies
        // now and replays over the snapshot for the same reason.
        deferAfterFetch = true;
      }
      if (!this.isCurrentAttachment(attachmentEpoch)) {
        return;
      }
      if (deferAfterFetch) {
        this.deferredWrites.push(updater);
      }
      queryClient.setQueryData<CachedActiveSessionsData>(queryKey, current => ({
        sessions: updater(current?.sessions ?? []),
      }));
      this.maybeScheduleFollowUpRefresh();
    })();
  }

  private maybeScheduleFollowUpRefresh(): void {
    this.updateEnrichmentReason();
    this.updateReconcileReason();
    for (const reason of ['enrichment', 'reconcile'] as const) {
      if (this.pendingReasons.has(reason) && !this.inFlightReasons?.has(reason)) {
        this.kickFetch();
        return;
      }
    }
  }

  /**
   * A socket write is a manual cache write, so it never counts as a server
   * result. Without this reason a scope whose first load a write canceled would
   * paint its loading placeholder until the user pulls. A terminal failure is an
   * outcome too, and its own Retry owns that recovery.
   */
  private updateReconcileReason(): void {
    if (
      this.terminalFailureSeen ||
      hasActiveSessionsServerOutcome(this.options.queryClient, this.options.queryKey)
    ) {
      this.pendingReasons.delete('reconcile');
      this.unacceptedCancelCount = 0;
      return;
    }
    this.pendingReasons.add('reconcile');
  }

  private updateEnrichmentReason(): void {
    const { queryClient, queryKey } = this.options;
    const cachedSessions =
      queryClient.getQueryData<CachedActiveSessionsData>(queryKey)?.sessions ?? [];
    if (!hasUnenrichedLiveId(cachedSessions)) {
      this.pendingReasons.delete('enrichment');
      return;
    }
    if (this.inFlightReasons?.has('enrichment')) {
      return;
    }
    const due =
      this.lastEnrichmentAttemptAt === null ||
      this.now() - this.lastEnrichmentAttemptAt >= ENRICHMENT_RETRY_MIN_INTERVAL_MS;
    if (due) {
      this.pendingReasons.add('enrichment');
    } else {
      this.pendingReasons.delete('enrichment');
    }
  }

  private notifyFetchStart(): void {
    this.fetchStartCount += 1;
    for (const resolve of this.fetchStartWaiters.splice(0)) {
      resolve();
    }
  }

  private notifyFetchCompletion(): void {
    for (const resolve of this.fetchCompletionWaiters.splice(0)) {
      resolve();
    }
  }

  /**
   * A refresh trigger asks for a read that starts after it. A read already in
   * flight keeps running: cancelling it per trigger is what turned one storm
   * into one read per trigger, and the attempt's own tail starts the single
   * replacement. Only a trigger that lands before the queued read starts is
   * folded into it.
   */
  private kickFetch(): void {
    if (!this.isCurrentAttachment(this.attachmentEpoch)) {
      return;
    }
    if (this.isFetchInFlight || this.queuedProcessCount > 0) {
      return;
    }
    this.queueFetch(this.attachmentEpoch);
  }

  private queueFetch(attachmentEpoch: number): void {
    this.queuedProcessCount += 1;
    this.fetchQueue = (async () => {
      await this.fetchQueue;
      try {
        await this.processFetchQueue(attachmentEpoch);
      } finally {
        this.queuedProcessCount -= 1;
      }
    })();
  }

  private async processFetchQueue(attachmentEpoch: number): Promise<void> {
    // Start a replacement after the write that canceled its predecessor.
    await this.writeQueue;
    const canFetch = this.pendingReasons.size > 0 && !this.isFetchInFlight;
    if (!canFetch || !this.isCurrentAttachment(attachmentEpoch)) {
      return;
    }
    this.isFetchInFlight = true;
    this.inFlightFetchCanceled = false;
    const isReplacement = this.replacementDue;
    this.writeCanceledReplacementInFlight = this.writeCanceledReplacementDue;
    this.replacementDue = false;
    this.writeCanceledReplacementDue = false;
    this.writeYieldStalled = false;
    const inFlightReasons = new Set(this.pendingReasons);
    this.inFlightReasons = inFlightReasons;
    const { queryClient, queryKey, queryFn } = this.options;
    const refresh = captureActiveSessionsQueryRefresh(queryClient, queryKey);
    let success = false;
    try {
      await queryClient.cancelQueries({ queryKey, exact: true });
      if (this.isCurrentAttachment(attachmentEpoch) && refresh.isCurrent()) {
        this.reportTriggerStorm(isReplacement);
        const fetchPromise = queryClient.query({
          queryKey,
          queryFn: fenceActiveSessionsQuery(queryFn, () =>
            this.isCurrentAttachment(attachmentEpoch)
          ),
          staleTime: 0,
        });
        this.notifyFetchStart();
        await fetchPromise;
        success = !this.readInFlightFetchCanceled() && refresh.hasAcceptedResult();
      }
    } catch (error) {
      // Cancellation and network failure keep reasons pending for Retry.
      this.terminalFailureSeen = isTerminalTrpcCode(readTrpcErrorField(error, 'code'));
    } finally {
      this.isFetchInFlight = false;
    }
    if (!this.isCurrentAttachment(attachmentEpoch)) {
      this.inFlightReasons = null;
      this.deferredWrites.length = 0;
      this.notifyFetchCompletion();
      return;
    }
    this.replayDeferredWrites();
    if (inFlightReasons.has('enrichment')) {
      this.lastEnrichmentAttemptAt = this.now();
    }
    if (success) {
      this.terminalFailureSeen = false;
      for (const reason of inFlightReasons) {
        this.pendingReasons.delete(reason);
      }
      this.updateEnrichmentReason();
    }
    this.updateReconcileReason();
    // A trigger that arrived during this read is newer than it: reopen its
    // reason so the one replacement below serves it too. Without this a
    // read that covers that reason would silently satisfy a trigger it
    // started before.
    const triggeredDuringFlight = this.flightTriggeredReasons.size > 0;
    for (const reason of this.flightTriggeredReasons) {
      this.pendingReasons.add(reason);
    }
    this.flightTriggeredReasons.clear();
    const hasNewReasons = [...this.pendingReasons].some(reason => !inFlightReasons.has(reason));
    const wasCanceled = this.readInFlightFetchCanceled();
    this.inFlightReasons = null;
    this.notifyFetchCompletion();
    if (this.pendingReasons.size > 0 && (wasCanceled || triggeredDuringFlight || hasNewReasons)) {
      this.replacementDue = wasCanceled || triggeredDuringFlight;
      this.writeCanceledReplacementDue = wasCanceled;
      this.queueFetch(attachmentEpoch);
    }
  }

  /**
   * Emit one bounded line for a batch of refresh triggers folded into one read.
   * A single trigger stays quiet. The message, the reason keys and the counts
   * are the fixed fields, and nothing here names a user, organization or
   * session. Called at a read start, so one storm is one line.
   */
  private reportTriggerStorm(isReplacement: boolean): void {
    let triggers = 0;
    for (const count of this.triggerCounts.values()) {
      triggers += count;
    }
    if (triggers < REFRESH_STORM_MIN_TRIGGERS) {
      this.triggerCounts.clear();
      return;
    }
    const reasons = buildActiveSessionsStormReasons(reason => this.triggerCounts.get(reason) ?? 0);
    this.triggerCounts.clear();
    reportActiveSessionsRefreshStorm({
      triggers,
      coalesced: triggers - 1,
      replacements: isReplacement ? 1 : 0,
      reasons,
    });
  }

  /**
   * Replay the writes that applied while this read was already sent. Its
   * snapshot can predate them, so applying them again after the result keeps
   * the newer socket data without starting another read. Only those writes are
   * replayed; the rest of the fetched result stays as the server returned it.
   */
  private replayDeferredWrites(): void {
    if (this.deferredWrites.length === 0) {
      return;
    }
    const writes = this.deferredWrites.splice(0);
    this.options.queryClient.setQueryData<CachedActiveSessionsData>(
      this.options.queryKey,
      current => {
        let sessions = current?.sessions ?? [];
        for (const updater of writes) {
          sessions = updater(sessions);
        }
        return { sessions };
      }
    );
  }

  private readInFlightFetchCanceled(): boolean {
    return this.inFlightFetchCanceled;
  }
}

/** One app-level mount owns the registry and socket lease. */
let attachedSync: ActiveSessionsLiveSync | null = null;

export const refreshActiveSessionsFromPush = (): void => attachedSync?.scheduleRefresh('manual');

/** Returns false if no current owner handles this exact key. */
export async function refreshActiveSessionsNow(
  queryKey: QueryKey
): Promise<false | { accepted: boolean; canceled?: true }> {
  return (await attachedSync?.refreshNow(queryKey)) ?? false;
}
