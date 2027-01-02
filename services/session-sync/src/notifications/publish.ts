import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import { MAX_NOTIFICATION_BATCH_EVENTS, type SessionNotification } from './protocol';

/** Bounds per-binding coalesced notification entries. */
export const MAX_COALESCE_KEYS = 256;
/** Stale coalescer entries are evicted after this interval. */
export const NOTIFICATION_COALESCE_TTL_MS = 30_000;

type Resolve = () => void;

type CoalesceEntry = {
  key: string;
  userID: string;
  env: Env;
  latest: SessionNotification | undefined;
  highest: SessionNotification | undefined;
  waiters: Resolve[];
  scheduled: boolean;
  inFlight: boolean;
  cancelled: boolean;
  expiresAt: number;
};

type BatchItem = { entry: CoalesceEntry; event: SessionNotification; waiters: Resolve[] };
type BatchGroup = { userID: string; env: Env; items: BatchItem[] };
type Coalescer = {
  entries: Map<string, CoalesceEntry>;
  scheduled: Set<CoalesceEntry>;
  flushQueued: boolean;
};

const coalescers = new WeakMap<object, Coalescer>();

function bindingOf(env: Pick<Env, 'SESSION_NOTIFICATIONS_DO'>): object | undefined {
  const binding: unknown = env.SESSION_NOTIFICATIONS_DO;
  return typeof binding === 'object' && binding !== null ? binding : undefined;
}

function coalescerFor(env: Pick<Env, 'SESSION_NOTIFICATIONS_DO'>): Coalescer | undefined {
  const binding = bindingOf(env);
  if (!binding) return undefined;
  let coalescer = coalescers.get(binding);
  if (!coalescer) {
    coalescer = { entries: new Map(), scheduled: new Set(), flushQueued: false };
    coalescers.set(binding, coalescer);
  }
  return coalescer;
}

function keyOf(userID: string, event: SessionNotification): string {
  return JSON.stringify([
    userID,
    event.session.tenant.type,
    event.session.tenant.id,
    event.session.sessionID,
  ]);
}

function compareEvents(a: SessionNotification, b: SessionNotification): number {
  if (a.session.revision !== b.session.revision) return a.session.revision - b.session.revision;
  // `position` resets to 0 when a hosted producer lease advances while `revision` survives, so it
  // is not comparable across updates. `changedAt` stays monotonic for later metadata snapshots.
  return a.changedAt - b.changedAt;
}

function resolveAll(waiters: Resolve[]): void {
  for (const resolve of waiters.splice(0)) resolve();
}

function logDeliveryFailure(type: SessionNotification['type'], error: unknown): void {
  console.error('Session sync notification delivery failed', {
    type,
    errorClass: error instanceof Error ? error.name : typeof error,
  });
}

async function deliver(env: Env, userID: string, event: SessionNotification): Promise<void> {
  try {
    await getSessionNotificationsDOStub(env, userID).publish({ userID, event });
  } catch (error) {
    logDeliveryFailure(event.type, error);
  }
}

function sweepExpired(coalescer: Coalescer, now: number): void {
  for (const [key, entry] of coalescer.entries) {
    if (entry.expiresAt > now) continue;
    coalescer.entries.delete(key);
    coalescer.scheduled.delete(entry);
    entry.cancelled = true;
    const pending = entry.latest;
    entry.latest = undefined;
    const waiters = entry.waiters.splice(0);
    if (pending) {
      void deliver(entry.env, entry.userID, pending).finally(() => resolveAll(waiters));
    } else {
      resolveAll(waiters);
    }
  }
}

function evictForCapacity(coalescer: Coalescer): void {
  while (coalescer.entries.size >= MAX_COALESCE_KEYS) {
    const oldest = coalescer.entries.keys().next().value;
    if (oldest === undefined) return;
    const entry = coalescer.entries.get(oldest);
    coalescer.entries.delete(oldest);
    if (!entry) continue;
    coalescer.scheduled.delete(entry);
    entry.cancelled = true;
    const pending = entry.latest;
    entry.latest = undefined;
    const waiters = entry.waiters.splice(0);
    if (pending) {
      void deliver(entry.env, entry.userID, pending).finally(() => resolveAll(waiters));
    } else {
      resolveAll(waiters);
    }
  }
}

function scheduleFlush(coalescer: Coalescer, entry: CoalesceEntry): void {
  if (entry.scheduled || entry.cancelled) return;
  entry.scheduled = true;
  coalescer.scheduled.add(entry);
  if (coalescer.flushQueued) return;
  coalescer.flushQueued = true;
  queueMicrotask(() => {
    coalescer.flushQueued = false;
    flushScheduled(coalescer);
  });
}

