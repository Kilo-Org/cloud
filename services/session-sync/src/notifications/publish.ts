import { getSessionNotificationsDOStub } from '../dos/SessionNotificationsDO';
import type { Env } from '../env';
import type { SessionNotification } from './protocol';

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

type Coalescer = { entries: Map<string, CoalesceEntry> };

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
    coalescer = { entries: new Map() };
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
  queueMicrotask(() => {
    void flush(coalescer, entry);
  });
}

async function flush(coalescer: Coalescer, entry: CoalesceEntry): Promise<void> {
  entry.scheduled = false;
  if (entry.cancelled || coalescer.entries.get(entry.key) !== entry) return;
  if (entry.inFlight) return;
  const event = entry.latest;
  if (!event) {
    const waiters = entry.waiters.splice(0);
    if (coalescer.entries.get(entry.key) === entry) coalescer.entries.delete(entry.key);
    resolveAll(waiters);
    return;
  }
  entry.latest = undefined;
  entry.inFlight = true;
  const waiters = entry.waiters.splice(0);
  try {
    await deliver(entry.env, entry.userID, event);
  } finally {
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
