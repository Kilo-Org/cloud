/* eslint-disable max-lines -- one owner: the socket-write and fetch serialization,
   its pending-reason bookkeeping, and the attachment/scope fences are a single
   state machine; splitting it would scatter the ordering guarantees it keeps */
/** Serialized socket writes and accepted server refreshes for one tray scope. */
import {
  hashKey,
  type QueryCacheNotifyEvent,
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
  type ActiveSessionsStormReason,
  buildActiveSessionsStormReasons,
  reportActiveSessionsRefreshStorm,
} from './telemetry/active-sessions-storm';
import { isPermissionDeniedError, isTerminalTrpcCode, readTrpcErrorField } from './trpc-error';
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
 * `reconcile` is not a refresh trigger of its own: it records that this scope
 * still has no server outcome, so the attempt a socket write's cancel would
 * otherwise kill must be replaced.
 */
type RefreshReason = ActiveSessionsStormReason;
type WriteUpdater = (current: CachedActiveSession[]) => CachedActiveSession[];
type QueuedWrite = {
  attachmentEpoch: number;
  updater: WriteUpdater;
};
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
  private readonly queryHash: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private queuedWrites: QueuedWrite[] = [];
  private writeDrainScheduled = false;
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
  /**
   * The scope's last read was refused with FORBIDDEN. Queued socket writes are
   * dropped until a read for this same scope is accepted, because the socket
   * can keep delivering rows the server just denied. The query's own error
   * state cannot carry this alone: an unobserved denied query is removed from
   * the cache with its metadata, and the write queue outlives that.
   */
  private permissionDenied = false;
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
  private queryCacheUnsubscribe: (() => void) | null = null;

  private readonly options: CreateLiveSyncOptions;

  constructor(options: CreateLiveSyncOptions) {
    // Copy the inputs so a caller cannot retarget this owner by changing them.
    this.options = { ...options };
    this.now = options.now ?? (() => Date.now());
    this.queryHash = hashKey(options.queryKey);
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
    this.permissionDenied = false;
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
    this.queryCacheUnsubscribe = this.options.queryClient.getQueryCache().subscribe(event => {
      this.handleQueryCacheOutcome(event);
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
    this.queuedWrites = [];
    this.replacementDue = false;
    this.writeCanceledReplacementDue = false;
    this.writeCanceledReplacementInFlight = false;
    this.queryCacheUnsubscribe?.();
    this.queryCacheUnsubscribe = null;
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

  /**
   * The shared query cache owns this scope's read outcomes, so a denial or an
   * accepted retry counts even when a screen or an invalidation started the
   * read. A removal event never reopens writes; only a non-manual success for
   * this exact key and auth epoch does, which is the same accepted-fetch test
   * the query client's metadata uses. A manual cache write is not a server
   * result, and a cancellation is not a permission denial.
   */
  private handleQueryCacheOutcome(event: QueryCacheNotifyEvent): void {
    if (
      event.type !== 'updated' ||
      event.query.queryHash !== this.queryHash ||
      !this.isCurrentAttachment(this.attachmentEpoch)
    ) {
      return;
    }
    const { action } = event;
    if (action.type === 'error') {
      if (isPermissionDeniedError(action.error)) {
        this.permissionDenied = true;
        this.queuedWrites = [];
      }
      return;
    }
    if (action.type === 'success' && !action.manual) {
      this.permissionDenied = false;
    }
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

  /**
   * False means no matching owner; canceled marks a detached owner result.
   * `attempted` marks a settled non-accepted result whose owner did start a
   * fetch during this refresh, so the request already ran and failed.
   */
  async refreshNow(
    queryKey: QueryKey
  ): Promise<false | { accepted: boolean; canceled?: true; attempted?: true }> {
    const epoch = this.attachmentEpoch;
    if (!this.isCurrentAttachment(epoch) || hashKey(queryKey) !== hashKey(this.options.queryKey)) {
      return false;
    }
    const refresh = captureActiveSessionsQueryRefresh(this.options.queryClient, queryKey);
    const fetchStartsBefore = this.fetchStartCount;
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
    if (!this.pendingReasons.has('manual') && refresh.hasAcceptedResult()) {
      return { accepted: true };
    }
    return this.fetchStartCount > fetchStartsBefore
      ? { accepted: false, attempted: true }
      : { accepted: false };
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
    this.queuedWrites.push({ attachmentEpoch: this.attachmentEpoch, updater });
    if (this.writeDrainScheduled) {
      return;
    }
    this.writeDrainScheduled = true;
    const previous = this.writeQueue;
    // Serialized cancel+setQueryData; never awaits network unless the batch
    // yields to an attempt it may no longer cancel (see the budget below).
    this.writeQueue = (async () => {
      await previous;
      await this.drainQueuedWrites();
    })();
  }

  /**
   * One drain applies every write buffered during the same tick, cancellation
   * wait, or yield to an in-flight replacement fetch in a single cache update
   * and follow-up pass, preserving arrival order.
   */
  private async drainQueuedWrites(): Promise<void> {
    const { queryClient, queryKey } = this.options;
    try {
      /* eslint-disable no-await-in-loop -- each batch awaits its cancellation or in-flight read before applying */
      while (this.queuedWrites.length > 0) {
        const epoch = this.attachmentEpoch;
        if (!this.isCurrentAttachment(epoch)) {
          this.queuedWrites = [];
          return;
        }
        // A re-attachment makes earlier buffered writes stale; drop them
        // without disturbing writes queued by the current attachment.
        this.queuedWrites = this.queuedWrites.filter(write => write.attachmentEpoch === epoch);
        if (this.queuedWrites.length === 0) {
          return;
        }
        if (this.isPermissionDenied()) {
          this.queuedWrites = [];
          return;
        }
        const settled = hasActiveSessionsServerOutcome(queryClient, queryKey);
        // The scope never reached a server outcome and this batch already spent
        // its share of cancels, or this read is the one replacement a storm
        // already collapsed into: let the in-flight attempt land, then apply
        // these writes on top of what the server published. A write after the
        // first one of a storm must not restart the replacement, or the storm
        // costs one read per write again.
        const yieldToFetch =
          this.isFetchInFlight &&
          (settled
            ? this.writeCanceledReplacementInFlight
            : this.unacceptedCancelCount >= MAX_UNACCEPTED_CANCELS);
        if (yieldToFetch) {
          await this.getFetchCompletion();
        } else {
          if (this.isFetchInFlight) {
            this.inFlightFetchCanceled = true;
            this.unacceptedCancelCount += settled ? 0 : 1;
          }
          await queryClient.cancelQueries({ queryKey, exact: true });
        }
        // A re-attachment while this batch waited makes its epoch stale; the
        // next loop iteration will pick up writes for the current attachment.
        if (this.attachmentEpoch === epoch) {
          if (!this.isCurrentAttachment(epoch)) {
            this.queuedWrites = [];
            return;
          }
          // A denial that arrived while this batch waited still wins: the socket
          // cannot put back rows the server refused. A later accepted read clears
          // the flag.
          if (this.isPermissionDenied()) {
            this.queuedWrites = [];
            return;
          }
          const batch = this.queuedWrites.filter(write => write.attachmentEpoch === epoch);
          this.queuedWrites = [];
          queryClient.setQueryData<CachedActiveSessionsData>(queryKey, current => {
            let sessions: CachedActiveSession[] = current?.sessions ?? [];
            for (const write of batch) {
              sessions = write.updater(sessions);
            }
            return { sessions };
          });
          this.maybeScheduleFollowUpRefresh();
        }
      }
      /* eslint-enable no-await-in-loop */
    } finally {
      this.writeDrainScheduled = false;
    }
  }

  /**
   * A method call keeps the check live across the awaits above. TypeScript
   * otherwise narrows the property from the first check and treats the second
   * as unreachable.
   */
  private isPermissionDenied(): boolean {
    return this.permissionDenied;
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
      this.notifyFetchCompletion();
      return;
    }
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
): Promise<false | { accepted: boolean; canceled?: true; attempted?: true }> {
  return (await attachedSync?.refreshNow(queryKey)) ?? false;
}

type ActiveSessionsFallbackRefresh = {
  isCurrent: () => boolean;
  fallback: () => Promise<void>;
};

/**
 * Refresh one exact key through the live owner, falling back to the caller's
 * query refresh when no owner handles the key or the owner settles without an
 * accepted result, was not canceled, and did not attempt a fetch. An owner
 * that already fetched and failed does not trigger a duplicate fallback fetch;
 * its pending manual reason remains for Retry. A stale scope never falls back.
 */
export async function refreshActiveSessionsWithFallback(
  queryKey: QueryKey,
  { isCurrent, fallback }: ActiveSessionsFallbackRefresh
): Promise<boolean> {
  if (!isCurrent()) {
    return false;
  }
  const handled = await refreshActiveSessionsNow(queryKey);
  if (!isCurrent()) {
    return false;
  }
  if (handled === false || (!handled.accepted && !handled.canceled && !handled.attempted)) {
    await fallback();
    return isCurrent();
  }
  return handled.accepted;
}
