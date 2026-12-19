import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS } from '@kilocode/event-service';
import {
  checkUtsSession,
  isFreshUtsFeedHead,
  type BearerAuthEnv,
  type UtsSessionCheckResult,
  type UtsSessionMetadata,
  utsSessionSchema,
  UTS_MAX_AUTHORIZATION_MS,
  UTS_REVOCATION_FRESHNESS_MS,
  UTS_SESSION_QUERY_PARAM_ALIASES,
} from '../auth';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import type { ServerMessage } from '../types';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

/** How far a token's issued-at may be in the future before the metadata is refused. */
const UTS_FUTURE_SKEW_MS = 60_000;

const UTS_RETRY_AFTER_FALLBACK_SECONDS = 5;
const UTS_POLICY_CLOSE_CODE = 1008;
const UTS_UNCONFIRMABLE_CLOSE_CODE = 1013;

type SerializedState = {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
  utsSession?: UtsSessionMetadata;
  utsAuthorizedAt?: number;
  utsCheckBy?: number;
  utsRetryAt?: number;
};

type SocketState = {
  contexts: Set<string>;
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
  utsSession?: UtsSessionMetadata;
  utsAuthorizedAt?: number;
  utsCheckBy?: number;
  utsRetryAt?: number;
};

type UtsDeadlines = {
  session: UtsSessionMetadata;
  hardDeadline: number;
  checkBy: number;
};

function queryParam(params: URLSearchParams, names: readonly string[]): string | null {
  for (const name of names) {
    const value = params.get(name);
    if (value !== null) return value;
  }
  return null;
}

