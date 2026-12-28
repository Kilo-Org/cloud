import {
  CONTROL_PLANE_MAX_BATCH_EVENTS,
  type ControlPlaneEventsNotification,
  type ControlPlaneRouteNotification,
  type ControlPlaneWrapperOutcome,
  type ControlPlaneWorkspaceStoppedPayload,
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
  emptyBytes: number;
  count: number;
  eventCount: number;
  enqueuedAt: number;
  deadlineAt: number;
  attempts: number;
  graceRetried: boolean;
  active: boolean;
  inEventsList: boolean;
  session: SessionQueue | null;
  prev: Entry | null;
  next: Entry | null;
  evictPrev: Entry | null;
  evictNext: Entry | null;
  heapIndex: number;
};
type Active = { entry: Entry; controller: AbortController; yielded: boolean; released: boolean };
type ReadyTier = 0 | 1 | 2 | -1;
type SessionQueue = {
  id: string;
  head: Entry | null;
  tail: Entry | null;
  size: number;
  criticalCount: number;
  readyTier: ReadyTier;
  readyPrev: SessionQueue | null;
  readyNext: SessionQueue | null;
};
type ReadyList = { head: SessionQueue | null; tail: SessionQueue | null };

const SAFE_SESSION = /^workspace_[a-f0-9-]{36}$/;

const JSON_KEY_SESSION_ID = jsonStringBytes('sessionId');
const JSON_KEY_KIND = jsonStringBytes('kind');
const JSON_KEY_PAYLOAD = jsonStringBytes('payload');
const JSON_KEY_EVENTS = jsonStringBytes('events');
const JSON_KEY_DELIVERY = jsonStringBytes('delivery');
const JSON_KEY_ID = jsonStringBytes('id');
const JSON_KEY_EXPIRES_AT = jsonStringBytes('expiresAt');

function jsonStringBytes(value: string): number {
  let bytes = 2;
  const length = value.length;
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < length) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index++;
          continue;
        }
      }
      bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonNumberBytes(value: number): number {
  if (!Number.isFinite(value)) return 4;
  return String(value).length;
}

function isArrayValue(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function jsonValueBytes(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === 'string') return jsonStringBytes(value);
  if (typeof value === 'number') return jsonNumberBytes(value);
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (typeof value !== 'object') return 4;
  if (isArrayValue(value)) {
    let bytes = 2;
    const length = value.length;
    for (let index = 0; index < length; index++) {
      if (index > 0) bytes += 1;
      bytes += jsonValueBytes(value[index]);
    }
    return bytes;
  }
  return jsonObjectBytes(value as Record<string, unknown>);
}

function jsonObjectBytes(value: Record<string, unknown>): number {
  let bytes = 2;
  let properties = 0;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const item = value[key];
    const type = typeof item;
    if (item === undefined || type === 'function' || type === 'symbol') continue;
    if (properties > 0) bytes += 1;
    bytes += jsonStringBytes(key) + 1 + jsonValueBytes(item);
    properties++;
  }
  return bytes;
}

function queuedNotificationBytes(sessionId: string, notification: SandboxNotification): number {
  const record = notification as unknown as Record<string, unknown>;
  let bytes = 2;
  let properties = 0;
  const sessionValue: unknown = Object.prototype.hasOwnProperty.call(record, 'sessionId')
    ? record.sessionId
    : sessionId;
  const sessionType = typeof sessionValue;
  if (sessionValue !== undefined && sessionType !== 'function' && sessionType !== 'symbol') {
    bytes += JSON_KEY_SESSION_ID + 1 + jsonValueBytes(sessionValue);
    properties++;
  }
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || key === 'sessionId') continue;
    const item = record[key];
    const type = typeof item;
    if (item === undefined || type === 'function' || type === 'symbol') continue;
    if (properties > 0) bytes += 1;
    bytes += jsonStringBytes(key) + 1 + jsonValueBytes(item);
    properties++;
  }
  return bytes;
}

function eventsEnvelopeBytes(sessionId: string, delivery: { id: string; expiresAt: number }) {
  return (
    2 + // top-level object
    JSON_KEY_SESSION_ID +
    1 +
    jsonStringBytes(sessionId) +
    1 + // ,
    JSON_KEY_KIND +
    1 +
    jsonStringBytes('events') +
    1 + // ,
    JSON_KEY_PAYLOAD +
    1 +
    2 + // payload object
    JSON_KEY_EVENTS +
    1 +
    2 + // empty events array
    1 + // ,
    JSON_KEY_DELIVERY +
    1 +
    2 + // delivery object
    JSON_KEY_ID +
    1 +
    jsonStringBytes(delivery.id) +
    1 + // ,
    JSON_KEY_EXPIRES_AT +
    1 +
    jsonNumberBytes(delivery.expiresAt)
  );
}

