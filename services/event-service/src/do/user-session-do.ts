import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS } from '@kilocode/event-service';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import type { ServerMessage } from '../types';
import {
  checkUtsSocketRevocation,
  nextUtsSocketAlarm,
  recheckUtsSockets,
  revalidateUtsSocket,
  utsSocketLiveness,
  utsSocketRecordFromHeaders,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from '../uts-socket-revocation';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

const UNAVAILABLE_RETRY_AFTER_SECONDS = '5';

type SerializedState = {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
} & UtsSocketLivenessState;

export class UserSessionDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.hasContext);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly deviceAdmission = createDeviceSocketAdmission('event-service');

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

      const utsSocket = utsSocketRecordFromHeaders(request.headers);
      if (utsSocket) return this.admitUtsSocket(utsSocket);

      const deviceSessionId = new URL(request.url).searchParams.get('deviceSessionId');
      const accept = () => {
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];

        this.ctx.acceptWebSocket(server);
        server.serializeAttachment({
          contexts: [],
          seq: 0,
          acked: 0,
          ackReceived: false,
          ...(deviceSessionId ? { deviceSessionId } : {}),
        } satisfies SerializedState);

        logger.debug('fetch: accepted websocket');
        return new Response(null, { status: 101, webSocket: client });
      };
      if (!deviceSessionId) return accept();
      return this.deviceAdmission.admit(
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
    });
  }

  private async admitUtsSocket(record: UtsSocketRecord): Promise<Response> {
    if (record.sub !== this.ctx.id.name) {
      return new Response('Unauthorized', { status: 401 });
    }
    const expired = () => record.expiresAt !== undefined && record.expiresAt * 1000 <= Date.now();
    if (expired()) return new Response('Unauthorized', { status: 401 });

    let refusal: 'unauthorized' | 'unavailable' = 'unauthorized';
    const response = await this.deviceAdmission.admit(
      record.sid,
      async () => {
        const outcome = await checkUtsSocketRevocation(
          this.env,
          promise => this.ctx.waitUntil(promise),
          record
        );
        if (outcome !== 'live') {
          refusal = outcome === 'unavailable' ? 'unavailable' : 'unauthorized';
          return false;
        }
        // The feed read yielded; reject a grant that expired while it was in flight.
        return !expired();
      },
      () => {
        const liveness = utsSocketLiveness(record);
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];
        this.ctx.acceptWebSocket(server);
        server.serializeAttachment({
          contexts: [],
          seq: 0,
          acked: 0,
          ackReceived: false,
          ...liveness,
        } satisfies SerializedState);
        logger.debug('fetch: accepted UTS websocket');
        return new Response(null, { status: 101, webSocket: client });
      },
      () =>
        refusal === 'unavailable'
          ? new Response('Service temporarily unavailable', {
              status: 503,
              headers: { 'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS },
            })
          : new Response('Unauthorized', { status: 401 })
    );
    if (response.status === 101) await this.scheduleUtsAlarm();
    return response;
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      if (!(await this.enforceUtsSocket(ws))) return;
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
          const state = this.getState(ws);
          let overflowed = false;
          for (const ctx of msg.contexts) {
            if (state.contexts.size >= MAX_CONTEXTS && !state.contexts.has(ctx)) {
              overflowed = true;
              continue;
            }
            state.contexts.add(ctx);
          }
          this.saveState(ws, state);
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
          const state = this.getState(ws);
          for (const ctx of msg.contexts) state.contexts.delete(ctx);
          this.saveState(ws, state);
          logger.debug('unsubscribed', { contexts: msg.contexts });
          break;
        }
        case 'ack': {
          const state = this.getState(ws);
          // An ack can only cover events already written to this socket, so
          // the stored watermark stays within the socket's own sequence.
          state.acked = Math.min(state.seq, Math.max(state.acked, msg.seq));
          state.ackReceived = true;
          this.saveState(ws, state);
          logger.debug('acked', { seq: msg.seq, acked: state.acked });
          this.checkZombieClose(ws, state);
          break;
        }
      }
    });
  }

  // Required by the hibernation API: workerd calls webSocketClose on any
  // accepted WebSocket. The hibernation runtime handles attachment cleanup.
  async webSocketClose(): Promise<void> {
    await this.scheduleUtsAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011, 'WebSocket error');
  }

  async alarm(): Promise<void> {
    configureDevLogging(this.env);
    await recheckUtsSockets(this.ctx.getWebSockets(), record =>
      checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record)
    );
    await this.scheduleUtsAlarm();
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

      for (const ws of sockets) {
        if (!this.getState(ws).contexts.has(context)) continue;
        if (!(await this.enforceUtsSocket(ws))) continue;
        const state = this.getState(ws);
        // The client may have unsubscribed while the UTS recheck was in flight.
        if (!state.contexts.has(context)) continue;

        state.seq += 1;
        this.saveState(ws, state);

        const message = {
          type: 'event',
          context,
          event,
          payload,
          seq: state.seq,
        } satisfies ServerMessage;
        const text = JSON.stringify(message);

        try {
          ws.send(text);
          delivered = true;
        } catch {
          // Connection dead — hibernation will clean up
        }

        this.checkZombieClose(ws, state);
      }
      logger.debug('pushEvent: delivered', { sockets: sockets.length, delivered });
      return delivered;
    });
  }

  async hasContext(context: string): Promise<boolean> {
    return withLogTags({ source: 'UserSessionDO.hasContext' }, async () => {
      configureDevLogging(this.env);
      logger.setTags({ userId: this.ctx.id.name, context });
      let present = false;
      for (const ws of this.ctx.getWebSockets()) {
        if (!(await this.enforceUtsSocket(ws))) continue;
        const state = this.getState(ws);
        if (state.contexts.has(context)) {
          present = true;
          break;
        }
      }
      logger.debug('hasContext', { present });
      return present;
    });
  }

  /**
   * Close every live socket whose ticket was minted from one device session or
   * whose UTS session id matches the revoked id. Returns the number of sockets
   * closed.
   */
  async closeDeviceSockets(deviceSessionId: string): Promise<number> {
    this.deviceAdmission.close(deviceSessionId);
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const state = this.getState(ws);
      if (state.deviceSessionId !== deviceSessionId && state.utsSid !== deviceSessionId) continue;
      ws.close(1000, 'device session revoked');
      closed++;
    }
    if (closed > 0) await this.scheduleUtsAlarm();
    return closed;
  }

  /** Close every live socket for the user, including legacy sockets with no device identity. */
  async closeAllSockets(): Promise<number> {
    this.deviceAdmission.close();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      ws.close(1000, 'device session revoked');
    }
    if (sockets.length > 0) await this.scheduleUtsAlarm();
    return sockets.length;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  /**
   * Recheck a UTS socket's liveness before it crosses a frame. Revoked or
   * expired grants close with 1008; a transient feed outage closes with the
   * retryable code so the client reconnects with a fresh ticket. Legacy
   * sockets pass through untouched.
   */
  private async enforceUtsSocket(ws: WebSocket): Promise<boolean> {
    const state = this.getState(ws);
    if (state.utsSid === undefined) return true;
    let checked = false;
    const allowed = await revalidateUtsSocket(
      ws,
      state,
      record => checkUtsSocketRevocation(this.env, promise => this.ctx.waitUntil(promise), record),
      undefined,
      {
        persist: patch => {
          checked = true;
          const current = this.getState(ws);
          this.saveState(ws, { ...current, ...patch });
        },
      }
    );
    if (!allowed || checked) await this.scheduleUtsAlarm();
    return allowed;
  }

  private async scheduleUtsAlarm(): Promise<void> {
    const at = nextUtsSocketAlarm(this.ctx.getWebSockets());
    if (at === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(at);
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
      ws.close(ZOMBIE_CLOSE_CODE, 'too many unacked events');
    }
  }

  private getState(ws: WebSocket): {
    contexts: Set<string>;
    seq: number;
    acked: number;
    ackReceived: boolean;
    deviceSessionId?: string;
  } & UtsSocketLivenessState {
    const raw = ws.deserializeAttachment() as SerializedState | null;
    return {
      contexts: new Set(raw?.contexts ?? []),
      seq: raw?.seq ?? 0,
      acked: raw?.acked ?? 0,
      ackReceived: raw?.ackReceived ?? false,
      ...(raw?.deviceSessionId ? { deviceSessionId: raw.deviceSessionId } : {}),
      ...(raw?.utsSid !== undefined ? { utsSid: raw.utsSid } : {}),
      ...(raw?.utsSub !== undefined ? { utsSub: raw.utsSub } : {}),
      ...(raw?.utsIssuedAt !== undefined ? { utsIssuedAt: raw.utsIssuedAt } : {}),
      ...(raw?.utsExpiresAt !== undefined ? { utsExpiresAt: raw.utsExpiresAt } : {}),
      ...(raw?.utsKid !== undefined ? { utsKid: raw.utsKid } : {}),
      ...(raw?.utsAuthorizedAt !== undefined ? { utsAuthorizedAt: raw.utsAuthorizedAt } : {}),
      ...(raw?.utsRevocationCheckedAt !== undefined
        ? { utsRevocationCheckedAt: raw.utsRevocationCheckedAt }
        : {}),
    };
  }

  private saveState(
    ws: WebSocket,
    state: {
      contexts: Set<string>;
      seq: number;
      acked: number;
      ackReceived: boolean;
      deviceSessionId?: string;
    } & UtsSocketLivenessState
  ): void {
    ws.serializeAttachment({
      contexts: [...state.contexts],
      seq: state.seq,
      acked: state.acked,
      ackReceived: state.ackReceived,
      ...(state.deviceSessionId ? { deviceSessionId: state.deviceSessionId } : {}),
      ...(state.utsSid !== undefined ? { utsSid: state.utsSid } : {}),
      ...(state.utsSub !== undefined ? { utsSub: state.utsSub } : {}),
      ...(state.utsIssuedAt !== undefined ? { utsIssuedAt: state.utsIssuedAt } : {}),
      ...(state.utsExpiresAt !== undefined ? { utsExpiresAt: state.utsExpiresAt } : {}),
      ...(state.utsKid !== undefined ? { utsKid: state.utsKid } : {}),
      ...(state.utsAuthorizedAt !== undefined ? { utsAuthorizedAt: state.utsAuthorizedAt } : {}),
      ...(state.utsRevocationCheckedAt !== undefined
        ? { utsRevocationCheckedAt: state.utsRevocationCheckedAt }
        : {}),
    } satisfies SerializedState);
  }
}