function parseIntegerParam(raw: string | null): number | null {
  if (raw === null || !/^(0|[1-9]\d*)$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export class UserSessionDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.hasContext);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly deviceAdmission = createDeviceSocketAdmission('event-service');
  private alarmUpdate: Promise<void> = Promise.resolve();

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
      const uts = this.readUtsParameters(url.searchParams);
      if (uts === 'invalid') {
        logger.debug('fetch: rejecting invalid UTS session parameters');
        return new Response('Unauthorized', { status: 401 });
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
          ...(uts
            ? {
                utsSession: uts.session,
                utsAuthorizedAt: uts.authorizedAt,
                utsCheckBy: uts.checkBy,
              }
            : {}),
        } satisfies SerializedState);

        logger.debug('fetch: accepted websocket');
        return new Response(null, { status: 101, webSocket: client });
      };
      if (!deviceSessionId) {
        const response = accept();
        if (uts) await this.rescheduleAlarm();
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
      if (response.status === 101 && uts) {
        await this.rescheduleAlarm();
      }
      return response;
    });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      if (!(await this.ensureUtsSocket(ws, Date.now()))) return;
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
  // accepted WebSocket. The hibernation runtime handles attachment cleanup;
  // remove any alarm this socket was holding for its UTS deadlines.
  async webSocketClose(): Promise<void> {
    await this.rescheduleAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011, 'WebSocket error');
    await this.rescheduleAlarm();
  }

  async alarm(): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.alarm' }, async () => {
      configureDevLogging(this.env);
      for (const ws of this.ctx.getWebSockets()) {
        if (ws.readyState !== 1) continue;
        await this.ensureUtsSocket(ws, Date.now());
      }
      await this.rescheduleAlarm();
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
        if (!(await this.ensureUtsSocket(ws, Date.now()))) continue;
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
    return withLogTags({ source: 'UserSessionDO.hasContext' }, () => {
      configureDevLogging(this.env);
      logger.setTags({ userId: this.ctx.id.name, context });
      let present = false;
      const now = Date.now();
      for (const ws of this.ctx.getWebSockets()) {
        const state = this.getState(ws);
        if (!state.contexts.has(context)) continue;
        const deadlines = this.utsDeadlines(state);
        if (deadlines === 'invalid') continue;
        if (deadlines !== null && (now >= deadlines.hardDeadline || now >= deadlines.checkBy)) {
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
      ws.close(1000, 'device session revoked');
      closed++;
    }
    await this.rescheduleAlarm();
    return closed;
  }

  /** Close every live socket for the user, including legacy sockets with no device identity. */
  async closeAllSockets(): Promise<number> {
    this.deviceAdmission.close();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      ws.close(1000, 'device session revoked');
    }
    await this.rescheduleAlarm();
    return sockets.length;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private readUtsParameters(
    params: URLSearchParams
  ):
    | { session: UtsSessionMetadata; authorizedAt: number; checkBy: number; hardDeadline: number }
    | null
    | 'invalid' {
    const present = Object.values(UTS_SESSION_QUERY_PARAM_ALIASES).some(names =>
      names.some(name => params.has(name))
    );
    if (!present) return null;

    const sub = queryParam(params, UTS_SESSION_QUERY_PARAM_ALIASES.sub);
    const sid = queryParam(params, UTS_SESSION_QUERY_PARAM_ALIASES.sid);
    const issuedAt = parseIntegerParam(
      queryParam(params, UTS_SESSION_QUERY_PARAM_ALIASES.issuedAt)
    );
    const expiresAt = parseIntegerParam(
      queryParam(params, UTS_SESSION_QUERY_PARAM_ALIASES.expiresAt)
    );
    const kid = queryParam(params, UTS_SESSION_QUERY_PARAM_ALIASES.kid);
    const feedHeadAt = parseIntegerParam(
      queryParam(params, UTS_SESSION_QUERY_PARAM_ALIASES.feedHeadAt)
    );
    if (
      sub === null ||
      sid === null ||
      issuedAt === null ||
      expiresAt === null ||
      feedHeadAt === null
    ) {
      return 'invalid';
    }

    const parsed = utsSessionSchema.safeParse({
      sub,
      sid,
      issuedAt,
      expiresAt,
      ...(kid !== null ? { kid } : {}),
    });
    if (!parsed.success) return 'invalid';

    const now = Date.now();
    if (parsed.data.sub !== this.ctx.id.name) return 'invalid';
    if (parsed.data.expiresAt * 1000 <= now) return 'invalid';
    if (parsed.data.issuedAt * 1000 > now + UTS_FUTURE_SKEW_MS) return 'invalid';
    if (!isFreshUtsFeedHead(feedHeadAt, now)) return 'invalid';

    return {
      session: parsed.data,
      authorizedAt: now,
      checkBy: feedHeadAt + UTS_REVOCATION_FRESHNESS_MS,
      hardDeadline: Math.min(now + UTS_MAX_AUTHORIZATION_MS, parsed.data.expiresAt * 1000),
    };
  }

  private utsDeadlines(state: SocketState): UtsDeadlines | null | 'invalid' {
    if (state.utsSession === undefined) return null;
    const parsed = utsSessionSchema.safeParse(state.utsSession);
    if (!parsed.success) return 'invalid';
    if (
      typeof state.utsAuthorizedAt !== 'number' ||
      !Number.isFinite(state.utsAuthorizedAt) ||
      typeof state.utsCheckBy !== 'number' ||
      !Number.isFinite(state.utsCheckBy) ||
      (state.utsRetryAt !== undefined &&
        (typeof state.utsRetryAt !== 'number' || !Number.isFinite(state.utsRetryAt)))
    ) {
      return 'invalid';
    }
    return {
      session: parsed.data,
      hardDeadline: Math.min(
        state.utsAuthorizedAt + UTS_MAX_AUTHORIZATION_MS,
        parsed.data.expiresAt * 1000
      ),
      checkBy: state.utsCheckBy,
    };
  }

  private closeUtsSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed — hibernation will clean up.
    }
  }

  private async ensureUtsSocket(ws: WebSocket, now: number): Promise<boolean> {
    const state = this.getState(ws);
    const deadlines = this.utsDeadlines(state);
    if (deadlines === null) return true;
    if (deadlines === 'invalid') {
      this.closeUtsSocket(ws, UTS_POLICY_CLOSE_CODE, 'uts session invalid');
      await this.rescheduleAlarm();
      return false;
    }
    if (now >= deadlines.hardDeadline) {
      this.closeUtsSocket(ws, UTS_POLICY_CLOSE_CODE, 'uts session expired');
      await this.rescheduleAlarm();
      return false;
    }
    if (now < deadlines.checkBy) return true;

    if (state.utsRetryAt !== undefined && now < state.utsRetryAt) {
      this.closeUtsSocket(ws, UTS_UNCONFIRMABLE_CLOSE_CODE, 'uts session unconfirmed');
      await this.rescheduleAlarm();
      return false;
    }

    let result: UtsSessionCheckResult;
    try {
      result = await checkUtsSession(deadlines.session, this.env as unknown as BearerAuthEnv, {
        feed: 'refresh',
        waitUntil: work => this.ctx.waitUntil(work),
      });
    } catch {
      result = {
        ok: false,
        status: 503,
        reason: 'revocation_unavailable',
        retryAfterSeconds: UTS_RETRY_AFTER_FALLBACK_SECONDS,
      };
    }

    // Another invocation may have mutated or closed this socket while the feed check was in flight.
    if (ws.readyState !== 1) {
      await this.rescheduleAlarm();
      return false;
    }
    const current = this.getState(ws);
    const currentDeadlines = this.utsDeadlines(current);
    if (currentDeadlines === null || currentDeadlines === 'invalid') {
      this.closeUtsSocket(ws, UTS_POLICY_CLOSE_CODE, 'uts session invalid');
      await this.rescheduleAlarm();
      return false;
    }
    const checkedAt = Date.now();
    if (checkedAt >= currentDeadlines.hardDeadline) {
      this.closeUtsSocket(ws, UTS_POLICY_CLOSE_CODE, 'uts session expired');
      await this.rescheduleAlarm();
      return false;
    }

    if (result.ok) {
      const feedHeadAt = result.feedHeadAt;
      if (feedHeadAt === undefined || !isFreshUtsFeedHead(feedHeadAt, checkedAt)) {
        current.utsRetryAt = checkedAt + UTS_RETRY_AFTER_FALLBACK_SECONDS * 1000;
        this.saveState(ws, current);
        this.closeUtsSocket(ws, UTS_UNCONFIRMABLE_CLOSE_CODE, 'uts session unconfirmed');
        await this.rescheduleAlarm();
        return false;
      }
      const nextCheckBy = feedHeadAt + UTS_REVOCATION_FRESHNESS_MS;
      current.utsCheckBy =
        typeof current.utsCheckBy === 'number' && current.utsCheckBy > nextCheckBy
          ? current.utsCheckBy
          : nextCheckBy;
      delete current.utsRetryAt;
      this.saveState(ws, current);
      await this.rescheduleAlarm();
      return true;
    }

    if (result.status === 401) {
      this.closeUtsSocket(ws, UTS_POLICY_CLOSE_CODE, 'uts session revoked');
      await this.rescheduleAlarm();
      return false;
    }

    const retryAfterSeconds = result.retryAfterSeconds ?? UTS_RETRY_AFTER_FALLBACK_SECONDS;
    current.utsRetryAt = checkedAt + retryAfterSeconds * 1000;
    this.saveState(ws, current);
    this.closeUtsSocket(ws, UTS_UNCONFIRMABLE_CLOSE_CODE, 'uts session unconfirmed');
    await this.rescheduleAlarm();
    return false;
  }

  private rescheduleAlarm(): Promise<void> {
    const nextUpdate = this.alarmUpdate.then(
      () => this.applyAlarmSchedule(),
      () => this.applyAlarmSchedule()
    );
    this.alarmUpdate = nextUpdate.then(
      () => undefined,
      () => undefined
    );
    return nextUpdate;
  }

  private async applyAlarmSchedule(): Promise<void> {
    const now = Date.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const deadlines = this.utsDeadlines(this.getState(ws));
      if (deadlines === null || deadlines === 'invalid') continue;
      for (const deadline of [deadlines.hardDeadline, deadlines.checkBy]) {
        if (next === null || deadline < next) next = deadline;
      }
    }
    const existing = await this.ctx.storage.getAlarm();
    if (next === null) {
      if (existing !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const target = Math.max(next, now);
    if (existing === null || target < existing) await this.ctx.storage.setAlarm(target);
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
      ...(raw?.utsSession ? { utsSession: raw.utsSession } : {}),
      ...(typeof raw?.utsAuthorizedAt === 'number' ? { utsAuthorizedAt: raw.utsAuthorizedAt } : {}),
      ...(typeof raw?.utsCheckBy === 'number' ? { utsCheckBy: raw.utsCheckBy } : {}),
      ...(typeof raw?.utsRetryAt === 'number' ? { utsRetryAt: raw.utsRetryAt } : {}),
    };
  }

  private saveState(ws: WebSocket, state: SocketState): void {
    ws.serializeAttachment({
      contexts: [...state.contexts],
      seq: state.seq,
      acked: state.acked,
      ackReceived: state.ackReceived,
      ...(state.deviceSessionId ? { deviceSessionId: state.deviceSessionId } : {}),
      ...(state.utsSession ? { utsSession: state.utsSession } : {}),
      ...(state.utsAuthorizedAt !== undefined ? { utsAuthorizedAt: state.utsAuthorizedAt } : {}),
      ...(state.utsCheckBy !== undefined ? { utsCheckBy: state.utsCheckBy } : {}),
      ...(state.utsRetryAt !== undefined ? { utsRetryAt: state.utsRetryAt } : {}),
    } satisfies SerializedState);
  }
}
