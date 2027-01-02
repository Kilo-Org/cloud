import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { closeWebSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS } from '@kilocode/event-service';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import type { ServerMessage } from '../types';
import {
  checkUtsSocketRevocation,
  nextUtsSocketAlarm,
  readUtsSocketLiveness,
  revalidateUtsSocket as revalidateUtsSocketBinding,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationOutcome,
} from '../uts-session';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

/** Monotonic timestamp of the last user-wide socket revocation. */
const REVOCATION_WATERMARK_KEY = 'revokedAllAt';

function parseMintedAt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

type SocketState = {
  contexts: Set<string>;
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
} & UtsSocketLivenessState;

type SerializedState = {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
} & UtsSocketLivenessState;

const UTS_LIVENESS_KEYS = Object.keys(
  utsSocketLivenessSchema.shape
) as (keyof UtsSocketLivenessState)[];

function pickUtsLiveness(state: UtsSocketLivenessState): UtsSocketLivenessState {
  const picked: Record<string, unknown> = {};
  for (const key of UTS_LIVENESS_KEYS) {
    const value = state[key];
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

export class UserSessionDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.hasContext);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly deviceAdmission = createDeviceSocketAdmission('event-service');
  private readonly utsChecks = new Map<string, Promise<UtsSocketRevocationOutcome>>();
  private alarmArmQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request: Request): Promise<Response> {
    return withLogTags({ source: 'UserSessionDO.fetch' }, async () => {
      configureDevLogging(this.env);
      const upgradeHeader = request.headers.get('Upgrade');
      if (upgradeHeader !== 'websocket') {
        logger.debug('fetch: rejecting non-websocket request');
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      const utsHeaders = utsSocketHeaderState(request.headers);
      if (utsHeaders.kind === 'invalid') {
        logger.debug('fetch: rejecting malformed UTS session headers');
        return new Response('Unauthorized', { status: 401 });
      }
      const utsSession = utsHeaders.kind === 'valid' ? utsHeaders.record : undefined;
      const url = new URL(request.url);
      const mintedAt = parseMintedAt(url.searchParams.get('mintedAt'));
      const utsSessionRejected = (): boolean =>
        utsSession !== undefined &&
        (utsSession.sub !== this.ctx.id.name ||
          utsSession.expiresAt === undefined ||
          utsSession.expiresAt * 1000 <= Date.now());
      const watermarkRejected = (): boolean => {
        const revokedAllAt = this.ctx.storage.kv.get<unknown>(REVOCATION_WATERMARK_KEY);
        return typeof revokedAllAt === 'number' && (mintedAt === null || mintedAt <= revokedAllAt);
      };
      if (utsSessionRejected()) {
        logger.debug('fetch: rejecting mismatched or expired UTS session');
        return new Response('Unauthorized', { status: 401 });
      }
      if (watermarkRejected()) {
        logger.debug('fetch: rejecting ticket minted before revocation');
        return new Response('Unauthorized', { status: 401 });
      }
      const deviceSessionId = url.searchParams.get('deviceSessionId');

      if (utsSession !== undefined) {
        const revocation = await this.checkUtsRecord(utsSession);
        if (revocation === 'revoked') {
          logger.debug('fetch: rejecting revoked UTS session');
          return new Response('Unauthorized', { status: 401 });
        }
        if (revocation === 'unavailable') {
          logger.debug('fetch: UTS revocation feed unavailable');
          return new Response('Service temporarily unavailable', {
            status: 503,
            headers: { 'retry-after': '5' },
          });
        }
      }

      const accept = () => {
        // The feed read and device lookup above are async; re-read the watermark and
        // token expiry in this synchronous turn so a concurrent revocation or expiry
        // cannot slip through before attachment.
        if (utsSessionRejected()) {
          logger.debug('fetch: rejecting UTS session that expired during admission');
          return new Response('Unauthorized', { status: 401 });
        }
        if (watermarkRejected()) {
          logger.debug('fetch: rejecting ticket revoked during admission');
          return new Response('Unauthorized', { status: 401 });
        }
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];

        this.ctx.acceptWebSocket(server);
        server.serializeAttachment({
          contexts: [],
          seq: 0,
          acked: 0,
          ackReceived: false,
          ...(deviceSessionId ? { deviceSessionId } : {}),
          ...(utsSession !== undefined ? utsSocketLiveness(utsSession) : {}),
        } satisfies SerializedState);

        logger.debug('fetch: accepted websocket');
        return new Response(null, { status: 101, webSocket: client });
      };
      if (!deviceSessionId) {
        const response = accept();
        if (utsSession !== undefined) await this.armUtsAlarm();
        return response;
      }
      const response = await this.deviceAdmission.admit(
        deviceSessionId,
        () =>
          findActiveDeviceSession(
            this.env.HYPERDRIVE.connectionString,
            deviceSessionId,
            this.ctx.id.name ?? ''
          ),
        accept,
        () => new Response('Unauthorized', { status: 401 })
      );
      if (utsSession !== undefined && response.status === 101) await this.armUtsAlarm();
      return response;
    });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      const initial = this.getState(ws);
      let state = initial;
      if (initial.utsSid !== undefined) {
        const revalidation = await this.revalidateUtsSocket(ws, initial);
        if (!revalidation.live) return;
        state = this.getState(ws);
      }
      if (typeof rawMessage !== 'string') return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawMessage);
      } catch {
        return;
      }

      const result = clientMessageSchema.safeParse(parsed);
      if (!result.success) return;
      const msg = result.data;

      switch (msg.type) {
        case 'context.subscribe': {
          let overflowed = false;
          let changed = false;
          for (const ctx of msg.contexts) {
            if (state.contexts.has(ctx)) continue;
            if (state.contexts.size >= MAX_CONTEXTS) {
              overflowed = true;
              continue;
            }
            state.contexts.add(ctx);
            changed = true;
          }
          if (changed) this.saveState(ws, state);
          logger.debug('subscribed', { contexts: msg.contexts, overflowed });
          if (overflowed) {
            const errorMsg = {
              type: 'error',
              code: 'too_many_contexts',
              max: MAX_CONTEXTS,
            } satisfies ServerMessage;
            try {
              ws.send(JSON.stringify(errorMsg));
            } catch {
              // Connection dead — hibernation will clean up
            }
          }
          break;
        }
        case 'context.unsubscribe': {
          let changed = false;
          for (const ctx of msg.contexts) {
            if (state.contexts.delete(ctx)) changed = true;
          }
          if (changed) this.saveState(ws, state);
          logger.debug('unsubscribed', { contexts: msg.contexts });
          break;
        }
        case 'ack': {
          const previousAcked = state.acked;
          const ackReceivedChanged = !state.ackReceived;
          // An ack can only cover events already written to this socket, so
          // the stored watermark stays within the socket's own sequence.
          state.acked = Math.min(state.seq, Math.max(state.acked, msg.seq));
          state.ackReceived = true;
          if (ackReceivedChanged || state.acked !== previousAcked) this.saveState(ws, state);
          logger.debug('acked', { seq: msg.seq, acked: state.acked });
          this.checkZombieClose(ws, state);
          break;
        }
      }
    });
  }

  // Required by the hibernation API: workerd calls webSocketClose on any
  // accepted WebSocket. The hibernation runtime handles attachment cleanup,
  // so there is nothing to do here.
  async webSocketClose(): Promise<void> {}

  async webSocketError(ws: WebSocket): Promise<void> {
    closeWebSocketQuietly(ws, 1011, 'WebSocket error');
  }

  // ── Event push ─────────────────────────────────────────────────────

  async pushEvent<Name extends string>(
    context: string,
    event: Name,
    payload: unknown
  ): Promise<boolean> {
    return withLogTags({ source: 'UserSessionDO.pushEvent' }, async () => {
      configureDevLogging(this.env);
      logger.setTags({ userId: this.ctx.id.name, context, event });

      const sockets = this.ctx.getWebSockets();
      let delivered = false;
      const snapshot = new Map<WebSocket, SocketState>();
      type PendingRevalidation = { ok: true; live: boolean } | { ok: false; error: unknown };
      const pendingRevalidations = new Map<WebSocket, Promise<PendingRevalidation>>();

      // Start every due check before awaiting any of them so distinct sessions do not
      // wait behind each other's revocation-feed reads.
      for (const ws of sockets) {
        const state = this.getState(ws);
        snapshot.set(ws, state);
        if (!state.contexts.has(context) || state.utsSid === undefined) continue;
        const now = Date.now();
        if (
          !utsSocketRecheckDue(state, now) &&
          !utsSocketAuthorizationExpired(state, now) &&
          !utsSocketUncheckedGap(state, now)
        ) {
          continue;
        }
        pendingRevalidations.set(
          ws,
          this.revalidateUtsSocket(ws, state).then(
            result => ({ ok: true as const, live: result.live }),
            (error: unknown) => ({ ok: false as const, error })
          )
        );
      }

      const hasPendingRevalidations = pendingRevalidations.size > 0;
      for (const ws of sockets) {
        let state = hasPendingRevalidations ? this.getState(ws) : snapshot.get(ws);
        if (state === undefined) continue;
        const pending = pendingRevalidations.get(ws);
        if (pending !== undefined) {
          const result = await pending;
          if (!result.ok) throw result.error;
          if (!result.live) continue;
          state = this.getState(ws);
        }
        // A UTS socket that lost its liveness fields while a feed wait was in flight
        // fails closed instead of falling back to legacy delivery.
        if (snapshot.get(ws)?.utsSid !== undefined && state.utsSid === undefined) continue;
        if (!state.contexts.has(context)) continue;
        let deliveredState = state;
        if (state.utsSid !== undefined) {
          // Re-read and reapply the liveness gate after any feed wait so a concurrent
          // unsubscribe, close, expiry or attachment update cannot deliver stale state.
          let live = true;
          for (;;) {
            if (!deliveredState.contexts.has(context) || deliveredState.utsSid === undefined) {
              live = false;
              break;
            }
            if (ws.readyState !== WebSocket.OPEN) {
              live = false;
              break;
            }
            const now = Date.now();
            if (
              !utsSocketRecheckDue(deliveredState, now) &&
              !utsSocketAuthorizationExpired(deliveredState, now) &&
              !utsSocketUncheckedGap(deliveredState, now)
            ) {
              break;
            }
            const revalidation = await this.revalidateUtsSocket(ws, deliveredState);
            if (!revalidation.live) {
              live = false;
              break;
            }
            deliveredState = this.getState(ws);
          }
          if (!live) continue;
        }
        deliveredState.seq += 1;
        this.saveState(ws, deliveredState);

        const message = {
          type: 'event',
          context,
          event,
          payload,
          seq: deliveredState.seq,
        } satisfies ServerMessage;
        const text = JSON.stringify(message);

        try {
          ws.send(text);
          delivered = true;
        } catch {
          // Connection dead — hibernation will clean up
        }

        this.checkZombieClose(ws, deliveredState);
      }
      logger.debug('pushEvent: delivered', { sockets: sockets.length, delivered });
      return delivered;
    });
  }

  async hasContext(context: string): Promise<boolean> {
    return withLogTags({ source: 'UserSessionDO.hasContext' }, () => {
      configureDevLogging(this.env);
      logger.setTags({ userId: this.ctx.id.name, context });
      const now = Date.now();
      let present = false;
      for (const ws of this.ctx.getWebSockets()) {
        const state = this.getState(ws);
        if (!state.contexts.has(context)) continue;
        if (
          state.utsSid !== undefined &&
          (utsSocketAuthorizationExpired(state, now) || utsSocketUncheckedGap(state, now))
        ) {
          continue;
        }
        present = true;
        break;
      }
      logger.debug('hasContext', { present });
      return present;
    });
  }

  /**
   * Close every live socket whose ticket was minted from one device session.
   * Returns the number of sockets closed.
   */
  async closeDeviceSockets(deviceSessionId: string): Promise<number> {
    this.deviceAdmission.close(deviceSessionId);
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const state = this.getState(ws);
      if (state.deviceSessionId !== deviceSessionId) continue;
      closeWebSocketQuietly(ws, 1000, 'device session revoked');
      closed++;
    }
    return closed;
  }

  /** Close every live socket for the user, including legacy sockets with no device identity. */
  async closeAllSockets(): Promise<number> {
    const previous = this.ctx.storage.kv.get<unknown>(REVOCATION_WATERMARK_KEY);
    const previousAt = typeof previous === 'number' ? previous : 0;
    this.ctx.storage.kv.put(REVOCATION_WATERMARK_KEY, Math.max(previousAt, Date.now()));
    this.deviceAdmission.close();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      closeWebSocketQuietly(ws, 1000, 'device session revoked');
    }
    return sockets.length;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  async alarm(): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.alarm' }, async () => {
      configureDevLogging(this.env);
      const sockets = this.ctx.getWebSockets();
      const results = await Promise.allSettled(
        sockets.map(async ws => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const state = this.getState(ws);
          if (state.utsSid === undefined) return;
          await this.revalidateUtsSocket(ws, state, { force: true, scheduleAlarm: false });
        })
      );
      await this.armUtsAlarm();
      const failed = results.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    });
  }

  /**
   * Revalidate one UTS socket before it receives an event or processes a frame. Legacy sockets
   * return early without a feed read, attachment write or alarm change.
   */
  async revalidateUtsSocket(
    ws: WebSocket,
    state: SocketState = this.getState(ws),
    options: { force?: boolean; scheduleAlarm?: boolean } = {}
  ): Promise<{ live: boolean; state: SocketState }> {
    if (state.utsSid === undefined) return { live: true, state };
    let revalidatedState: SocketState = state;
    let changed = false;
    let persisted = false;
    const recheckDue = options.force === true || utsSocketRecheckDue(state, Date.now());
    const live = await revalidateUtsSocketBinding(
      ws,
      state,
      record => this.checkUtsRecord(record),
      (code, reason) => {
        changed = true;
        closeWebSocketQuietly(ws, code, reason);
      },
      {
        ...(options.force !== undefined ? { force: options.force } : {}),
        persist: patch => {
          const current = this.getState(ws);
          // Do not stamp a recheck onto a different UTS record that replaced this one
          // while its feed read was in flight.
          if (
            current.utsSid !== state.utsSid ||
            current.utsSub !== state.utsSub ||
            current.utsIssuedAt !== state.utsIssuedAt ||
            current.utsKid !== state.utsKid ||
            current.utsOrg !== state.utsOrg
          ) {
            revalidatedState = current;
            return;
          }
          const next = { ...current, ...patch };
          this.saveState(ws, next);
          revalidatedState = next;
          persisted = true;
          changed = true;
        },
      }
    );
    if (changed && options.scheduleAlarm !== false) {
      await this.armUtsAlarm();
      if (live && persisted) revalidatedState = this.getState(ws);
    }
    if (live && recheckDue && !persisted) {
      revalidatedState = this.getState(ws);
    }
    return { live, state: revalidatedState };
  }

  private checkUtsRecord(record: UtsSocketRecord): Promise<UtsSocketRevocationOutcome> {
    const key = `${record.sub}\0${record.sid}\0${record.org ?? ''}\0${record.issuedAt}\0${record.kid ?? ''}`;
    const existing = this.utsChecks.get(key);
    if (existing !== undefined) return existing;
    const pending = checkUtsSocketRevocation(
      this.env,
      promise => this.ctx.waitUntil(promise),
      record,
      'refresh'
    ).then(
      outcome => {
        this.utsChecks.delete(key);
        return outcome;
      },
      error => {
        this.utsChecks.delete(key);
        throw error;
      }
    );
    this.utsChecks.set(key, pending);
    return pending;
  }

  private armUtsAlarm(): Promise<void> {
    const run = this.alarmArmQueue.then(() => this.armUtsAlarmNow());
    this.alarmArmQueue = run.catch(() => {});
    return run;
  }

  private async armUtsAlarmNow(): Promise<void> {
    const states: UtsSocketLivenessState[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const state = this.getState(ws);
      if (state.utsSid !== undefined) states.push(state);
    }
    const next = nextUtsSocketAlarm(states);
    if (next === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null && existing > Date.now() && existing <= next) return;
    await this.ctx.storage.setAlarm(next);
  }

  /**
   * Close a socket that has acknowledged at least once but is
   * too far behind (seq - acked > UNACKED_THRESHOLD).
   * A socket that has never acknowledged is never closed by this rule.
   */
  private checkZombieClose(
    ws: WebSocket,
    state: { seq: number; acked: number; ackReceived: boolean }
  ): void {
    if (!state.ackReceived) return;
    if (state.seq - state.acked > UNACKED_THRESHOLD) {
      logger.warn('zombie close', { seq: state.seq, acked: state.acked });
      closeWebSocketQuietly(ws, ZOMBIE_CLOSE_CODE, 'too many unacked events');
    }
  }

  private getState(ws: WebSocket): SocketState {
    const raw = ws.deserializeAttachment() as SerializedState | null;
    return {
      contexts: new Set(raw?.contexts ?? []),
      seq: raw?.seq ?? 0,
      acked: raw?.acked ?? 0,
      ackReceived: raw?.ackReceived ?? false,
      ...(raw?.deviceSessionId ? { deviceSessionId: raw.deviceSessionId } : {}),
      ...readUtsSocketLiveness(raw),
    };
  }

  private saveState(ws: WebSocket, state: SocketState): void {
    ws.serializeAttachment({
      contexts: [...state.contexts],
      seq: state.seq,
      acked: state.acked,
      ackReceived: state.ackReceived,
      ...(state.deviceSessionId ? { deviceSessionId: state.deviceSessionId } : {}),
      ...pickUtsLiveness(state),
    } satisfies SerializedState);
  }
}