function eventsContentBytes(events: readonly unknown[]): number {
  let bytes = 0;
  const length = events.length;
  for (let index = 0; index < length; index++) {
    if (index > 0) bytes += 1;
    bytes += jsonValueBytes(events[index]);
  }
  return bytes;
}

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
  const sessions = new Map<string, SessionQueue>();
  const readyLists: [ReadyList, ReadyList, ReadyList] = [
    { head: null, tail: null },
    { head: null, tail: null },
    { head: null, tail: null },
  ];
  const heap: Entry[] = [];
  const active = new Map<string, Active>();
  const losses = new Map<DropCause, NotificationLoss>();
  let eventHead: Entry | null = null;
  let eventTail: Entry | null = null;
  let pendingCount = 0;
  let readyCount = 0;
  let bytes = 0;
  let pumpScheduled = false;
  let expiring = false;
  let reportAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finishTimer: (() => void) | undefined;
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

  function ensureSession(sessionId: string): SessionQueue {
    const existing = sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const session: SessionQueue = {
      id: sessionId,
      head: null,
      tail: null,
      size: 0,
      criticalCount: 0,
      readyTier: -1,
      readyPrev: null,
      readyNext: null,
    };
    sessions.set(sessionId, session);
    return session;
  }

  function addReadyTail(session: SessionQueue, tier: 0 | 1 | 2) {
    const list = readyLists[tier];
    session.readyTier = tier;
    session.readyPrev = list.tail;
    session.readyNext = null;
    if (list.tail !== null) list.tail.readyNext = session;
    else list.head = session;
    list.tail = session;
    readyCount++;
  }

  function removeReady(session: SessionQueue) {
    const tier = session.readyTier;
    if (tier === -1) return;
    const list = readyLists[tier];
    if (session.readyPrev !== null) session.readyPrev.readyNext = session.readyNext;
    else list.head = session.readyNext;
    if (session.readyNext !== null) session.readyNext.readyPrev = session.readyPrev;
    else list.tail = session.readyPrev;
    session.readyTier = -1;
    session.readyPrev = null;
    session.readyNext = null;
    readyCount--;
  }

  function cleanupSession(session: SessionQueue) {
    if (session.size === 0 && session.readyTier < 0 && !active.has(session.id)) {
      if (sessions.get(session.id) === session) sessions.delete(session.id);
    }
  }

  function syncSession(session: SessionQueue) {
    if (session.size === 0) {
      removeReady(session);
      cleanupSession(session);
      return;
    }
    const head = session.head;
    if (head === null) return;
    let tier: 0 | 1 | 2 = 1;
    if (isCritical(head.notification)) tier = 0;
    else if (head.graceRetried) tier = 2;
    if (session.readyTier === tier) return;
    removeReady(session);
    addReadyTail(session, tier);
  }

  function heapSwap(left: number, right: number) {
    const a = heap[left];
    const b = heap[right];
    if (a === undefined || b === undefined) return;
    heap[left] = b;
    heap[right] = a;
    a.heapIndex = right;
    b.heapIndex = left;
  }

  function heapUp(start: number) {
    let index = start;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const current = heap[index];
      const above = heap[parent];
      if (current === undefined || above === undefined || above.deadlineAt <= current.deadlineAt)
        break;
      heapSwap(parent, index);
      index = parent;
    }
  }

  function heapDown(start: number) {
    let index = start;
    const length = heap.length;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= length) break;
      const right = left + 1;
      let smallest = left;
      const leftEntry = heap[left];
      const rightEntry = right < length ? heap[right] : undefined;
      if (
        rightEntry !== undefined &&
        leftEntry !== undefined &&
        rightEntry.deadlineAt < leftEntry.deadlineAt
      )
        smallest = right;
      const current = heap[index];
      const candidate = heap[smallest];
      if (
        current === undefined ||
        candidate === undefined ||
        current.deadlineAt <= candidate.deadlineAt
      )
        break;
      heapSwap(index, smallest);
      index = smallest;
    }
  }

  function heapPush(entry: Entry) {
    entry.heapIndex = heap.length;
    heap.push(entry);
    heapUp(heap.length - 1);
  }

  function heapPop(): Entry | undefined {
    const length = heap.length;
    if (length === 0) return undefined;
    const top = heap[0];
    const last = heap.pop();
    if (top === undefined) return undefined;
    top.heapIndex = -1;
    if (length > 1 && last !== undefined) {
      heap[0] = last;
      last.heapIndex = 0;
      heapDown(0);
    }
    return top;
  }

  function heapRemove(entry: Entry) {
    const index = entry.heapIndex;
    if (index < 0) return;
    const lastIndex = heap.length - 1;
    const last = heap.pop();
    entry.heapIndex = -1;
    if (index === lastIndex || last === undefined) return;
    heap[index] = last;
    last.heapIndex = index;
    const parent = (index - 1) >> 1;
    const parentEntry = index > 0 ? heap[parent] : undefined;
    if (parentEntry !== undefined && last.deadlineAt < parentEntry.deadlineAt) heapUp(index);
    else heapDown(index);
  }

  function addEventEntry(entry: Entry) {
    if (entry.inEventsList) return;
    entry.inEventsList = true;
    entry.evictPrev = eventTail;
    entry.evictNext = null;
    if (eventTail !== null) eventTail.evictNext = entry;
    else eventHead = entry;
    eventTail = entry;
  }

  function removeEventEntry(entry: Entry) {
    if (!entry.inEventsList) return;
    entry.inEventsList = false;
    if (entry.evictPrev !== null) entry.evictPrev.evictNext = entry.evictNext;
    else eventHead = entry.evictNext;
    if (entry.evictNext !== null) entry.evictNext.evictPrev = entry.evictPrev;
    else eventTail = entry.evictPrev;
    entry.evictPrev = null;
    entry.evictNext = null;
  }

  function oldestPendingEvent(): Entry | null {
    let entry = eventHead;
    while (entry !== null && entry.active) entry = entry.evictNext;
    return entry;
  }

  function insertPendingTail(session: SessionQueue, entry: Entry) {
    entry.session = session;
    entry.prev = session.tail;
    entry.next = null;
    if (session.tail !== null) session.tail.next = entry;
    else session.head = entry;
    session.tail = entry;
    session.size++;
    if (isCritical(entry.notification)) session.criticalCount++;
    if (entry.notification.kind === 'events') addEventEntry(entry);
    pendingCount++;
    heapPush(entry);
    syncSession(session);
  }

  function insertPendingHead(session: SessionQueue, entry: Entry) {
    entry.session = session;
    entry.prev = null;
    entry.next = session.head;
    if (session.head !== null) session.head.prev = entry;
    else session.tail = entry;
    session.head = entry;
    session.size++;
    if (isCritical(entry.notification)) session.criticalCount++;
    if (entry.notification.kind === 'events') addEventEntry(entry);
    pendingCount++;
    heapPush(entry);
    syncSession(session);
  }

  function detachPending(entry: Entry, keepEvent: boolean) {
    const session = entry.session;
    if (session === null) throw new Error('Missing pending notification');
    if (entry.prev !== null) entry.prev.next = entry.next;
    else session.head = entry.next;
    if (entry.next !== null) entry.next.prev = entry.prev;
    else session.tail = entry.prev;
    entry.prev = null;
    entry.next = null;
    entry.session = null;
    session.size--;
    if (isCritical(entry.notification)) session.criticalCount--;
    if (!keepEvent) removeEventEntry(entry);
    heapRemove(entry);
    pendingCount--;
    syncSession(session);
  }

  function dropEntry(entry: Entry, cause: 'capacity' | 'expired' | 'retired' | 'yielded') {
    detachPending(entry, false);
    bytes -= entry.bytes;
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
    return (sessions.get(sessionId)?.criticalCount ?? 0) > 0;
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
    const root = heap[0];
    if (root === undefined || root.deadlineAt > now) return;
    expiring = true;
    try {
      const expiredEvents: Entry[] = [];
      for (;;) {
        const top = heap[0];
        if (top === undefined || top.deadlineAt > now) break;
        heapPop();
        if (top.notification.kind === 'events') expiredEvents.push(top);
        else dropEntry(top, 'expired');
      }
      for (const entry of expiredEvents) {
        if (criticalQueued(entry.sessionId)) {
          dropEntry(entry, 'yielded');
          continue;
        }
        if (retryWithinGrace(entry, now)) {
          recordRetry('queue_expiry', entry, now - entry.enqueuedAt);
          heapPush(entry);
          const session = entry.session;
          if (session !== null) syncSession(session);
          continue;
        }
        dropEntry(entry, 'expired');
      }
    } finally {
      expiring = false;
    }
  }

  function arm() {
    if (expiring || timer !== undefined || (pendingCount === 0 && losses.size === 0)) return;
    const root = heap[0];
    const pendingDeadline = root !== undefined ? root.deadlineAt : Infinity;
    const deadline = Math.min(reportAt ?? Infinity, pendingDeadline);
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
  function pickLane(): SessionQueue | null {
    for (let tier = 0; tier < readyLists.length; tier++) {
      const list = readyLists[tier];
      let session = list.head;
      while (session !== null && active.has(session.id)) session = session.readyNext;
      if (session !== null) return session;
    }
    return null;
  }

  function schedulePump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    options.waitUntil(
      Promise.resolve().then(() => {
        pumpScheduled = false;
        expire();
        while (active.size < SANDBOX_NOTIFICATION_LIMITS.activeLanes) {
          const session = pickLane();
          if (session === null) break;
          const sessionId = session.id;
          const entry = session.head;
          if (entry === null) {
            removeReady(session);
            syncSession(session);
            continue;
          }
          removeReady(session);
          detachPending(entry, true);
          entry.active = true;
          entry.attempts = add(entry.attempts, 1);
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
                    entry.active = false;
                    insertPendingHead(ensureSession(sessionId), entry);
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
                if (!requeued) {
                  entry.active = false;
                  removeEventEntry(entry);
                }
                active.delete(sessionId);
                const pendingSession = sessions.get(sessionId);
                if (pendingSession !== undefined) cleanupSession(pendingSession);
                schedulePump();
              }
            })()
          );
        }
        if (pendingCount === 0 && losses.size === 0 && timer !== undefined) {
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
    const session = sessions.get(sessionId);
    if (session !== undefined) {
      let entry = session.head;
      while (entry !== null) {
        const next = entry.next;
        if (entry.graceRetried) dropEntry(entry, 'yielded');
        entry = next;
      }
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
    let freeing = 0;
    for (const running of active.values()) if (running.yielded) freeing++;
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
      let queued: SandboxNotification;
      let entryBytes: number;
      let emptyBytes = 0;
      if (notification.kind === 'events') {
        const events = notification.payload.events.slice();
        const delivery = { id: crypto.randomUUID(), expiresAt: deadlineAt };
        queued = { kind: 'events', payload: { events, delivery } };
        emptyBytes = eventsEnvelopeBytes(sessionId, delivery);
        entryBytes = emptyBytes + eventsContentBytes(events);
      } else {
        queued = notification;
        entryBytes = queuedNotificationBytes(sessionId, queued);
      }
      const entry: Entry = {
        sessionId,
        notification: queued,
        bytes: entryBytes,
        emptyBytes,
        count: 1,
        eventCount: notification.kind === 'events' ? notification.payload.events.length : 0,
        enqueuedAt: now,
        deadlineAt,
        attempts: 0,
        graceRetried: false,
        active: false,
        inEventsList: false,
        session: null,
        prev: null,
        next: null,
        evictPrev: null,
        evictNext: null,
        heapIndex: -1,
      };
      if (entry.bytes > SANDBOX_NOTIFICATION_LIMITS.bytes) {
        recordEntryLoss('capacity', entry, 0);
        return;
      }
      const adjacent = sessions.get(sessionId)?.tail ?? null;
      if (
        adjacent !== null &&
        adjacent.attempts === 0 &&
        !adjacent.graceRetried &&
        adjacent.notification.kind === 'events' &&
        notification.kind === 'events' &&
        adjacent.eventCount + entry.eventCount <= CONTROL_PLANE_MAX_BATCH_EVENTS
      ) {
        const combinedBytes = adjacent.bytes + (entry.bytes - entry.emptyBytes) + 1;
        if (bytes - adjacent.bytes + combinedBytes <= SANDBOX_NOTIFICATION_LIMITS.bytes) {
          bytes += combinedBytes - adjacent.bytes;
          adjacent.bytes = combinedBytes;
          adjacent.eventCount = add(adjacent.eventCount, notification.payload.events.length);
          const adjacentEvents = adjacent.notification.payload.events;
          for (const item of notification.payload.events) adjacentEvents.push(item);
          adjacent.count = add(adjacent.count, 1);
          schedulePump();
          arm();
          return;
        }
      }
      while (
        pendingCount + active.size >= SANDBOX_NOTIFICATION_LIMITS.count ||
        bytes + entry.bytes > SANDBOX_NOTIFICATION_LIMITS.bytes
      ) {
        const victim = oldestPendingEvent();
        if (victim === null) {
          recordEntryLoss('capacity', entry, 0);
          return;
        }
        dropEntry(victim, 'capacity');
      }
      const session = ensureSession(sessionId);
      insertPendingTail(session, entry);
      bytes += entry.bytes;
      schedulePump();
      arm();
    },
    retire(sessionId: string) {
      const session = sessions.get(sessionId);
      if (session !== undefined) {
        let entry = session.head;
        while (entry !== null) {
          const next = entry.next;
          dropEntry(entry, 'retired');
          entry = next;
        }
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
      let oldestAgeMs = 0;
      const now = Date.now();
      for (const session of sessions.values()) {
        const head = session.head;
        if (head === null) continue;
        const age = now - head.enqueuedAt;
        if (age > oldestAgeMs) oldestAgeMs = age;
      }
      const lossList: NotificationLoss[] = [];
      for (const loss of losses.values()) lossList.push(loss);
      return {
        pending: pendingCount,
        retained: pendingCount + active.size,
        bytes,
        active: active.size,
        lanes: readyCount,
        oldestAgeMs,
        losses: structuredClone(lossList),
      };
    },
  };
}
