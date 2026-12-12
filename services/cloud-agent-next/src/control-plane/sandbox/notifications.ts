import type {
  ControlPlaneEventsNotification,
  ControlPlaneRouteNotification,
  ControlPlaneWrapperOutcome,
  ControlPlaneWorkspaceStoppedPayload,
} from '../../shared/control-plane-protocol.js';
import type { WorktreeChangesReady } from '../worktree-changes-ready.js';

export const SANDBOX_NOTIFICATION_LIMITS = {
  count: 1_000,
  bytes: 8 * 1024 * 1024,
  activeLanes: 4,
} as const;

/**
 * Total age a transcript batch may reach while it is retried after expiry. The
 * per-attempt deadline stays at `budgetMs`; this only caps the sum of attempts.
 */
export const SANDBOX_NOTIFICATION_GRACE_MS = 10_000;

export const WORKSPACE_ARTIFACTS_CHANGED_EVENT = 'cloud.workspace.artifacts.changed';

export type WorkspaceArtifactsChanged = { revision: number };

export type SandboxNotification =
  | { kind: 'events'; payload: ControlPlaneEventsNotification }
  | { kind: 'route'; payload: ControlPlaneRouteNotification }
  | { kind: 'outcome'; payload: ControlPlaneWrapperOutcome }
  | { kind: 'workspace_stopped'; payload: ControlPlaneWorkspaceStoppedPayload }
  | { kind: 'worktree_changes'; payload: WorktreeChangesReady }
  | { kind: 'workspace_artifacts'; payload: WorkspaceArtifactsChanged };

type DropCause = 'capacity' | 'expired' | 'failed' | 'retired' | 'wrapper' | 'yielded';
type ExpiryPhase = 'queue_expiry' | 'send_deadline';
type ExpirySample = {
  phase: ExpiryPhase;
  kind: SandboxNotification['kind'];
  queueWaitMs: number;
  sendDurationMs?: number;
};
type ExpiryTotals = {
  droppedCount: number;
  kindCounts: Partial<Record<SandboxNotification['kind'], number>>;
  maxQueueWaitMs: number;
  maxSendDurationMs?: number;
  maxActiveLanes: number;
};
type LossStats = {
  count: number;
  eventCount: number;
  bytes: number;
  age: number;
  attempts: number;
  sessionId?: string;
};
export type NotificationLoss = {
  cause: DropCause;
  droppedCount: number;
  /** Transcript events in the dropped batches, so a loss counts events, not only frames. */
  eventCount: number;
  /** Largest number of sends any one dropped batch reached. */
  attempts: number;
  droppedBytes: number;
  maxQueueAgeMs: number;
  /**
   * A send-deadline drop is ambiguous: the aborted RPC may have reached the
   * receiver. A queue drop was never sent, so remote loss is confirmed absent.
   */
  remote?: 'not_attempted' | 'ambiguous';
  sessionId?: string;
  expiry?: Partial<Record<ExpiryPhase, ExpiryTotals>>;
};
/** One transcript batch that expired and is being sent again inside its grace. */
export type NotificationRetry = {
  phase: ExpiryPhase;
  kind: SandboxNotification['kind'];
  attempt: number;
  queueWaitMs: number;
  sendDurationMs?: number;
  sessionId?: string;
};
type Entry = {
  sessionId: string;
  notification: SandboxNotification;
  bytes: number;
  count: number;
  eventCount: number;
  enqueuedAt: number;
  deadlineAt: number;
  attempts: number;
  graceRetried: boolean;
};
type Active = { entry: Entry; controller: AbortController; yielded: boolean; released: boolean };

const SAFE_SESSION = /^workspace_[a-f0-9-]{36}$/;

