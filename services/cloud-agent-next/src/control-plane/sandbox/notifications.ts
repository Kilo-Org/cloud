import type {
  ControlPlaneEventsNotification,
  ControlPlaneOutcome,
  ControlPlaneRouteNotification,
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
  | { kind: 'outcome'; payload: ControlPlaneOutcome }
  | { kind: 'workspace_stopped'; payload: ControlPlaneWorkspaceStoppedPayload }
  | { kind: 'worktree_changes'; payload: WorktreeChangesReady }
  | { kind: 'workspace_artifacts'; payload: WorkspaceArtifactsChanged };

type DropCause = 'capacity' | 'expired' | 'failed' | 'retired' | 'wrapper';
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
  sessionId?: string;
  expiry?: Partial<Record<ExpiryPhase, ExpiryTotals>>;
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
};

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
}) {
  const pending: Entry[] = [];
  const ready: string[] = [];
  const active = new Map<string, { entry: Entry; controller: AbortController }>();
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

  function recordLoss(cause: DropCause, dropped: LossStats, expiry?: ExpirySample) {
    const previous = losses.get(cause);
    const loss: NotificationLoss = {
      cause,
      droppedCount: add(previous?.droppedCount ?? 0, dropped.count),
      eventCount: add(previous?.eventCount ?? 0, dropped.eventCount),
      attempts: Math.max(previous?.attempts ?? 0, dropped.attempts),
      droppedBytes: add(previous?.droppedBytes ?? 0, dropped.bytes),
      maxQueueAgeMs: Math.max(previous?.maxQueueAgeMs ?? 0, dropped.age),
      ...(dropped.sessionId !== undefined && /^workspace_[a-f0-9-]{36}$/.test(dropped.sessionId)
        ? { sessionId: dropped.sessionId }
        : {}),
    };
    if (expiry !== undefined) {
      const { phase, kind, queueWaitMs, sendDurationMs } = expiry;
      const totals = previous?.expiry?.[phase];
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
    losses.set(cause, loss);
    reportAt ??= Date.now() + options.budgetMs();
    arm();
  }

  function recordEntryLoss(
    cause: 'capacity' | 'expired' | 'failed' | 'retired',
    entry: Entry,
    age: number,
    expiry?: ExpirySample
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
      expiry
    );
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

  function drop(index: number, cause: 'capacity' | 'expired' | 'retired') {
    const entry = remove(index);
    const queueWaitMs = Math.max(0, Date.now() - entry.enqueuedAt);
    recordEntryLoss(
      cause,
      entry,
      queueWaitMs,
      cause === 'expired'
        ? { phase: 'queue_expiry', kind: entry.notification.kind, queueWaitMs }
        : undefined
    );
  }

  /**
   * Re-admits an expired transcript batch inside its fixed total-age grace.
   * Route, outcome and other notifications keep their single attempt.
   */
  function retryWithinGrace(entry: Entry, now: number): boolean {
    if (entry.notification.kind !== 'events') return false;
    const until = graceUntil(entry);
    if (now >= until) return false;
    entry.deadlineAt = Math.min(now + options.budgetMs(), until);
    return true;
  }

  function expire() {
    const now = Date.now();
    for (let index = pending.length - 1; index >= 0; index--) {
      const entry = pending[index];
      if (entry === undefined || entry.deadlineAt > now) continue;
      if (retryWithinGrace(entry, now)) continue;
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

  function schedulePump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    options.waitUntil(
      Promise.resolve().then(() => {
        pumpScheduled = false;
        expire();
        while (active.size < SANDBOX_NOTIFICATION_LIMITS.activeLanes) {
          const laneIndex = ready.findIndex(sessionId => !active.has(sessionId));
          if (laneIndex < 0) break;
          const sessionId = ready[laneIndex];
          if (sessionId === undefined) break;
          ready.splice(laneIndex, 1);
          const index = pending.findIndex(entry => entry.sessionId === sessionId);
          const entry = remove(index);
          if (pending.some(item => item.sessionId === sessionId)) ready.push(sessionId);
          if (
            entry.notification.kind === 'events' &&
            entry.notification.payload.delivery === undefined
          ) {
            entry.notification = {
              kind: 'events',
              payload: {
                events: entry.notification.payload.events,
                delivery: { id: crypto.randomUUID(), expiresAt: entry.deadlineAt },
              },
            };
            entry.bytes = size(sessionId, entry.notification);
          }
          entry.attempts = add(entry.attempts, 1);
          bytes += entry.bytes;
          const controller = new AbortController();
          active.set(sessionId, { entry, controller });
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
                if (!controller.signal.aborted) {
                  const now = Date.now();
                  const expired = now >= entry.deadlineAt;
                  if (expired && retryWithinGrace(entry, now)) {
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
                        : undefined
                    );
                  }
                }
              } finally {
                if (!requeued) bytes -= entry.bytes;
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

  return {
    enqueue(sessionId: string, notification: SandboxNotification) {
      expire();
      const now = Date.now();
      const entry: Entry = {
        sessionId,
        notification,
        bytes: size(sessionId, notification),
        count: 1,
        eventCount: notification.kind === 'events' ? notification.payload.events.length : 0,
        enqueuedAt: now,
        deadlineAt: now + options.budgetMs(),
        attempts: 0,
      };
      if (entry.bytes > SANDBOX_NOTIFICATION_LIMITS.bytes) {
        recordEntryLoss('capacity', entry, 0);
        return;
      }
      const adjacent = pending.findLast(item => item.sessionId === sessionId);
      const combinedBytes =
        adjacent === undefined
          ? 0
          : adjacent.bytes +
            entry.bytes -
            size(sessionId, { kind: 'events', payload: { events: [] } }) +
            1;
      if (
        adjacent?.notification.kind === 'events' &&
        adjacent.notification.payload.delivery === undefined &&
        notification.kind === 'events' &&
        bytes - adjacent.bytes + combinedBytes <= SANDBOX_NOTIFICATION_LIMITS.bytes
      ) {
        bytes += combinedBytes - adjacent.bytes;
        adjacent.bytes = combinedBytes;
        adjacent.eventCount = add(adjacent.eventCount, notification.payload.events.length);
        for (const event of notification.payload.events)
          adjacent.notification.payload.events.push(event);
        adjacent.count = add(adjacent.count, 1);
      } else {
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
        if (notification.kind === 'events') {
          entry.notification = {
            kind: 'events',
            payload: { events: notification.payload.events.slice() },
          };
        }
        pending.push(entry);
        bytes += entry.bytes;
      }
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
