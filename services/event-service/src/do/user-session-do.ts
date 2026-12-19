import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { closeWebSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS } from '@kilocode/event-service';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import { eventServiceUserGate } from '../auth';
import {
  checkUtsSocketRevocation,
  gateUtsSocketFrame,
  hasUtsSocketHeaders,
  nextUtsLivenessAlarm,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketRecheckDue,
  utsSocketRecordFromHeaders,
  utsSocketRecordFromLiveness,
  utsSocketUncheckedGap,
  type UtsSocketLivenessState,
  type UtsSessionRecord,
} from '../uts-socket';
import type { ServerMessage } from '../types';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

/** Seconds a client waits before retrying a socket whose UTS revocation check could not run. */
const UNAVAILABLE_RETRY_AFTER_SECONDS = '5';

/** Monotonic timestamp of the last user-wide socket revocation. */
const REVOCATION_WATERMARK_KEY = 'revokedAllAt';

function parseMintedAt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

type SerializedState = UtsSocketLivenessState & {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
};

type SocketState = UtsSocketLivenessState & {
  contexts: Set<string>;
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
};

export class UserSessionDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.hasContext);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly deviceAdmission = createDeviceSocketAdmission('event-service');
  private readonly utsRechecks = new WeakMap<WebSocket, Promise<boolean>>();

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

      const url = new URL(request.url);
      const deviceSessionId = url.searchParams.get('deviceSessionId');
      const watermarkRejects = (): boolean => {
        const revokedAllAt = this.ctx.storage.kv.get<unknown>(REVOCATION_WATERMARK_KEY);
        if (typeof revokedAllAt !== 'number') return false;
        const mintedAt = parseMintedAt(url.searchParams.get('mintedAt'));
        return mintedAt === null || mintedAt <= revokedAllAt;
      };
      if (watermarkRejects()) {
        logger.debug('fetch: rejecting ticket minted before revocation');
        return new Response('Unauthorized', { status: 401 });
      }

      const utsSession = utsSocketRecordFromHeaders(request.headers);
      if (utsSession === null && hasUtsSocketHeaders(request.headers)) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (utsSession !== null) {
        if (utsSession.sub !== (this.ctx.id.name ?? '')) {
          logger.debug('fetch: rejecting UTS session bound to another user');
          return new Response('Unauthorized', { status: 401 });
        }
        if (utsSession.expiresAt * 1000 <= Date.now()) {
          logger.debug('fetch: rejecting expired UTS ticket');
          return new Response('Unauthorized', { status: 401 });
        }
      }

      const accept = () => {
        if (watermarkRejects()) {
          logger.debug('fetch: rejecting ticket minted before revocation');
          return new Response('Unauthorized', { status: 401 });
        }
        if (utsSession !== null && utsSession.expiresAt * 1000 <= Date.now()) {
          logger.debug('fetch: rejecting expired UTS ticket');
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
          ...(utsSession ? utsSocketLiveness(utsSession) : {}),
        } satisfies SerializedState);

        logger.debug('fetch: accepted websocket');
        return new Response(null, { status: 101, webSocket: client });
      };

      const admitUts = async (record: UtsSessionRecord): Promise<Response | null> => {
        const outcome = await checkUtsSocketRevocation(
          eventServiceUserGate,
          this.env,
          promise => this.ctx.waitUntil(promise),
          record
        );
        if (outcome === 'live') return null;
        if (outcome === 'revoked') {
          logger.debug('fetch: rejecting revoked UTS session');
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response('Service temporarily unavailable', {
          status: 503,
          headers: { 'retry-after': UNAVAILABLE_RETRY_AFTER_SECONDS },
        });
      };

      const admit = async (): Promise<Response> => {
        if (utsSession !== null) {
          const refused = await admitUts(utsSession);
          if (refused !== null) return refused;
        }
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
      };

      const response = await admit();
      if (response.status === 101 && utsSession !== null) await this.scheduleUtsAlarm();
      return response;
    });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      if (typeof rawMessage !== 'string') return;
      if (!(await this.ensureUtsLiveness(ws))) return;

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
      const candidates = sockets.filter(ws => this.getState(ws).contexts.has(context));
      const liveness = await Promise.allSettled(candidates.map(ws => this.ensureUtsLiveness(ws)));
      let delivered = false;

      for (let index = 0; index < candidates.length; index++) {
        const outcome = liveness[index];
        if (outcome.status !== 'fulfilled' || !outcome.value) continue;
        const ws = candidates[index];
        const state = this.getState(ws);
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
      const sockets = this.ctx.getWebSockets();
      const liveness = await Promise.allSettled(sockets.map(ws => this.ensureUtsLiveness(ws)));
      let present = false;
      for (let index = 0; index < sockets.length; index++) {
        const outcome = liveness[index];
        if (outcome.status !== 'fulfilled' || !outcome.value) continue;
        if (this.getState(sockets[index]).contexts.has(context)) {
          present = true;
          break;
        }
      }
      logger.debug('hasContext', { present });
      return present;
    });
  }

  async alarm(): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.alarm' }, async () => {
      configureDevLogging(this.env);
      try {
        await Promise.allSettled(this.ctx.getWebSockets().map(ws => this.ensureUtsLiveness(ws)));
      } finally {
        await this.scheduleUtsAlarm();
      }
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
    const previous = this.ctx.storage.kv.get<unknown>(REVOCATION_WATERMARK_KEY);
    const previousAt = typeof previous === 'number' ? previous : 0;
    this.ctx.storage.kv.put(REVOCATION_WATERMARK_KEY, Math.max(previousAt, Date.now()));
    this.deviceAdmission.close();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      ws.close(1000, 'device session revoked');
    }
    return sockets.length;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  /**
   * Enforce a UTS socket's lifetime and revocation state before any frame crosses it.
   * A due revocation recheck is awaited; expired or revoked sockets close with 1008, and a
   * socket whose check could not run or has gone unchecked too long closes with 1013.
   */
  private async ensureUtsLiveness(ws: WebSocket): Promise<boolean> {
    const state = this.getState(ws);
    if (state.utsSid === undefined) return true;
    if (ws.readyState !== WebSocket.OPEN) return false;
    const now = Date.now();
    if (utsSocketAuthorizationExpired(state, now)) {
      closeWebSocketQuietly(ws, 1008, 'Session expired');
      return false;
    }
    if (utsSocketUncheckedGap(state, now)) {
      closeWebSocketQuietly(ws, UTS_SOCKET_RETRY_CLOSE_CODE, 'Session revalidation required');
      return false;
    }
    if (!utsSocketRecheckDue(state, now)) return true;

    const existing = this.utsRechecks.get(ws);
    if (existing !== undefined) return existing;
    const record = utsSocketRecordFromLiveness(state);
    const pending = (async () => {
      if (record === null) {
        closeWebSocketQuietly(ws, 1008, 'Session expired');
        return false;
      }
      const result = await gateUtsSocketFrame(state, () =>
        checkUtsSocketRevocation(
          eventServiceUserGate,
          this.env,
          promise => this.ctx.waitUntil(promise),
          record
        )
      );
      if (result.action === 'close') {
        closeWebSocketQuietly(ws, result.closeCode, result.reason);
        return false;
      }
      if (ws.readyState !== WebSocket.OPEN) return false;
      if (result.patch.utsRevocationCheckedAt !== undefined) {
        const latest = this.getState(ws);
        this.saveState(ws, {
          ...latest,
          utsRevocationCheckedAt: result.patch.utsRevocationCheckedAt,
        });
      }
      return true;
    })().finally(() => this.utsRechecks.delete(ws));
    this.utsRechecks.set(ws, pending);
    return pending;
  }

  private async scheduleUtsAlarm(): Promise<void> {
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const state = this.getState(ws);
      if (state.utsSid === undefined) continue;
      const at = nextUtsLivenessAlarm(state);
      if (at !== null && (next === null || at < next)) next = at;
    }
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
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

  private saveState(ws: WebSocket, state: SocketState): void {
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
