import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { stsFeedAuthFromEnv } from '@kilocode/worker-uts-auth';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS } from '@kilocode/event-service';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import type { ServerMessage } from '../types';
import { eventServiceUserGate } from '../auth';
import {
  hasUtsSessionHeaders,
  utsSessionMetadataFromHeaders,
  type UtsSessionMetadata,
} from '../uts-session';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

/** How often an open UTS socket rechecks its grant against the revocation feed. */
const UTS_RECHECK_INTERVAL_MS = 30_000;

/** Longest an open UTS socket may go without a successful revocation check. */
const UTS_MAX_UNCHECKED_MS = 5 * 60_000;

/** Even a live UTS token cannot authorize one socket past this cap. */
const UTS_AUTHORIZATION_DEADLINE_MS = 12 * 60 * 60_000;

/** Retryable close for a UTS socket whose revocation check could not run. */
const UTS_RETRY_CLOSE_CODE = 1013;

type UtsSocketState = UtsSessionMetadata & {
  authorizedAt: number;
  revocationCheckedAt: number;
};

type SocketState = {
  contexts: Set<string>;
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
  uts?: UtsSocketState;
};

type SerializedState = {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
  uts?: UtsSocketState;
};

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

      const deviceSessionId = new URL(request.url).searchParams.get('deviceSessionId');
      let utsState: UtsSocketState | null = null;
      if (hasUtsSessionHeaders(request.headers)) {
        const record = utsSessionMetadataFromHeaders(request.headers);
        if (record === null || record.sub !== (this.ctx.id.name ?? '')) {
          return new Response('Unauthorized', { status: 401 });
        }
        const now = Date.now();
        if (record.expiresAt * 1000 <= now) {
          return new Response('Unauthorized', { status: 401 });
        }
        const revocation = await this.checkUtsRevocation(record);
        if (revocation === 'unavailable') {
          return new Response('Service temporarily unavailable', {
            status: 503,
            headers: { 'retry-after': '5' },
          });
        }
        if (revocation === 'revoked') {
          return new Response('Unauthorized', { status: 401 });
        }
        const authorizedAt = Date.now();
        if (record.expiresAt * 1000 <= authorizedAt) {
          return new Response('Unauthorized', { status: 401 });
        }
        utsState = { ...record, authorizedAt, revocationCheckedAt: authorizedAt };
      }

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
          ...(utsState ? { uts: utsState } : {}),
        } satisfies SerializedState);

        logger.debug('fetch: accepted websocket');
        return new Response(null, { status: 101, webSocket: client });
      };
      const response = !deviceSessionId
        ? accept()
        : await this.deviceAdmission.admit(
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
      if (utsState && response.status === 101) await this.syncUtsAlarm();
      return response;
    });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      if (typeof rawMessage !== 'string') return;
      if (!(await this.authorizeUtsSocket(ws, this.getState(ws)))) return;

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
  // accepted WebSocket. The hibernation runtime handles attachment cleanup,
  // so there is nothing to do here.
  async webSocketClose(): Promise<void> {}

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011, 'WebSocket error');
  }

  async alarm(): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.alarm' }, async () => {
      configureDevLogging(this.env);
      for (const ws of this.ctx.getWebSockets()) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        const state = this.getState(ws);
        if (!state.uts) continue;
        await this.authorizeUtsSocket(ws, state, true);
      }
      await this.syncUtsAlarm();
    });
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
        const state = this.getState(ws);
        if (!(await this.authorizeUtsSocket(ws, state))) continue;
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
    return withLogTags({ source: 'UserSessionDO.hasContext' }, () => {
      configureDevLogging(this.env);
      logger.setTags({ userId: this.ctx.id.name, context });
      let present = false;
      for (const ws of this.ctx.getWebSockets()) {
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
   * Close every live socket whose ticket was minted from one device session.
   * Returns the number of sockets closed.
   */
  async closeDeviceSockets(deviceSessionId: string): Promise<number> {
    this.deviceAdmission.close(deviceSessionId);
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const state = this.getState(ws);
      if (state.deviceSessionId !== deviceSessionId) continue;
      ws.close(1000, 'device session revoked');
      closed++;
    }
    return closed;
  }

  /** Close every live socket for the user, including legacy sockets with no device identity. */
  async closeAllSockets(): Promise<number> {
    this.deviceAdmission.close();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      ws.close(1000, 'device session revoked');
    }
    return sockets.length;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private utsDeadline(uts: UtsSocketState): number {
    return Math.min(uts.authorizedAt + UTS_AUTHORIZATION_DEADLINE_MS, uts.expiresAt * 1000);
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed — the hibernation runtime cleans up the attachment.
    }
  }

  private async checkUtsRevocation(
    record: UtsSessionMetadata
  ): Promise<'live' | 'revoked' | 'unavailable'> {
    try {
      const feedEnv = {
        environment: this.env.WORKER_ENV,
        feed: this.env.UTS_FEED,
        feedAuth: stsFeedAuthFromEnv(this.env, this.env.WORKER_ENV, 'event-service'),
      };
      const waitUntil = (promise: Promise<unknown>) => this.ctx.waitUntil(promise);
      const result =
        record.kid === undefined
          ? await eventServiceUserGate.checkSession(
              { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt },
              feedEnv,
              { waitUntil }
            )
          : await eventServiceUserGate.checkTokenRecord(
              {
                sub: record.sub,
                sid: record.sid,
                issuedAt: record.issuedAt,
                kid: record.kid,
              },
              feedEnv,
              waitUntil
            );
      if (result.ok) return 'live';
      return result.status === 401 ? 'revoked' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private async authorizeUtsSocket(
    ws: WebSocket,
    state: SocketState,
    forceRecheck = false
  ): Promise<boolean> {
    const uts = state.uts;
    if (!uts) return true;
    const now = Date.now();
    if (now >= this.utsDeadline(uts)) {
      this.closeSocket(ws, 1008, 'Session expired');
      return false;
    }
    if (now - uts.revocationCheckedAt > UTS_MAX_UNCHECKED_MS) {
      this.closeSocket(ws, UTS_RETRY_CLOSE_CODE, 'Session revalidation required');
      return false;
    }
    if (!forceRecheck && now - uts.revocationCheckedAt < UTS_RECHECK_INTERVAL_MS) return true;

    const outcome = await this.checkUtsRevocation(uts);
    const confirmedAt = Date.now();
    if (confirmedAt >= this.utsDeadline(uts)) {
      this.closeSocket(ws, 1008, 'Session expired');
      return false;
    }
    if (confirmedAt - uts.revocationCheckedAt > UTS_MAX_UNCHECKED_MS) {
      this.closeSocket(ws, UTS_RETRY_CLOSE_CODE, 'Session revalidation required');
      return false;
    }
    if (outcome === 'live') {
      state.uts = { ...uts, revocationCheckedAt: confirmedAt };
      this.saveState(ws, state);
      return true;
    }
    if (outcome === 'revoked') {
      this.closeSocket(ws, 1008, 'Session revoked');
      return false;
    }
    this.closeSocket(ws, UTS_RETRY_CLOSE_CODE, 'Session check unavailable');
    return false;
  }

  private utsAlarmAt(): number | null {
    let at = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const state = this.getState(ws);
      if (!state.uts) continue;
      at = Math.min(
        at,
        this.utsDeadline(state.uts),
        state.uts.revocationCheckedAt + UTS_RECHECK_INTERVAL_MS
      );
    }
    return Number.isFinite(at) ? at : null;
  }

  private async syncUtsAlarm(): Promise<void> {
    const at = this.utsAlarmAt();
    if (at === null) {
      try {
        await this.ctx.storage.deleteAlarm();
      } catch {
        // Storage already gone or no alarm set.
      }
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

  private getState(ws: WebSocket): SocketState {
    const raw = ws.deserializeAttachment() as SerializedState | null;
    return {
      contexts: new Set(raw?.contexts ?? []),
      seq: raw?.seq ?? 0,
      acked: raw?.acked ?? 0,
      ackReceived: raw?.ackReceived ?? false,
      ...(raw?.deviceSessionId ? { deviceSessionId: raw.deviceSessionId } : {}),
      ...(raw?.uts ? { uts: raw.uts } : {}),
    };
  }

  private saveState(ws: WebSocket, state: SocketState): void {
    ws.serializeAttachment({
      contexts: [...state.contexts],
      seq: state.seq,
      acked: state.acked,
      ackReceived: state.ackReceived,
      ...(state.deviceSessionId ? { deviceSessionId: state.deviceSessionId } : {}),
      ...(state.uts ? { uts: state.uts } : {}),
    } satisfies SerializedState);
  }
}
