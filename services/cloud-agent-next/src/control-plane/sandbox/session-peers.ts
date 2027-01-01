import { stubRetryForDeadline, withCallScope, withTimeout } from '@kilocode/worker-utils';
import type { RuntimeTokenDestination } from '@kilocode/worker-utils/runtime-authorization-contract';
import type { RuntimeProxyFence } from '../../runtime-credential-proxy.js';
import { z } from 'zod';
import { logger } from '../../logger.js';
import type {
  RuntimeProxyGrantIssuance,
  RuntimeProxyIssuance,
} from '../../runtime-credential-proxy-rpc.js';
import { sessionDoName } from '../../session-identity.js';
import {
  bindWithinDeadline,
  type HostedLeaseDecision,
  type SessionSyncLeaseBindResult,
} from '../../session-sync-hosted-lease.js';
import type {
  CloudWakeup,
  CloudWakeupCommand,
  CloudWakeupReply,
} from '../../shared/cloud-wakeup.js';
import {
  CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT,
  codeReviewPublicationResultSchema,
  controlPlaneWorkspaceStoppedPayloadSchema,
  gitLabReviewRecoveryWarningSchema,
  reviewPublicationRecoveryProviderSchema,
  reviewPublicationSummaryWriteErrorClassSchema,
  reviewPublicationSummaryWriteSchema,
  type ControlPlaneEventsNotification,
  type ControlPlaneOutcome,
  type ControlPlaneOutcomeDiagnostic,
  type ControlPlaneRouteNotification,
  type ControlPlaneRouteView,
  type ControlPlaneSessionEventsFrame,
  type ControlPlaneWorkspaceStoppedPayload,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import { boundIngestEvent } from '../../shared/ingest-frame.js';
import type { Env } from '../../types.js';
import { sandboxSessionPeerNamespace } from '../peer-bindings.js';
import type { WorktreeChangesReady } from '../worktree-changes-ready.js';
import type { ScopeBackingAnswer } from './accepted-handles.js';
import type { AllocationState, SandboxTimers } from './allocation.js';
import type { HistoryPageSession } from './history-pages.js';
import {
  createSandboxNotificationDispatcher,
  type SandboxNotification,
  type WorkspaceArtifactsChanged,
} from './notifications.js';
import { hasRoute, listRouteSessionIds, type RouteDatabase } from './routes.js';
import type { ScopeGrantView } from './scope-view.js';
import { worktreeSubscriberKey } from './worktree-changes.js';

const OWNER_KEY = 'control_plane_owner';
const PENDING_WORKSPACE_STOP_PREFIX = 'control_plane_pending_workspace_stop/';
/** The longest a pending workspace stop may be retained before it is dropped. */
const PENDING_WORKSPACE_STOP_TTL_MS = 60 * 60 * 1000;
/** The maximum number of redispatch retries before a pending stop is dropped. */
const PENDING_WORKSPACE_STOP_MAX_ATTEMPTS = 12;
/** The retry backoff ceiling; exponential growth never delays a retry further. */
const PENDING_WORKSPACE_STOP_MAX_BACKOFF_MS = 5 * 60 * 1000;

function absorbLateRejection<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => {});
  return promise;
}

const pendingWorkspaceStopRecordSchema = z.object({
  payload: controlPlaneWorkspaceStoppedPayloadSchema,
  dueAt: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
});

type PendingWorkspaceStopRecord = z.infer<typeof pendingWorkspaceStopRecordSchema>;

function pendingWorkspaceStopExpiresAt(record: PendingWorkspaceStopRecord): number {
  return record.expiresAt ?? record.payload.requestedAt + PENDING_WORKSPACE_STOP_TTL_MS;
}

async function readStoredOwner(storage: DurableObjectStorage): Promise<string | null> {
  const stored = await storage.get<string>(OWNER_KEY);
  return typeof stored === 'string' && stored.length > 0 ? stored : null;
}

export type CloudAgentMcpGrant = { url: string; token: string; expiresAt: number };