function finishEntry(coalescer: Coalescer, entry: CoalesceEntry, waiters: Resolve[]): void {
  entry.inFlight = false;
  resolveAll(waiters);
  if (!entry.cancelled && coalescer.entries.get(entry.key) === entry) {
    if (entry.latest) {
      entry.expiresAt = Math.max(entry.expiresAt, Date.now() + NOTIFICATION_COALESCE_TTL_MS);
      scheduleFlush(coalescer, entry);
    } else {
      const remaining = entry.waiters.splice(0);
      coalescer.entries.delete(entry.key);
      resolveAll(remaining);
    }
  }
}

async function deliverGroup(coalescer: Coalescer, group: BatchGroup): Promise<void> {
  let stub: ReturnType<typeof getSessionNotificationsDOStub>;
  try {
    stub = getSessionNotificationsDOStub(group.env, group.userID);
  } catch (error) {
    for (const item of group.items) logDeliveryFailure(item.event.type, error);
    for (const item of group.items) finishEntry(coalescer, item.entry, item.waiters);
    return;
  }
  for (let offset = 0; offset < group.items.length; offset += MAX_NOTIFICATION_BATCH_EVENTS) {
    const chunk = group.items.slice(offset, offset + MAX_NOTIFICATION_BATCH_EVENTS);
    try {
      const [only] = chunk;
      if (chunk.length === 1 && only) {
        await stub.publish({ userID: group.userID, event: only.event });
      } else {
        await stub.publishBatch({
          userID: group.userID,
          events: chunk.map(item => item.event),
        });
      }
    } catch (error) {
      for (const item of chunk) logDeliveryFailure(item.event.type, error);
    }
    for (const item of chunk) finishEntry(coalescer, item.entry, item.waiters);
  }
}

function flushScheduled(coalescer: Coalescer): void {
  const entries = [...coalescer.scheduled];
  coalescer.scheduled.clear();
  const groups = new Map<string, BatchGroup>();
  for (const entry of entries) {
    entry.scheduled = false;
    if (entry.cancelled || coalescer.entries.get(entry.key) !== entry) continue;
    if (entry.inFlight) continue;
    const event = entry.latest;
    if (!event) {
      const waiters = entry.waiters.splice(0);
      if (coalescer.entries.get(entry.key) === entry) coalescer.entries.delete(entry.key);
      resolveAll(waiters);
      continue;
    }
    entry.latest = undefined;
    entry.inFlight = true;
    const waiters = entry.waiters.splice(0);
    let group = groups.get(entry.userID);
    if (!group) {
      group = { userID: entry.userID, env: entry.env, items: [] };
      groups.set(entry.userID, group);
    }
    group.items.push({ entry, event, waiters });
  }
  for (const group of groups.values()) {
    void deliverGroup(coalescer, group);
  }
}

export async function publishNotification(
  env: Env,
  userID: string,
  event: SessionNotification
): Promise<void> {
  if (event.type === 'session.updated') {
    const coalescer = coalescerFor(env);
    if (coalescer) {
      const now = Date.now();
      sweepExpired(coalescer, now);
      const key = keyOf(userID, event);
      let entry = coalescer.entries.get(key);
      if (!entry) {
        evictForCapacity(coalescer);
        const { promise, resolve } = Promise.withResolvers<void>();
        entry = {
          key,
          userID,
          env,
          latest: event,
          highest: event,
          waiters: [resolve],
          scheduled: false,
          inFlight: false,
          cancelled: false,
          expiresAt: now + NOTIFICATION_COALESCE_TTL_MS,
        };
        coalescer.entries.set(key, entry);
        scheduleFlush(coalescer, entry);
        return promise;
      }
      entry.env = env;
      entry.expiresAt = now + NOTIFICATION_COALESCE_TTL_MS;
      const { promise, resolve } = Promise.withResolvers<void>();
      entry.waiters.push(resolve);
      if (!entry.highest || compareEvents(event, entry.highest) >= 0) {
        entry.latest = event;
        entry.highest = event;
      }
      if (!entry.inFlight) scheduleFlush(coalescer, entry);
      return promise;
    }
  }

  if (event.type === 'session.deleted') {
    const coalescer = coalescerFor(env);
    if (coalescer) {
      const key = keyOf(userID, event);
      const entry = coalescer.entries.get(key);
      if (entry) {
        coalescer.entries.delete(key);
        coalescer.scheduled.delete(entry);
        entry.cancelled = true;
        entry.latest = undefined;
        resolveAll(entry.waiters);
      }
    }
  }

  await deliver(env, userID, event);
}

export function notificationCoalesceCount(env: Pick<Env, 'SESSION_NOTIFICATIONS_DO'>): number {
  return coalescers.get(bindingOf(env) ?? {})?.entries.size ?? 0;
}