export function createSandboxNotificationDispatcher(options: {
  budgetMs: () => number;
  send: (
    sessionId: string,
    notification: SandboxNotification,
    deadlineAt: number,
    signal: AbortSignal
  ) => Promise<void>;
  waitUntil: (work: Promise<void>) => void;
  diagnostic: (loss: NotificationLoss) => void;
  retry: (retry: NotificationRetry) => void;
}) {
  const pending: Entry[] = [];
  const ready: string[] = [];
  const active = new Map<string, Active>();
  const losses = new Map<DropCause, NotificationLoss>();
  let bytes = 0;
  let pumpScheduled = false;
  let reportAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finishTimer: (() => void) | undefined;
  const size = (sessionId: string, notification: SandboxNotification) =>
    new TextEncoder().encode(JSON.stringify({ sessionId, ...notification })).byteLength;
  const add = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
  const graceUntil = (entry: Entry) => entry.enqueuedAt + SANDBOX_NOTIFICATION_GRACE_MS;
  const isCritical = (notification: SandboxNotification) =>
    notification.kind === 'route' || notification.kind === 'outcome';

  function recordLoss(
    cause: DropCause,
    dropped: LossStats,
    expiry?: ExpirySample,
    remote?: 'not_attempted' | 'ambiguous'
  ) {
    const previous = losses.get(cause);
    const loss: NotificationLoss = {
      cause,
      droppedCount: add(previous?.droppedCount ?? 0, dropped.count),
      eventCount: add(previous?.eventCount ?? 0, dropped.eventCount),
      attempts: Math.max(previous?.attempts ?? 0, dropped.attempts),
      droppedBytes: add(previous?.droppedBytes ?? 0, dropped.bytes),
      maxQueueAgeMs: Math.max(previous?.maxQueueAgeMs ?? 0, dropped.age),
      ...(dropped.sessionId !== undefined && SAFE_SESSION.test(dropped.sessionId)
        ? { sessionId: dropped.sessionId }
        : {}),
    };
    if (expiry !== undefined) {
      const { phase, kind, queueWaitMs, sendDurationMs } = expiry;
      const totals = previous?.expiry?.[phase];
      loss.remote = phase === 'send_deadline' ? 'ambiguous' : 'not_attempted';
      loss.expiry = {
        ...previous?.expiry,
        [phase]: {
          droppedCount: add(totals?.droppedCount ?? 0, dropped.count),
          kindCounts: {
            ...totals?.kindCounts,
            [kind]: add(totals?.kindCounts[kind] ?? 0, dropped.count),
          },
          maxQueueWaitMs: Math.max(totals?.maxQueueWaitMs ?? 0, queueWaitMs),
          ...(sendDurationMs === undefined
            ? {}
            : { maxSendDurationMs: Math.max(totals?.maxSendDurationMs ?? 0, sendDurationMs) }),
          maxActiveLanes: Math.max(totals?.maxActiveLanes ?? 0, active.size),
        },
      };
    }
    if (remote !== undefined)
      loss.remote =
        previous?.remote === 'ambiguous' || remote === 'ambiguous' ? 'ambiguous' : remote;
    losses.set(cause, loss);
    reportAt ??= Date.now() + options.budgetMs();
    arm();
  }

  function recordEntryLoss(
    cause: 'capacity' | 'expired' | 'failed' | 'retired' | 'yielded',
    entry: Entry,
    age: number,
    expiry?: ExpirySample,
    remote?: 'not_attempted' | 'ambiguous'
  ) {
    recordLoss(
      cause,
      {
        count: entry.count,
        eventCount: entry.eventCount,
        bytes: entry.bytes,
        age,
        attempts: entry.attempts,
        sessionId: entry.sessionId,
      },
      expiry,
      remote
    );
  }

  function recordRetry(
    phase: ExpiryPhase,
    entry: Entry,
    queueWaitMs: number,
    sendDurationMs?: number
  ) {
    options.retry({
      phase,
      kind: entry.notification.kind,
      attempt: entry.attempts,
      queueWaitMs: Math.max(0, queueWaitMs),
      ...(sendDurationMs === undefined ? {} : { sendDurationMs: Math.max(0, sendDurationMs) }),
      ...(SAFE_SESSION.test(entry.sessionId) ? { sessionId: entry.sessionId } : {}),
    });
  }

  function remove(index: number): Entry {
    const [entry] = pending.splice(index, 1);
    if (entry === undefined) throw new Error('Missing pending notification');
    bytes -= entry.bytes;
    if (!pending.some(item => item.sessionId === entry.sessionId)) {
      const lane = ready.indexOf(entry.sessionId);
      if (lane >= 0) ready.splice(lane, 1);
    }
    return entry;
  }

  function drop(index: number, cause: 'capacity' | 'expired' | 'retired' | 'yielded') {
    const entry = remove(index);
    const queueWaitMs = Math.max(0, Date.now() - entry.enqueuedAt);
    recordEntryLoss(
      cause,
      entry,
      queueWaitMs,
      cause === 'expired'
        ? { phase: 'queue_expiry', kind: entry.notification.kind, queueWaitMs }
        : undefined,
      // A batch that sent before may have reached the receiver even if it is
      // dropped from the queue now.
      cause === 'expired' || cause === 'yielded'
        ? entry.attempts > 0
          ? 'ambiguous'
          : 'not_attempted'
        : undefined
    );
  }

  /** A route or outcome notification waits for this session's lane. */
  function criticalQueued(sessionId: string): boolean {
    return pending.some(item => item.sessionId === sessionId && isCritical(item.notification));
  }

  /**
   * Re-admits an expired transcript batch inside its fixed total-age grace.
   * Route, outcome and other notifications keep their single attempt. Callers
   * check `criticalQueued` first, because grace yields to critical traffic.
   */
  function retryWithinGrace(entry: Entry, now: number): boolean {
    if (entry.notification.kind !== 'events') return false;
    const until = graceUntil(entry);
    if (now >= until) return false;
    entry.deadlineAt = Math.min(now + options.budgetMs(), until);
    entry.graceRetried = true;
    return true;
  }

  function expire() {
    const now = Date.now();
    for (let index = pending.length - 1; index >= 0; index--) {
      const entry = pending[index];
      if (entry === undefined || entry.deadlineAt > now) continue;
      if (entry.notification.kind === 'events') {
        if (criticalQueued(entry.sessionId)) {
          drop(index, 'yielded');
          continue;
        }
        if (retryWithinGrace(entry, now)) {
          recordRetry('queue_expiry', entry, now - entry.enqueuedAt);
          continue;
        }
      }
      drop(index, 'expired');
    }
  }

  function arm() {
    if (timer !== undefined || (pending.length === 0 && losses.size === 0)) return;
    const deadline = Math.min(reportAt ?? Infinity, ...pending.map(entry => entry.deadlineAt));
    const work = new Promise<void>(resolve => {
      finishTimer = resolve;
      timer = setTimeout(
        () => {
          timer = undefined;
          finishTimer = undefined;
          expire();
          if (reportAt !== undefined && reportAt <= Date.now()) {
            for (const loss of losses.values()) options.diagnostic(loss);
            losses.clear();
            reportAt = undefined;
          }
          schedulePump();
          resolve();
        },
        Math.max(0, deadline - Date.now())
      );
    });
    options.waitUntil(work);
  }

  /**
   * Route and outcome work is served first, then regular heads, and grace
   * retries only when no other lane is ready. Choosing by head keeps the order
   * inside each session unchanged.
   */
  function nextLane(): number {
    let regular = -1;
    let retried = -1;
    for (let index = 0; index < ready.length; index++) {
      const sessionId = ready[index];
      if (sessionId === undefined || active.has(sessionId)) continue;
      const head = pending.find(item => item.sessionId === sessionId);
      if (head !== undefined && isCritical(head.notification)) return index;
      if (head?.graceRetried === true) {
        if (retried < 0) retried = index;
      } else if (regular < 0) regular = index;
    }
    return regular >= 0 ? regular : retried;
  }

  function schedulePump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    options.waitUntil(
      Promise.resolve().then(() => {
        pumpScheduled = false;
        expire();
        while (active.size < SANDBOX_NOTIFICATION_LIMITS.activeLanes) {
          const laneIndex = nextLane();
          if (laneIndex < 0) break;
          const sessionId = ready[laneIndex];
          if (sessionId === undefined) break;
          ready.splice(laneIndex, 1);
          const index = pending.findIndex(entry => entry.sessionId === sessionId);
          const entry = remove(index);
          if (pending.some(item => item.sessionId === sessionId)) ready.push(sessionId);
          entry.attempts = add(entry.attempts, 1);
          bytes += entry.bytes;
          const controller = new AbortController();
          const running: Active = { entry, controller, yielded: false, released: false };
          active.set(sessionId, running);
          options.waitUntil(
            (async () => {
              const sendStartedAt = Date.now();
              let requeued = false;
              try {
                await options.send(
                  sessionId,
                  entry.notification,
                  entry.deadlineAt,
                  controller.signal
                );
              } catch {
                const now = Date.now();
                if (running.yielded) {
                  recordEntryLoss('yielded', entry, now - entry.enqueuedAt, undefined, 'ambiguous');
                } else if (!controller.signal.aborted) {
                  const expired = now >= entry.deadlineAt;
                  if (
                    expired &&
                    entry.notification.kind === 'events' &&
                    criticalQueued(sessionId)
                  ) {
                    recordEntryLoss(
                      'yielded',
                      entry,
                      now - entry.enqueuedAt,
                      undefined,
                      'ambiguous'
                    );
                  } else if (expired && retryWithinGrace(entry, now)) {
                    recordRetry(
                      'send_deadline',
                      entry,
                      sendStartedAt - entry.enqueuedAt,
                      now - sendStartedAt
                    );
                    const queued = pending.some(item => item.sessionId === sessionId);
                    const queuedAt = pending.findIndex(item => item.sessionId === sessionId);
                    if (queuedAt < 0) pending.push(entry);
                    else pending.splice(queuedAt, 0, entry);
                    if (!queued) ready.push(sessionId);
                    requeued = true;
                  } else {
                    recordEntryLoss(
                      expired ? 'expired' : 'failed',
                      entry,
                      now - entry.enqueuedAt,
                      expired
                        ? {
                            phase: 'send_deadline',
                            kind: entry.notification.kind,
                            queueWaitMs: Math.max(0, sendStartedAt - entry.enqueuedAt),
                            sendDurationMs: Math.max(0, now - sendStartedAt),
                          }
                        : undefined,
                      expired ? 'ambiguous' : undefined
                    );
                  }
                }
              } finally {
                if (!requeued && !running.released) bytes -= entry.bytes;
                active.delete(sessionId);
                schedulePump();
              }
            })()
          );
        }
        if (pending.length === 0 && losses.size === 0 && timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
          finishTimer?.();
          finishTimer = undefined;
        }
        arm();
      })
    );
  }

  /** Abort a grace retry and release its reservation now, so admission sees the free capacity. */
  function preempt(running: Active) {
    running.yielded = true;
    running.released = true;
    bytes -= running.entry.bytes;
    running.controller.abort();
  }

  /** Grace yields: drop queued retries and abort an in-flight retry for this session. */
  function yieldToCritical(sessionId: string) {
    for (let index = pending.length - 1; index >= 0; index--) {
      const entry = pending[index];
      if (entry?.sessionId === sessionId && entry.graceRetried) drop(index, 'yielded');
    }
    const running = active.get(sessionId);
    if (running?.entry.graceRetried === true && !running.yielded) preempt(running);
  }

  /**
   * Grace yields across sessions too: when a route or outcome cannot get a lane
   * because grace retries occupy them all, free one retry lane for critical
   * work. A critical session that already sends cannot use a freed lane, so it
   * does not cost an unrelated retry.
   */
  function freeRetryLane(sessionId: string) {
    if (active.has(sessionId)) return;
    const freeing = [...active.values()].filter(running => running.yielded).length;
    if (active.size - freeing < SANDBOX_NOTIFICATION_LIMITS.activeLanes) return;
    for (const running of active.values()) {
      if (running.entry.sessionId === sessionId || running.yielded) continue;
      if (!running.entry.graceRetried) continue;
      preempt(running);
      return;
    }
  }

  return {
    enqueue(sessionId: string, notification: SandboxNotification) {
      expire();
      if (isCritical(notification)) {
        yieldToCritical(sessionId);
        freeRetryLane(sessionId);
      }
      const now = Date.now();
      const deadlineAt = now + options.budgetMs();
      // Pin the delivery identity at admission, so it covers the immutable
      // payload of every attempt and its bytes are part of the byte budget.
      const queued: SandboxNotification =
        notification.kind === 'events'
          ? {
              kind: 'events',
              payload: {
                events: notification.payload.events.slice(),
                delivery: { id: crypto.randomUUID(), expiresAt: deadlineAt },
              },
            }
          : notification;
      const entry: Entry = {
        sessionId,
        notification: queued,
        bytes: size(sessionId, queued),
        count: 1,
        eventCount: notification.kind === 'events' ? notification.payload.events.length : 0,
        enqueuedAt: now,
        deadlineAt,
        attempts: 0,
        graceRetried: false,
      };
      if (entry.bytes > SANDBOX_NOTIFICATION_LIMITS.bytes) {
        recordEntryLoss('capacity', entry, 0);
        return;
      }
      const adjacent = pending.findLast(item => item.sessionId === sessionId);
      if (
        adjacent !== undefined &&
        adjacent.attempts === 0 &&
        !adjacent.graceRetried &&
        adjacent.notification.kind === 'events' &&
        notification.kind === 'events'
      ) {
        const combinedBytes =
          adjacent.bytes +
          entry.bytes -
          size(sessionId, {
            kind: 'events',
            payload: { events: [], delivery: adjacent.notification.payload.delivery },
          }) +
          1;
        if (bytes - adjacent.bytes + combinedBytes <= SANDBOX_NOTIFICATION_LIMITS.bytes) {
          bytes += combinedBytes - adjacent.bytes;
          adjacent.bytes = combinedBytes;
          adjacent.eventCount = add(adjacent.eventCount, notification.payload.events.length);
          for (const event of notification.payload.events)
            adjacent.notification.payload.events.push(event);
          adjacent.count = add(adjacent.count, 1);
          schedulePump();
          arm();
          return;
        }
      }
      while (
        pending.length + active.size >= SANDBOX_NOTIFICATION_LIMITS.count ||
        bytes + entry.bytes > SANDBOX_NOTIFICATION_LIMITS.bytes
      ) {
        const index = pending.findIndex(item => item.notification.kind === 'events');
        if (index < 0) {
          recordEntryLoss('capacity', entry, 0);
          return;
        }
        drop(index, 'capacity');
      }
      if (!pending.some(item => item.sessionId === sessionId)) ready.push(sessionId);
      pending.push(entry);
      bytes += entry.bytes;
      schedulePump();
      arm();
    },
    retire(sessionId: string) {
      for (let index = pending.length - 1; index >= 0; index--) {
        if (pending[index]?.sessionId === sessionId) drop(index, 'retired');
      }
      const running = active.get(sessionId);
      if (running !== undefined && !running.controller.signal.aborted) {
        running.controller.abort();
        recordEntryLoss('retired', running.entry, Date.now() - running.entry.enqueuedAt);
      }
      schedulePump();
    },
    wrapperDropped(count: number) {
      recordLoss('wrapper', {
        count,
        eventCount: 0,
        bytes: 0,
        age: 0,
        attempts: 0,
      });
    },
    snapshot() {
      return {
        pending: pending.length,
        retained: pending.length + active.size,
        bytes,
        active: active.size,
        lanes: ready.length,
        oldestAgeMs: Math.max(0, ...pending.map(entry => Date.now() - entry.enqueuedAt)),
        losses: structuredClone([...losses.values()]),
      };
    },
  };
}