/** The Sandbox DO -> Session DO notification surface (spec §10); tests inject a fake peer. */
export type ControlPlaneSessionPeer = HistoryPageSession & {
  /** The canonical latest wakeup, or null when this chat has none. */
  getWakeup?(): Promise<CloudWakeup | null>;
  changeWakeup?(
    command: CloudWakeupCommand,
    scope: {
      sandboxId: string;
      kiloSessionId: string;
      directory: string;
      capability: 'snapshot' | 'stay-awake';
    }
  ): Promise<CloudWakeupReply>;
  onRoute(update: ControlPlaneRouteNotification): Promise<void>;
  /**
   * Records the one-time workspace reset notice on the queued turn that owns
   * this attempt; false when no queued turn exists, so the caller keeps it.
   */
  recordWorkspaceReset(input: { attemptId: string; detail: string }): Promise<boolean>;
  /**
   * Binds Session Sync's hosted producer lease to the connected runtime incarnation, so a
   * recreation or wrapper restart fences writes the previous wrapper already had admitted.
   * `options` is the optional caller budget, ignored by older Session DOs during rollout.
   */
  ensureHostedLease(
    input: SessionSyncIncarnation,
    options?: { timeoutMs?: number }
  ): Promise<HostedLeaseDecision>;
  /** The whole workspace stopped during preparation; settle this chat. */
  onWorkspaceStopped(payload: ControlPlaneWorkspaceStoppedPayload): Promise<void>;
  /** A wrapper restart replaced the ready attempt; makes the new attempt current first. */
  onRestartedAttempt(input: {
    lostAttemptId: string;
    view: ControlPlaneRouteView;
    stopEpoch: number;
  }): Promise<void>;
  onEvents(notification: ControlPlaneEventsNotification): Promise<void>;
  /**
   * Settles one outcome. The first argument is the merge-base outcome shape,
   * byte-for-byte; the optional second argument carries the bounded native
   * subtype and is ignored by a Session DO from the merge base.
   */
  onOutcome(
    outcome: ControlPlaneOutcome,
    diagnostic?: ControlPlaneOutcomeDiagnostic
  ): Promise<void>;
  /** False when the session no longer reads the worktree, so it is not notified again. */
  onWorktreeChangesReady(notification: WorktreeChangesReady): Promise<boolean>;
  onWorkspaceArtifactsChanged(notification: WorkspaceArtifactsChanged): Promise<void>;
  /**
   * R1: the Session DO owns the grant and mints the runtime credential proxy
   * handle. The Sandbox DO passes its own allocation fence so the Session DO
   * never calls back into this DO's queue.
   */
  issueRuntimeCredentialProxyGrant(
    fence: ControlRuntimeCredentialProxyFence,
    /** The route attempt the handle is for; the Session DO admits no attempt a Stop retired. */
    issuance?: RuntimeProxyIssuance
  ): Promise<RuntimeProxyGrantIssuance>;
  /**
   * Renews this member's own backing token without matching the caller's handle
   * against its stored grant; the Sandbox DO has already authorized the scope.
   * The member self-validates the expected scope and returns null on mismatch.
   */
  issueRuntimeProxyBackingToken(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
    destination?: RuntimeTokenDestination;
    /** How this Sandbox verified the presented handle; omitting it keeps the legacy path. */
    issuer?: 'legacy' | 'uts';
  }): Promise<ScopeBackingAnswer>;
  /**
   * The member's live delegation expiry in milliseconds, or null when this
   * Session DO cannot serve the scope. Used to pick a proactive handoff issuer
   * whose delegation outlives the canonical handle; only reads durable state, it
   * does not renew or mint.
   */
  getRuntimeProxyDelegationExpiresAt(input: {
    sandboxId: string;
    directory: string;
    kiloSessionId: string;
  }): Promise<number | null>;
};

/** Spec §10: the runtime credential proxy fence returned to the Worker. */
export type ControlRuntimeCredentialProxyFence = RuntimeProxyFence;

