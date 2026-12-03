import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS, type ClientMessage } from '@kilocode/event-service';
import { eventServiceUserGate, type BearerAuthEnv } from '../auth';
import {
  readSocketCredential,
  SOCKET_CREDENTIAL_HEADER,
  SOCKET_UPGRADE_URL,
  type UtsSocketCredential,
} from '../socket-credential';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import type { ServerMessage } from '../types';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

const REVOKED_SOCKET_REASON = 'Socket authorization revoked';
const EXPIRED_SOCKET_REASON = 'Socket authorization expired';

type SerializedState = {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  uts: UtsSocketCredential | null;
};

type SessionEnv = Env & Pick<BearerAuthEnv, 'USER_BEARER_ACCEPT' | 'UTS_FEED'>;

export class UserSessionDO extends DurableObject<SessionEnv> {
  private readonly contextUpdates = new WeakMap<WebSocket, Promise<void>>();

  constructor(ctx: DurableObjectState, env: SessionEnv) {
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
      if (request.url !== SOCKET_UPGRADE_URL) return new Response(null, { status: 401 });

      const header = request.headers.get(SOCKET_CREDENTIAL_HEADER);
      const uts = header === null ? null : readSocketCredential(header);
      if (header !== null && uts === null) return new Response(null, { status: 401 });
      if (uts !== null) {
        const denial = await this.checkCredential(uts);
        if (denial !== null) {
          return new Response(null, {
            status: denial.status,
            headers: denial.status === 503 ? { 'Retry-After': String(denial.retryAfter) } : {},
          });
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        contexts: [],
        seq: 0,
        acked: 0,
        ackReceived: false,
        uts,
      } satisfies SerializedState);

      logger.debug('fetch: accepted websocket');
      return new Response(null, { status: 101, webSocket: client });
    });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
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
    const apply = () => this.applyClientMessage(ws, msg);
    if (msg.type === 'ack') return apply();

    const pending = this.contextUpdates.get(ws);
    const next = pending === undefined ? apply() : pending.then(apply, apply);
    this.contextUpdates.set(ws, next);
    try {
      await next;
    } finally {
      if (this.contextUpdates.get(ws) === next) this.contextUpdates.delete(ws);
    }
  }

  private async applyClientMessage(ws: WebSocket, msg: ClientMessage): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      let state = this.getState(ws);
      if (state === null) return;

      switch (msg.type) {
        case 'context.subscribe': {
          if (state.uts !== null) {
            if (!(await this.recheckSocket(ws, state.uts))) return;
            state = this.getState(ws);
            if (state === null) return;
          }
          const contexts = new Set(state.contexts);
          let overflowed = false;
          for (const ctx of msg.contexts) {
            if (contexts.size >= MAX_CONTEXTS && !contexts.has(ctx)) {
              overflowed = true;
              continue;
            }
            contexts.add(ctx);
          }
          state.contexts = [...contexts];
          ws.serializeAttachment(state);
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
          const removed = new Set(msg.contexts);
          state.contexts = state.contexts.filter(ctx => !removed.has(ctx));
          ws.serializeAttachment(state);
          logger.debug('unsubscribed', { contexts: msg.contexts });
          break;
        }
        case 'ack': {
          // An ack can only cover events already written to this socket, so
          // the stored watermark stays within the socket's own sequence.
          state.acked = Math.min(state.seq, Math.max(state.acked, msg.seq));
          state.ackReceived = true;
          ws.serializeAttachment(state);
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
    ws.close(1011, 'WebSocket error');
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
        let state = this.getState(ws);
        if (!state?.contexts.includes(context)) continue;
        if (state.uts !== null) {
          if (!(await this.recheckSocket(ws, state.uts))) continue;
          state = this.getState(ws);
          if (!state?.contexts.includes(context)) continue;
        }

        state.seq += 1;
        ws.serializeAttachment(state);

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
    return withLogTags({ source: 'UserSessionDO.hasContext' }, () => {
      configureDevLogging(this.env);
      logger.setTags({ userId: this.ctx.id.name, context });
      let present = false;
      for (const ws of this.ctx.getWebSockets()) {
        const state = this.getState(ws);
        if (!state?.contexts.includes(context)) continue;
        if (state.uts !== null) {
          if (state.uts.expiresAt <= Date.now() / 1000) {
            ws.close(1008, EXPIRED_SOCKET_REASON);
            continue;
          }
          const result = eventServiceUserGate.checkHeldSession(state.uts, this.feedEnv);
          if (!result.ok) {
            if (result.status === 401) ws.close(1008, REVOKED_SOCKET_REASON);
            continue;
          }
        }
        present = true;
        break;
      }
      logger.debug('hasContext', { present });
      return present;
    });
  }

  // ── Helpers ────────────────────────────────────────────────────────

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

  private getState(ws: WebSocket): SerializedState | null {
    if (ws.readyState !== WebSocket.OPEN) return null;
    const state = ws.deserializeAttachment() as SerializedState | null;
    if (state?.uts === undefined) {
      ws.close(1008, 'Socket requires a new ticket');
      return null;
    }
    return state;
  }

  private get feedEnv() {
    return {
      mode: this.env.USER_BEARER_ACCEPT,
      environment: this.env.WORKER_ENV,
      feed: this.env.UTS_FEED,
    };
  }

  private async checkCredential(
    uts: UtsSocketCredential
  ): Promise<
    | { status: 401; reason: string }
    | { status: 503; reason: string; retryAfter: number }
    | null
  > {
    const result = await eventServiceUserGate.checkSession(uts, this.feedEnv, {
      waitUntil: promise => this.ctx.waitUntil(promise),
    });
    if (!result.ok && result.status === 503) {
      return {
        status: 503,
        reason: 'Revocation feed unavailable',
        retryAfter: result.retryAfterSeconds ?? 5,
      };
    }
    if (!result.ok) return { status: 401, reason: REVOKED_SOCKET_REASON };
    if (uts.expiresAt <= Date.now() / 1000) {
      return { status: 401, reason: EXPIRED_SOCKET_REASON };
    }
    return null;
  }

  private async recheckSocket(ws: WebSocket, uts: UtsSocketCredential): Promise<boolean> {
    const denial = await this.checkCredential(uts);
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (denial === null) return true;
    ws.close(denial.status === 503 ? 1013 : 1008, denial.reason);
    return false;
  }
}
