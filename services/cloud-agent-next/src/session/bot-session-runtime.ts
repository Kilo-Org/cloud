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

export function createBotSessionRuntime(ctx: DurableObjectState, env: Env, sessionId: string) {
  let pendingRenewal: Promise<string> | undefined;
  async function read() {
    const [reservation, lease, stop] = await Promise.all([
      ctx.storage.get<unknown>(RESERVATION),
      ctx.storage.get<unknown>(LEASE),
      ctx.storage.get(STOP),
    ]);
    const binding = botReservationSchema.safeParse(reservation);
    const delegation = botLeaseSchema.safeParse(lease);
    if (
      stop !== undefined ||
      !binding.success ||
      binding.data.sessionId !== sessionId ||
      !delegation.success
    )
      return null;
    return { reservation: binding.data, lease: delegation.data };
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
    if (status === undefined) await ctx.storage.put(STOP, 'pending');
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
      await ctx.storage.delete(LEASE);
      await ctx.storage.put(STOP, 'revoked');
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
      (automation ? env.UTS_AUTOMATION_WORK_GRANT_ACCEPT : env.UTS_BOT_WORK_GRANT_ACCEPT) !==
        'true' ||
      reservation.deadline <= now ||
      reservation.sessionId !== sessionId ||
      ctx.id.name !== sessionDoName(reservation.binding.subject, reservation.sessionId)
    )
      return { kind: 'denied' };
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
      await ctx.storage.put(RESERVATION, reservation);
    }
    try {
      let token: string | null;
      if (lease === undefined) {
        const issued = await requestBotRuntime({ env, ctx, reservation, request: { launchToken } });
        await ctx.storage.put(LEASE, issued);
        token = issued.token;
      } else {
        if (lease.state !== 'active') return { kind: 'denied' };
        token = lease.expiresAt > now ? lease.token : await getToken();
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
        await ctx.storage.put(LEASE, renewed);
        return renewed.token;
      } catch (error) {
        if (!(error instanceof TRPCError) || error.code !== 'FORBIDDEN') throw error;
        const current = await read();
        if (current?.lease.delegationId === lease.delegationId) {
          await ctx.storage.put(LEASE, { ...current.lease, state: 'revoked' });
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
    const parsed = botReservationSchema.safeParse(await ctx.storage.get(RESERVATION));
    return parsed.success && parsed.data.sessionId === sessionId ? parsed.data : null;
  }

  async function isStopped(): Promise<boolean> {
    return (await ctx.storage.get(STOP)) !== undefined;
  }

  async function hasReservation(): Promise<boolean> {
    return (await ctx.storage.get(RESERVATION)) !== undefined;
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
    recordPendingWorkspaceCancellation,
  };
}