/** Why an adopted handle cannot serve the caller's canonical scope view. */
export type RuntimeProxyScopeViewUnavailableReason = 'scope_mismatch' | 'missing_canonical_grant';

/** The fence plus, for an adopted handle, the current scope view or the reason it is unavailable. */
export type ControlRuntimeCredentialProxyFenceScope = ControlRuntimeCredentialProxyFence & {
  verifiedAllocationId?: string;
  scopeView?: ScopeGrantView;
  scopeViewUnavailable?: RuntimeProxyScopeViewUnavailableReason;
};

/**
 * One chat's Session Sync lease bind on the `hello` path. It is short because the hello never
 * waits for Session Sync to become healthy: a chat that misses the window stays fenced and its
 * next upload authorization retries the bind.
 */
const SESSION_SYNC_LEASE_BIND_MS = 3_000;
/**
 * The Sandbox DO's strictly monotonic incarnation counter. Every distinct
 * `(allocationId, wrapperId)` pair takes the next sequence, so the Session DO can refuse a
 * resumed caller from an older incarnation without calling Session Sync.
 */
const SESSION_SYNC_INCARNATION_KEY = 'session_sync_incarnation';
/** The only session ids this DO accepts for a cross-DO lease bind. */
const SESSION_SYNC_SESSION_ID = /^workspace_[a-f0-9-]{36}$/;
type SessionSyncIncarnation = {
  allocationID: string;
  wrapperInstanceID: string;
  incarnationSeq: number;
};

/** What the session peers read besides storage. Each is read when it is used. */
type SessionPeerReads = {
  timers(): SandboxTimers;
  allocation(): Promise<AllocationState>;
  /** The chat's Session DO, or null when this Worker has no binding for it. */
  peerFor(
    ownerId: string,
    sessionId: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions
  ): ControlPlaneSessionPeer | null;
};

/**
 * The summary write stop signal and its error class are log-only telemetry. The
 * warning keeps its text, reason and provider, but the values never become
 * session content, also when they are outside the enums.
 */
function withoutSummaryWriteTelemetry(
  event: ControlPlaneSessionEventsFrame['events'][number]
): ControlPlaneSessionEventsFrame['events'][number] {
  if (
    event.type !== 'error' ||
    (event.properties.reviewPublicationSummaryWrite === undefined &&
      event.properties.reviewPublicationSummaryWriteErrorClass === undefined)
  )
    return event;
  const properties = { ...event.properties };
  delete properties.reviewPublicationSummaryWrite;
  delete properties.reviewPublicationSummaryWriteErrorClass;
  return { ...event, properties };
}

/**
 * How this sandbox reaches its chats' Session DOs: the owner that names them, notifications and
 * their retries, workspace stops replayed until a chat acknowledges them, and Session Sync lease
 * binds for the connected runtime incarnation.
 */
