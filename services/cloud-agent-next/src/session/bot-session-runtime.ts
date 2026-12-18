import { TRPCError } from '@trpc/server';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import {
  botLeaseSchema,
  botReservationSchema,
  requestBotRuntime,
  revokeBotRuntime,
  sameBotGrant,
  type BotGrantBinding,
  type BotLease,
  type BotReservation,
} from '../bot-work-grant.js';
import type { Env } from '../types.js';
import { sessionDoName } from '../session-identity.js';

export const BOT_LAUNCH_CONSUMED_KEY = 'bot_launch_consumed';
const RESERVATION = 'bot_runtime_reservation';
const LEASE = 'bot_runtime_lease';
const STOP = 'bot_runtime_stop';
const LOCAL_STOP = 'bot_local_stop';
const RENEWAL_WINDOW_SECONDS = 60;
const CACHE_TTL_MS = 60_000;

type BotRuntimeSnapshot = {
  fetchedAt: number;
  hasReservation: boolean;
  reservation: BotReservation | null;
  lease: BotLease | null;
  stopped: boolean;
};

export function createBotSessionRuntime(ctx: DurableObjectState, env: Env, sessionId: string) {
  let pendingRenewal: Promise<string> | undefined;
  let cache: BotRuntimeSnapshot | undefined;
  let cacheVersion = 0;
  let hydration: { version: number; promise: Promise<BotRuntimeSnapshot> } | undefined;

  function updateCache(update: (state: BotRuntimeSnapshot) => BotRuntimeSnapshot): void {
    cacheVersion++;
    if (cache === undefined) return;
    cache = update(cache);
  }

  function invalidate(): void {
    cacheVersion++;
    cache = undefined;
    hydration = undefined;
  }

  function setReservation(reservation: BotReservation): void {
    updateCache(state => ({ ...state, hasReservation: true, reservation }));
  }

  function setLease(lease: BotLease | null): void {
    updateCache(state => ({ ...state, lease }));
  }

  function seedCacheIfVersion(
    reservation: BotReservation,
    lease: BotLease,
    expectedVersion: number
  ): void {
    if (cache !== undefined || cacheVersion !== expectedVersion) return;
    cacheVersion++;
    cache = {
      fetchedAt: Date.now(),
      hasReservation: true,
      reservation,
      lease,
      stopped: false,
    };
  }

  function markStopped(): void {
    updateCache(state => ({ ...state, stopped: true }));
  }

  async function putCached(key: string, value: unknown, apply: () => void): Promise<void> {
    try {
      await ctx.storage.put(key, value);
    } catch (error) {
      invalidate();
      throw error;
    }
    apply();
  }

  async function deleteCached(key: string, apply: () => void): Promise<void> {
    try {
      await ctx.storage.delete(key);
    } catch (error) {
      invalidate();
      throw error;
    }
    apply();
  }

  async function hydrate(): Promise<BotRuntimeSnapshot> {
    const [reservation, lease, stop] = await Promise.all([
      ctx.storage.get<unknown>(RESERVATION),
      ctx.storage.get<unknown>(LEASE),
      ctx.storage.get(STOP),
    ]);
    let parsedReservation: BotReservation | null = null;
    if (reservation !== undefined) {
      const parsed = botReservationSchema.safeParse(reservation);
      if (parsed.success) parsedReservation = parsed.data;
    }
    let parsedLease: BotLease | null = null;
    if (lease !== undefined) {
      const parsed = botLeaseSchema.safeParse(lease);
      if (parsed.success) parsedLease = parsed.data;
    }
    return {
      fetchedAt: Date.now(),
      hasReservation: reservation !== undefined,
      reservation: parsedReservation,
      lease: parsedLease,
      stopped: stop !== undefined,
    };
  }

  async function loadSnapshot(): Promise<BotRuntimeSnapshot> {
    for (;;) {
      if (cache !== undefined) {
        if (Date.now() - cache.fetchedAt < CACHE_TTL_MS) return cache;
        cache = undefined;
        cacheVersion++;
      }
      let active = hydration;
      if (active === undefined) {
        const version = cacheVersion;
        active = {
          version,
          promise: hydrate().then(state => {
            if (cacheVersion === version) cache = state;
            return state;
          }),
        };
        hydration = active;
      }
      const awaiting = active;
      try {
        const state = await awaiting.promise;
        if (cacheVersion === awaiting.version) return state;
      } catch (error) {
        if (hydration === awaiting) hydration = undefined;
        throw error;
      } finally {
        if (hydration === awaiting) hydration = undefined;
      }
    }
  }

  async function read() {
    const state = await loadSnapshot();
    if (
      state.stopped ||
      state.reservation === null ||
      state.reservation.sessionId !== sessionId ||
      state.lease === null
    )
      return null;
    return { reservation: state.reservation, lease: state.lease };
  }

  async function stop(
    cancelLocalWork: (workspaceCancellationPending: boolean) => Promise<boolean>
  ): Promise<'confirmed' | 'completed-retry' | 'retry'> {
    const [saved, status, localStatus] = await Promise.all([
      ctx.storage.get(RESERVATION),
      ctx.storage.get(STOP),
      ctx.storage.get(LOCAL_STOP),
    ]);
    if (saved === undefined) return 'confirmed';
    const reservation = botReservationSchema.parse(saved);
    if (status === undefined) await putCached(STOP, 'pending', markStopped);
    let localStopped = localStatus === 'confirmed';
    if (!localStopped) {
      localStopped = await cancelLocalWork(localStatus === 'workspace-pending');
      if (localStopped) await ctx.storage.put(LOCAL_STOP, 'confirmed');
    }
    if (status !== 'revoked') {
      try {
        await revokeBotRuntime(env, ctx, reservation.sessionId);
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'SERVICE_UNAVAILABLE') return 'retry';
        throw error;
      }
      await deleteCached(LEASE, () => setLease(null));
      await putCached(STOP, 'revoked', markStopped);
    }
    if (!localStopped) return 'retry';
    return status === 'pending' || localStatus === 'workspace-pending'
      ? 'completed-retry'
      : 'confirmed';
  }

  async function recordPendingWorkspaceCancellation(): Promise<void> {
    await ctx.storage.put(LOCAL_STOP, 'workspace-pending');
  }

  async function reserve(
    value: BotReservation,
    launchToken: string,
    alreadyRegistered: boolean
  ): Promise<
    | { kind: 'issued'; token: string; kiloSessionId: string; initialMessageId: string }
    | { kind: 'denied' }
    | { kind: 'unavailable' }
  > {
    const parsed = botReservationSchema.safeParse(value);
    if (!parsed.success) return { kind: 'denied' };
    let reservation = parsed.data;
    const now = Math.floor(Date.now() / 1000);
    const automation = 'scope' in reservation.binding;
    if (
      reservation.deadline <= now ||
      reservation.sessionId !== sessionId ||
      ctx.id.name !== sessionDoName(reservation.binding.subject, reservation.sessionId)
    )
      return { kind: 'denied' };
    let expectedVersion = cacheVersion;
    const [saved, stop, consumed] = await Promise.all([
      ctx.storage.get<unknown>(RESERVATION),
      ctx.storage.get(STOP),
      ctx.storage.get(BOT_LAUNCH_CONSUMED_KEY),
    ]);
    if (stop !== undefined || consumed !== undefined) return { kind: 'denied' };
    let lease: BotLease | undefined;
    if (saved !== undefined) {
      const current = botReservationSchema.safeParse(saved);
      if (
        !current.success ||
        (!automation && current.data.deadline !== reservation.deadline) ||
        current.data.deadline <= now ||
        !sameBotGrant(current.data.binding, reservation.binding) ||
        current.data.intentFingerprint !== reservation.intentFingerprint
      )
        return { kind: 'denied' };
      const parsedLease = botLeaseSchema.safeParse(await ctx.storage.get(LEASE));
      if (parsedLease.success) lease = parsedLease.data;
      reservation = current.data;
    } else {
      if (alreadyRegistered) return { kind: 'denied' };
      await putCached(RESERVATION, reservation, () => setReservation(reservation));
      expectedVersion++;
    }
    try {
      let token: string | null;
      if (lease === undefined) {
        const issued = await requestBotRuntime({ env, ctx, reservation, request: { launchToken } });
        await putCached(LEASE, issued, () => setLease(issued));
        expectedVersion++;
        seedCacheIfVersion(reservation, issued, expectedVersion);
        token = issued.token;
      } else {
        if (lease.state !== 'active') return { kind: 'denied' };
        if (lease.expiresAt > now) {
          seedCacheIfVersion(reservation, lease, expectedVersion);
          token = lease.token;
        } else {
          token = await getToken();
        }
      }
      if (token === null) return { kind: 'denied' };
      return {
        kind: 'issued',
        token,
        kiloSessionId: reservation.kiloSessionId,
        initialMessageId: reservation.initialMessageId,
      };
    } catch (error) {
      return {
        kind:
          (error instanceof TRPCError && error.code === 'FORBIDDEN') ||
          error instanceof RuntimeAuthorizationExpiredError ||
          error instanceof RuntimeAuthorizationRevokedError
            ? 'denied'
            : 'unavailable',
      };
    }
  }

  async function getToken(beforeRenew?: () => Promise<boolean>): Promise<string | null> {
    const state = await read();
    if (!state || state.lease.state !== 'active') throw new RuntimeAuthorizationRevokedError();
    const { reservation, lease } = state;
    const now = Math.floor(Date.now() / 1000);
    if (reservation.deadline <= now) throw new RuntimeAuthorizationExpiredError();
    if (
      lease.expiresAt - now > RENEWAL_WINDOW_SECONDS ||
      (lease.expiresAt === reservation.deadline && lease.expiresAt > now)
    )
      return lease.token;
    if (beforeRenew && !(await beforeRenew())) return null;
    if (pendingRenewal) return pendingRenewal;
    pendingRenewal = (async () => {
      try {
        const renewed = await requestBotRuntime({
          env,
          ctx,
          reservation,
          request: { delegationId: lease.delegationId },
        });
        const current = await read();
        if (
          current?.lease.delegationId !== lease.delegationId ||
          current.lease.state !== 'active'
        ) {
          throw new RuntimeAuthorizationRevokedError();
        }
        await putCached(LEASE, renewed, () => setLease(renewed));
        return renewed.token;
      } catch (error) {
        if (!(error instanceof TRPCError) || error.code !== 'FORBIDDEN') throw error;
        const current = await read();
        if (current?.lease.delegationId === lease.delegationId) {
          const revoked = { ...current.lease, state: 'revoked' as const };
          await putCached(LEASE, revoked, () => setLease(revoked));
        }
        throw new RuntimeAuthorizationRevokedError();
      }
    })();
    try {
      return await pendingRenewal;
    } finally {
      pendingRenewal = undefined;
    }
  }

  async function matches(binding: BotGrantBinding): Promise<boolean> {
    const current = await read();
    return (
      current?.lease.state === 'active' &&
      current.reservation.deadline > Date.now() / 1000 &&
      sameBotGrant(current.reservation.binding, binding)
    );
  }

  /** The stored reservation, independent of a lease or metadata; used by deletion. */
  async function reservation(): Promise<BotReservation | null> {
    const state = await loadSnapshot();
    return state.reservation?.sessionId === sessionId ? state.reservation : null;
  }

  async function isStopped(): Promise<boolean> {
    return (await loadSnapshot()).stopped;
  }

  async function hasReservation(): Promise<boolean> {
    return (await loadSnapshot()).hasReservation;
  }

  return {
    read,
    reservation,
    reserve,
    getToken,
    matches,
    stop,
    isStopped,
    hasReservation,
    invalidate,
    recordPendingWorkspaceCancellation,
  };
}