export function createSessionPeers(
  ctx: Pick<DurableObjectState, 'storage' | 'waitUntil'>,
  db: RouteDatabase,
  sandboxId: string,
  reads: SessionPeerReads
) {
  const storage = ctx.storage;

  function pendingWorkspaceStopKey(sessionId: string): string {
    return `${PENDING_WORKSPACE_STOP_PREFIX}${sessionId}`;
  }

  function workspaceStopRetryMs(): number {
    return Math.max(1, reads.timers().sessionNotifyDeadlineMs);
  }

  function workspaceStopBackoffMs(attempts: number): number {
    const base = workspaceStopRetryMs();
    const exponential = Math.min(
      PENDING_WORKSPACE_STOP_MAX_BACKOFF_MS,
      base * 2 ** Math.min(attempts, PENDING_WORKSPACE_STOP_MAX_ATTEMPTS)
    );
    return Math.max(base, exponential);
  }

  function dropPendingWorkspaceStop(
    key: string,
    sessionId: string,
    reason: 'invalid' | 'expired' | 'max_attempts'
  ): void {
    storage.kv.delete(key);
    logger
      .withFields({
        sandboxId,
        sessionId,
        event: 'pending_workspace_stop_dropped',
        reason,
      })
      .warn('Dropped undeliverable pending workspace stop');
  }

  function rememberPendingWorkspaceStop(
    sessionId: string,
    payload: ControlPlaneWorkspaceStoppedPayload
  ): void {
    const now = Date.now();
    storage.kv.put(pendingWorkspaceStopKey(sessionId), {
      payload,
      dueAt: now + workspaceStopRetryMs(),
      attempts: 0,
      expiresAt: now + PENDING_WORKSPACE_STOP_TTL_MS,
    } satisfies PendingWorkspaceStopRecord);
  }

  function ackPendingWorkspaceStop(
    sessionId: string,
    payload: ControlPlaneWorkspaceStoppedPayload
  ): void {
    const key = pendingWorkspaceStopKey(sessionId);
    const stored = pendingWorkspaceStopRecordSchema.safeParse(storage.kv.get<unknown>(key));
    if (!stored.success) return;
    if (
      stored.data.payload.stopEpoch !== payload.stopEpoch ||
      stored.data.payload.attemptId !== payload.attemptId
    ) {
      return;
    }
    storage.kv.delete(key);
  }

  function pendingWorkspaceStops(now = Date.now()): Array<{
    key: string;
    sessionId: string;
    record: PendingWorkspaceStopRecord;
  }> {
    const entries: Array<{ key: string; sessionId: string; record: PendingWorkspaceStopRecord }> =
      [];
    for (const [key, value] of storage.kv.list<unknown>({
      prefix: PENDING_WORKSPACE_STOP_PREFIX,
    })) {
      const sessionId = key.slice(PENDING_WORKSPACE_STOP_PREFIX.length);
      const stored = pendingWorkspaceStopRecordSchema.safeParse(value);
      if (!stored.success) {
        dropPendingWorkspaceStop(key, sessionId, 'invalid');
        continue;
      }
      const record = stored.data;
      if (pendingWorkspaceStopExpiresAt(record) <= now) {
        dropPendingWorkspaceStop(key, sessionId, 'expired');
        continue;
      }
      if ((record.attempts ?? 0) >= PENDING_WORKSPACE_STOP_MAX_ATTEMPTS) {
        dropPendingWorkspaceStop(key, sessionId, 'max_attempts');
        continue;
      }
      entries.push({ key, sessionId, record });
    }
    return entries;
  }

  function redispatchPendingWorkspaceStops(now = Date.now()): void {
    for (const entry of pendingWorkspaceStops(now)) {
      if (entry.record.dueAt > now) continue;
      notifications.enqueue(entry.sessionId, {
        kind: 'workspace_stopped',
        payload: entry.record.payload,
      });
      const attempts = (entry.record.attempts ?? 0) + 1;
      if (attempts >= PENDING_WORKSPACE_STOP_MAX_ATTEMPTS) {
        dropPendingWorkspaceStop(entry.key, entry.sessionId, 'max_attempts');
        continue;
      }
      storage.kv.put(entry.key, {
        payload: entry.record.payload,
        dueAt: now + workspaceStopBackoffMs(attempts),
        attempts,
        expiresAt: pendingWorkspaceStopExpiresAt(entry.record),
      } satisfies PendingWorkspaceStopRecord);
    }
  }

  function earliestPendingWorkspaceStopAt(now = Date.now()): number | null {
    let earliest: number | null = null;
    for (const entry of pendingWorkspaceStops(now)) {
      if (earliest === null || entry.record.dueAt < earliest) earliest = entry.record.dueAt;
    }
    return earliest;
  }

  function forwardEvents(
    frame: Extract<ControlPlaneWrapperFrame, { type: 'session.events' }>,
    current: boolean
  ): void {
    if (!current || !hasRoute(db, frame.sessionId)) return;
    for (const event of frame.events) {
      if (event.type !== 'error' || event.properties.fatal !== false) continue;
      const reason = gitLabReviewRecoveryWarningSchema.safeParse(
        event.properties.gitLabReviewRecoveryWarning
      );
      if (reason.success) {
        const provider = reviewPublicationRecoveryProviderSchema.safeParse(
          event.properties.reviewPublicationRecoveryProvider
        );
        const summaryWrite = reviewPublicationSummaryWriteSchema.safeParse(
          event.properties.reviewPublicationSummaryWrite
        );
        const summaryWriteErrorClass = reviewPublicationSummaryWriteErrorClassSchema.safeParse(
          event.properties.reviewPublicationSummaryWriteErrorClass
        );
        const bitbucket = provider.success && provider.data === 'bitbucket';
        logger
          .withFields({
            event: `code_review_${provider.success ? provider.data : 'gitlab'}_publication_recovery_warning`,
            // The Bitbucket stop signal is countable per session; GitLab keeps its fields.
            ...(bitbucket ? { sessionId: frame.sessionId } : {}),
            reason: reason.data,
            ...(bitbucket && summaryWrite.success ? { summaryWrite: summaryWrite.data } : {}),
            ...(bitbucket &&
            summaryWrite.success &&
            summaryWrite.data === 'attempted_exit_nonzero' &&
            summaryWriteErrorClass.success
              ? { summaryWriteErrorClass: summaryWriteErrorClass.data }
              : {}),
          })
          .warn('Review publication recovery warning');
      }
    }
    let contentBytes = 0;
    let hasEvents = false;
    const events = frame.events
      .filter(event => {
        if (event.type !== CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT) return true;
        logReviewPublicationResult(frame.sessionId, event.properties);
        return false;
      })
      .flatMap(event => {
        const measurement = { bytes: 0 };
        const bounded = boundIngestEvent(withoutSummaryWriteTelemetry(event), measurement);
        if (bounded === null) return [];
        if (hasEvents) contentBytes += 1;
        hasEvents = true;
        contentBytes += measurement.bytes;
        return [bounded];
      });
    if (events.length === 0) return;
    notifications.enqueue(
      frame.sessionId,
      {
        kind: 'events',
        payload: { events },
      },
      contentBytes
    );
  }

  /**
   * Logs one GitHub code-review publication decision. The wrapper's event is
   * telemetry only: it is dropped before forwarding, so a review session never
   * shows it, and its strict schema keeps free text and identifiers out. A
   * rejected payload logs its own stable event, never the payload or reason.
   */
  function logReviewPublicationResult(
    sessionId: string,
    properties: Record<string, unknown>
  ): void {
    const result = codeReviewPublicationResultSchema.safeParse(properties);
    if (!result.success) {
      logger
        .withFields({
          event: 'code_review_github_publication_result_invalid',
          sessionId,
        })
        .warn('GitHub review publication result rejected');
      return;
    }
    const fields = {
      event: 'code_review_github_publication_result',
      sessionId,
      signal: result.data.signal,
      recovery: result.data.recovery,
      ...(result.data.errorCode === undefined ? {} : { errorCode: result.data.errorCode }),
    };
    if (result.data.signal === 'verified') {
      logger.withFields(fields).info('GitHub review publication verified');
    } else {
      logger.withFields(fields).warn('GitHub review publication not verified');
    }
  }

  function forwardOutcome(
    frame: Extract<ControlPlaneWrapperFrame, { type: 'session.outcome' }>,
    current: boolean
  ): void {
    if (!current || !hasRoute(db, frame.sessionId)) return;
    const { type: _type, ...outcome } = frame;
    notifications.enqueue(outcome.sessionId, { kind: 'outcome', payload: outcome });
  }

  /**
   * The ordered incarnation for the current allocation and wrapper. A new pair takes the next
   * sequence and is persisted before any Session DO sees it; a reconnect of the same wrapper keeps
   * the sequence, because it is the same runtime incarnation.
   */
  function sessionSyncIncarnation(state: AllocationState): SessionSyncIncarnation | null {
    const { allocationId, wrapperId } = state;
    if (allocationId === null || wrapperId === null) return null;
    const stored = storage.kv.get<SessionSyncIncarnation>(SESSION_SYNC_INCARNATION_KEY);
    if (
      stored !== undefined &&
      stored.allocationID === allocationId &&
      stored.wrapperInstanceID === wrapperId
    ) {
      return stored;
    }
    const next: SessionSyncIncarnation = {
      allocationID: allocationId,
      wrapperInstanceID: wrapperId,
      incarnationSeq: (stored?.incarnationSeq ?? 0) + 1,
    };
    storage.kv.put(SESSION_SYNC_INCARNATION_KEY, next);
    return next;
  }

  /**
   * Asks every chat in this sandbox to bind Session Sync's producer lease to the connected
   * incarnation. A chat whose lease already matches answers without I/O; the first hello after a
   * recreation or a wrapper restart commits the transition. A failed chat is recorded and does not
   * stop the sandbox: its uploads stay fenced until a later route prepare or grant resolution
   * retries through the same ordered bind.
   */
  async function ensureSessionSyncLeases(state: AllocationState): Promise<void> {
    const incarnation = sessionSyncIncarnation(state);
    if (incarnation === null) return;
    const ownerId = await readStoredOwner(storage);
    if (ownerId === null) return;
    const sessionIds = await listRouteSessionIds(db);
    // One shared deadline for the whole hello: a multi-chat worktree binds its chats with
    // bounded concurrency, and a slow Session Sync cannot delay readiness by one timeout per
    // chat. A route not reached in time stays unbound and retries on its next upload.
    const { skipped } = await bindWithinDeadline({
      items: sessionIds,
      deadlineAt: Date.now() + SESSION_SYNC_LEASE_BIND_MS,
      bind: (sessionId, timeoutMs) => bindSessionLease(ownerId, sessionId, incarnation, timeoutMs),
    });
    if (skipped > 0) {
      logger
        .withFields({
          logTag: 'session_sync_lease_bind_deadline',
          sandboxId,
          allocationId: incarnation.allocationID,
          skipped,
          routeCount: sessionIds.length,
        })
        .info('Session Sync lease binds left for later uploads after the hello deadline');
    }
  }

  async function bindSessionLease(
    ownerId: string,
    sessionId: string,
    incarnation: SessionSyncIncarnation,
    timeoutMs = SESSION_SYNC_LEASE_BIND_MS
  ): Promise<HostedLeaseDecision> {
    const peer = reads.peerFor(ownerId, sessionId);
    if (peer === null) return { kind: 'unavailable', code: 'peer_unavailable' };
    try {
      const decision = await withTimeout(
        peer.ensureHostedLease(incarnation, { timeoutMs }),
        timeoutMs,
        'Session Sync lease bind timed out'
      );
      if (decision.kind === 'unavailable') {
        logger
          .withFields({
            logTag: 'session_sync_lease_advance_failed',
            sandboxId,
            sessionId,
            allocationId: incarnation.allocationID,
            code: decision.code,
          })
          .warn('Session Sync lease bind failed; the next attempt retries');
      }
      return decision;
    } catch (error) {
      logger
        .withFields({
          logTag: 'session_sync_lease_advance_failed',
          sandboxId,
          sessionId,
          allocationId: incarnation.allocationID,
          errorClass: error instanceof Error ? error.name : typeof error,
        })
        .warn('Session Sync lease bind failed; the next attempt retries');
      return { kind: 'unavailable', code: 'bind_failed' };
    }
  }

  /**
   * Binds one chat's lease with the Sandbox DO's OWN current incarnation. The upload
   * authorization asks for this when no lease is bound yet, so a paused caller can never name the
   * incarnation that gets committed.
   */
  async function ensureSessionSyncLeaseForSession(
    sessionId: string
  ): Promise<SessionSyncLeaseBindResult> {
    if (!SESSION_SYNC_SESSION_ID.test(sessionId)) return { kind: 'unavailable' };
    const ownerId = await readStoredOwner(storage);
    if (ownerId === null) return { kind: 'unavailable' };
    const incarnation = sessionSyncIncarnation(await reads.allocation());
    if (incarnation === null) return { kind: 'unavailable' };
    const decision = await bindSessionLease(ownerId, sessionId, incarnation);
    if (decision.kind === 'unavailable') return { kind: 'unavailable' };
    if (decision.kind === 'stale_incarnation') return { kind: 'stale_incarnation' };
    if (decision.kind === 'not_hosted') {
      return {
        kind: 'not_hosted',
        allocationID: incarnation.allocationID,
        wrapperInstanceID: incarnation.wrapperInstanceID,
      };
    }
    return {
      kind: 'bound',
      allocationID: incarnation.allocationID,
      wrapperInstanceID: incarnation.wrapperInstanceID,
      producerEpoch: decision.producerEpoch,
    };
  }

  async function notifySession(
    sessionId: string,
    notification: SandboxNotification,
    deadlineAt: number,
    signal: AbortSignal
  ): Promise<void> {
    // One owner per sandbox, stored on first prepare/registration.
    // The Session DO name is `ownerId:sessionId`, so resolve that stored owner
    // here rather than the bare session id.
    const ownerId = await readStoredOwner(storage);
    if (Date.now() >= deadlineAt || signal.aborted) throw new Error('Notification expired');
    if (ownerId === null) throw new Error('Notification owner unavailable');
    const peer = reads.peerFor(ownerId, sessionId);
    if (peer === null) throw new Error('Notification peer unavailable');
    // A transcript batch carries the delivery identity its dispatcher pinned on
    // the first send, so a retry is deduplicated by the Session DO receipt.
    await withCallScope({ deadlineAt, signal }, async () => {
      const target =
        reads.peerFor(ownerId, sessionId, {
          retry: stubRetryForDeadline(deadlineAt),
        }) ?? peer;
      switch (notification.kind) {
        case 'events':
          return target.onEvents(notification.payload);
        case 'route':
          return target.onRoute(notification.payload);
        case 'outcome': {
          // The first RPC argument is the merge-base outcome, byte-for-byte.
          // The bounded subtype and the observed branch travel as the optional
          // second argument, which a Session DO from the merge base ignores.
          const { assistantUnknownSubtype, branch, branchRepoFullName, ...outcome } =
            notification.payload;
          const diagnostic = {
            ...(assistantUnknownSubtype === undefined ? {} : { assistantUnknownSubtype }),
            ...(branch === undefined ? {} : { branch }),
            ...(branchRepoFullName === undefined ? {} : { branchRepoFullName }),
          };
          return Object.keys(diagnostic).length === 0
            ? target.onOutcome(outcome)
            : target.onOutcome(outcome, diagnostic);
        }
        case 'workspace_stopped':
          return target.onWorkspaceStopped(notification.payload);
        case 'worktree_changes':
          return target.onWorktreeChangesReady(notification.payload).then(subscribed => {
            // A deleted or moved session leaves; a later read subscribes it again.
            if (subscribed === false) {
              storage.kv.delete(worktreeSubscriberKey(notification.payload.worktreeId, sessionId));
            }
          });
        case 'workspace_artifacts':
          return target.onWorkspaceArtifactsChanged(notification.payload);
      }
    });
  }

  const notifications = createSandboxNotificationDispatcher({
    budgetMs: () => CONTROL_PLANE_TIMERS.sandbox.sessionNotifyDeadlineMs,
    send: async (sessionId, notification, deadlineAt, signal) => {
      await notifySession(sessionId, notification, deadlineAt, signal);
      if (notification.kind === 'workspace_stopped') {
        ackPendingWorkspaceStop(sessionId, notification.payload);
      }
    },
    waitUntil: work => ctx.waitUntil(work),
    diagnostic: loss => logger.withFields({ sandboxId, ...loss }).warn('Sandbox notification loss'),
    retry: sample =>
      logger
        .withFields({
          sandboxId,
          event: 'sandbox_notification_retry',
          ...sample,
        })
        .warn('Sandbox notification retry'),
  });

  return {
    /** Stores the sandbox owner on first use and rejects a different one. */
    async claimOwner(userId: string): Promise<void> {
      const normalized = userId.trim();
      if (normalized.length === 0) throw new Error('Sandbox owner is required');
      const stored = await readStoredOwner(storage);
      if (stored !== null) {
        if (stored !== normalized) throw new Error('Sandbox owner mismatch');
        return;
      }
      await storage.put(OWNER_KEY, normalized);
    },
    /** The sandbox owner, the first half of every Session DO name; null before the first claim. */
    owner: (): Promise<string | null> => readStoredOwner(storage),
    /** The chat's Session DO, or null when this Worker has no binding for it. */
    peer: (ownerId: string, sessionId: string): ControlPlaneSessionPeer | null =>
      reads.peerFor(ownerId, sessionId),
    notify: (sessionId: string, notification: SandboxNotification): void =>
      notifications.enqueue(sessionId, notification),
    /**
     * Records the one-time reset notice on a queued user turn. False when the
     * prepare carries no turn (a branch operation) or delivery fails, so the
     * Sandbox DO keeps the marker for the next send.
     */
    async recordWorkspaceReset(
      sessionId: string,
      attemptId: string,
      detail: string
    ): Promise<boolean> {
      const ownerId = await readStoredOwner(storage);
      if (ownerId === null) return false;
      const peer = reads.peerFor(ownerId, sessionId);
      if (peer === null) return false;
      try {
        return await withTimeout(
          absorbLateRejection(peer.recordWorkspaceReset({ attemptId, detail })),
          workspaceStopRetryMs(),
          'Workspace reset notice timed out'
        );
      } catch {
        // Keep the marker for the next send; the notice detail stays out of logs.
        logger
          .withFields({ sessionId, attemptId, event: 'workspace_reset_notice_failed' })
          .warn('Workspace reset notice could not be recorded');
        return false;
      }
    },
    /** Drops what is still queued for a chat that leaves this sandbox. */
    retire: (sessionId: string): void => notifications.retire(sessionId),
    /** Counts events the wrapper dropped before they reached this sandbox. */
    wrapperDropped: (count: number): void => notifications.wrapperDropped(count),
    forwardEvents,
    forwardOutcome,
    /**
     * Keeps a chat's workspace stop until its Session DO acknowledges this epoch and attempt; call
     * before the chat's route goes.
     */
    rememberStop: rememberPendingWorkspaceStop,
    redispatchStops: redispatchPendingWorkspaceStops,
    nextStopAt: earliestPendingWorkspaceStopAt,
    bindLeases: ensureSessionSyncLeases,
    /** Binds one chat that joined a live sandbox to the current incarnation. */
    async bindLease(sessionId: string, state: AllocationState): Promise<void> {
      const incarnation = sessionSyncIncarnation(state);
      if (incarnation !== null) {
        const ownerId = await readStoredOwner(storage);
        if (ownerId !== null) await bindSessionLease(ownerId, sessionId, incarnation);
      }
    },
    leaseFor: ensureSessionSyncLeaseForSession,
  };
}

export type SessionPeers = ReturnType<typeof createSessionPeers>;

/** The chat's Session DO, named `ownerId:sessionId`, or null when this Worker has no binding. */
export function resolveSessionPeer(
  env: Env,
  ownerId: string,
  sessionId: string,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): ControlPlaneSessionPeer | null {
  const namespace = sandboxSessionPeerNamespace<ControlPlaneSessionPeer>(env);
  return namespace === undefined
    ? null
    : namespace.getByName(sessionDoName(ownerId, sessionId), options);
}
