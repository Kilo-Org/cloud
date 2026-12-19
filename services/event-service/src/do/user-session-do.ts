import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { clientMessageSchema, MAX_CONTEXTS } from '@kilocode/event-service';
import { z } from 'zod';
import { configureDevLogging, logger, withLogTags } from '../util/logger';
import type { ServerMessage } from '../types';
import {
  eventServiceGateEnv,
  eventServiceUserGate,
  parseUtsSocketHeaders,
  type BearerAuthEnv,
  type UtsSessionMetadata,
} from '../auth';

/** Number of unacked events before a socket is closed as a zombie. */
const UNACKED_THRESHOLD = 1000;

/** Close code for a socket that fell too far behind on acknowledgements. */
const ZOMBIE_CLOSE_CODE = 4002;

/** How often an open UTS socket is rechecked against the revocation feed. */
const UTS_RECHECK_INTERVAL_MS = 30_000;

/** The longest a UTS socket may go without a confirmed revocation-feed check. */
const UTS_MAX_UNCHECKED_GAP_MS = 5 * 60_000;

/** The longest a UTS session may stay authorized on one socket, even with a longer token. */
const UTS_MAX_AUTHORIZATION_MS = 12 * 60 * 60_000;

const UTS_REVOKED_CLOSE_CODE = 1008;
const UTS_RETRY_CLOSE_CODE = 1013;
const UTS_RETRY_AFTER_SECONDS = 5;

const utsSocketMetadataSchema = z
  .object({
    sub: z.string().min(1),
    sid: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
    kid: z.string().min(1).optional(),
    authorizedAt: z.number().int().nonnegative(),
    revocationCheckedAt: z.number().int().nonnegative(),
  })
  .refine(session => session.expiresAt > session.issuedAt);

type UtsSocketMetadata = UtsSessionMetadata & {
  authorizedAt: number;
  revocationCheckedAt: number;
};

type UtsCheckOutcome =
  | { kind: 'ok'; checkedAt: number }
  | { kind: 'denied' }
  | { kind: 'unavailable'; retryAfterSeconds: number };

type SerializedState = {
  contexts: string[];
  seq: number;
  acked: number;
  ackReceived: boolean;
  deviceSessionId?: string;
  utsSession?: UtsSocketMetadata;
};

export class UserSessionDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.hasContext);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly deviceAdmission = createDeviceSocketAdmission('event-service');
  private readonly utsRefreshes = new WeakMap<WebSocket, Promise<UtsCheckOutcome>>();
  private readonly closingSockets = new WeakSet<WebSocket>();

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

      const utsHeaders = parseUtsSocketHeaders(request.headers);
      if (utsHeaders.kind === 'invalid') {
        logger.debug('fetch: rejecting malformed uts headers');
        return new Response('Unauthorized', { status: 401 });
      }
      let utsSession: UtsSocketMetadata | undefined;
      if (utsHeaders.kind === 'ok') {
        const now = Date.now();
        const userId = this.ctx.id.name ?? '';
        const { session, checkedAt } = utsHeaders;
        if (
          userId === '' ||
          session.sub !== userId ||
          session.expiresAt * 1000 <= now ||
          checkedAt > now + UTS_RECHECK_INTERVAL_MS ||
          now - checkedAt > UTS_MAX_UNCHECKED_GAP_MS
        ) {
          logger.debug('fetch: rejecting invalid uts session confirmation');
          return new Response('Unauthorized', { status: 401 });
        }
        utsSession = { ...session, authorizedAt: now, revocationCheckedAt: checkedAt };
      }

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
          ...(utsSession ? { utsSession } : {}),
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
      if (response.status === 101 && utsSession) await this.syncUtsAlarm();
      return response;
    });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.webSocketMessage' }, async () => {
      configureDevLogging(this.env);
      const access = await this.ensureUtsSocketAuthorized(ws);
      if (!access.allowed) {
        if (access.closed) await this.syncUtsAlarm();
        return;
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
  // we only keep the UTS alarm in step with the remaining sockets.
  async webSocketClose(ws?: WebSocket): Promise<void> {
    if (ws) this.closingSockets.add(ws);
    await this.syncUtsAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.closeSocket(ws, 1011, 'WebSocket error');
    await this.syncUtsAlarm();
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
      let closedAny = false;

      for (const ws of sockets) {
        const state = this.getState(ws);
        if (!state.contexts.has(context)) continue;

        const access = await this.ensureUtsSocketAuthorized(ws);
        if (!access.allowed) {
          if (access.closed) closedAny = true;
          continue;
        }

        const latest = this.getState(ws);
        latest.seq += 1;
        this.saveState(ws, latest);

        const message = {
          type: 'event',
          context,
          event,
          payload,
          seq: latest.seq,
        } satisfies ServerMessage;
        const text = JSON.stringify(message);

        try {
          ws.send(text);
          delivered = true;
        } catch {
          // Connection dead — hibernation will clean up
        }

        this.checkZombieClose(ws, latest);
      }
      if (closedAny) await this.syncUtsAlarm();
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
        if (state.utsSession !== undefined && !this.utsSocketUsableAt(state, now)) continue;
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
      this.closeSocket(ws, 1000, 'device session revoked');
      closed++;
    }
    await this.syncUtsAlarm();
    return closed;
  }

  /** Close every live socket for the user, including legacy sockets with no device identity. */
  async closeAllSockets(): Promise<number> {
    this.deviceAdmission.close();
    const sockets = [...this.ctx.getWebSockets()];
    for (const ws of sockets) {
      this.closeSocket(ws, 1000, 'device session revoked');
    }
    await this.syncUtsAlarm();
    return sockets.length;
  }

  /** Recheck every open UTS socket's expiry and revocation; evict idle expired or revoked ones. */
  async alarm(): Promise<void> {
    return withLogTags({ source: 'UserSessionDO.alarm' }, async () => {
      configureDevLogging(this.env);
      for (const ws of [...this.ctx.getWebSockets()]) {
        const raw = this.readRawState(ws);
        if (this.parseUtsAttachment(raw).kind !== 'ok') continue;
        await this.ensureUtsSocketAuthorized(ws);
      }
      await this.syncUtsAlarm();
    });
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private async ensureUtsSocketAuthorized(
    ws: WebSocket
  ): Promise<{ allowed: boolean; closed: boolean }> {
    const raw = this.readRawState(ws);
    const attachment = this.parseUtsAttachment(raw);
    if (attachment.kind === 'legacy') return { allowed: true, closed: false };
    if (attachment.kind === 'invalid') {
      this.closeSocket(ws, UTS_REVOKED_CLOSE_CODE, 'invalid uts session');
      return { allowed: false, closed: true };
    }

    let session = attachment.session;
    const now = Date.now();
    const invalid = this.utsSocketProblem(session, now);
    if (invalid !== null) {
      this.closeSocket(
        ws,
        UTS_REVOKED_CLOSE_CODE,
        invalid === 'expired' ? 'uts session expired' : 'invalid uts session'
      );
      return { allowed: false, closed: true };
    }

    const held = await this.checkUtsRecord(session, 'held-only');
    if (held.kind === 'denied') {
      this.closeSocket(ws, UTS_REVOKED_CLOSE_CODE, 'uts session revoked');
      return { allowed: false, closed: true };
    }

    const uncheckedFor = now - session.revocationCheckedAt;
    if (uncheckedFor >= UTS_RECHECK_INTERVAL_MS || uncheckedFor > UTS_MAX_UNCHECKED_GAP_MS) {
      const refreshed = await this.recheckUtsFeed(ws, session);
      if (refreshed.kind === 'denied') {
        this.closeSocket(ws, UTS_REVOKED_CLOSE_CODE, 'uts session revoked');
        return { allowed: false, closed: true };
      }
      if (refreshed.kind === 'unavailable') {
        this.closeSocket(ws, UTS_RETRY_CLOSE_CODE, 'uts revocation check unavailable');
        return { allowed: false, closed: true };
      }
      session = { ...session, revocationCheckedAt: refreshed.checkedAt };
      this.persistUtsSession(ws, session);
      const after = Date.now();
      const expired = this.utsSocketProblem(session, after);
      if (expired !== null) {
        this.closeSocket(
          ws,
          UTS_REVOKED_CLOSE_CODE,
          expired === 'expired' ? 'uts session expired' : 'invalid uts session'
        );
        return { allowed: false, closed: true };
      }
    }

    return { allowed: true, closed: false };
  }

  private recheckUtsFeed(ws: WebSocket, session: UtsSocketMetadata): Promise<UtsCheckOutcome> {
    const existing = this.utsRefreshes.get(ws);
    if (existing !== undefined) return existing;
    const promise = this.checkUtsRecord(session, 'refresh').finally(() => {
      if (this.utsRefreshes.get(ws) === promise) this.utsRefreshes.delete(ws);
    });
    this.utsRefreshes.set(ws, promise);
    return promise;
  }

  private async checkUtsRecord(
    session: UtsSocketMetadata,
    feed: 'refresh' | 'held-only'
  ): Promise<UtsCheckOutcome> {
    const env = this.env as unknown as BearerAuthEnv;
    let gateEnv: ReturnType<typeof eventServiceGateEnv>;
    try {
      gateEnv = eventServiceGateEnv(env);
    } catch {
      return { kind: 'unavailable', retryAfterSeconds: UTS_RETRY_AFTER_SECONDS };
    }
    const waitUntil = (promise: Promise<unknown>) => {
      try {
        this.ctx.waitUntil(promise);
      } catch {
        void promise.catch(() => undefined);
      }
    };
    try {
      const record = { sub: session.sub, sid: session.sid, issuedAt: session.issuedAt };
      const result =
        session.kid !== undefined
          ? await eventServiceUserGate.checkTokenRecord(
              { ...record, kid: session.kid },
              gateEnv,
              waitUntil,
              feed
            )
          : await eventServiceUserGate.checkSession(record, gateEnv, { waitUntil, feed });
      if (!result.ok) {
        if (result.status === 401) return { kind: 'denied' };
        return {
          kind: 'unavailable',
          retryAfterSeconds: result.retryAfterSeconds ?? UTS_RETRY_AFTER_SECONDS,
        };
      }
      if (
        feed === 'refresh' &&
        (typeof result.feedHeadAt !== 'number' || !Number.isFinite(result.feedHeadAt))
      ) {
        return { kind: 'unavailable', retryAfterSeconds: UTS_RETRY_AFTER_SECONDS };
      }
      return { kind: 'ok', checkedAt: Date.now() };
    } catch {
      return { kind: 'unavailable', retryAfterSeconds: UTS_RETRY_AFTER_SECONDS };
    }
  }

  private async syncUtsAlarm(): Promise<void> {
    const now = Date.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      if (this.closingSockets.has(ws) || ws.readyState === 2 || ws.readyState === 3) continue;
      const raw = this.readRawState(ws);
      if (raw?.utsSession === undefined) continue;
      const attachment = this.parseUtsAttachment(raw);
      if (attachment.kind !== 'ok') continue;
      const session = attachment.session;
      const deadline = Math.min(
        session.authorizedAt + UTS_MAX_AUTHORIZATION_MS,
        session.expiresAt * 1000
      );
      const recheckAt = session.revocationCheckedAt + UTS_RECHECK_INTERVAL_MS;
      const candidate = Math.min(recheckAt, deadline);
      next = next === null ? candidate : Math.min(next, candidate);
    }
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(next, now));
  }

  private parseUtsAttachment(
    raw: SerializedState | null
  ): { kind: 'legacy' } | { kind: 'invalid' } | { kind: 'ok'; session: UtsSocketMetadata } {
    if (raw === null || raw.utsSession === undefined) return { kind: 'legacy' };
    const parsed = utsSocketMetadataSchema.safeParse(raw.utsSession);
    return parsed.success ? { kind: 'ok', session: parsed.data } : { kind: 'invalid' };
  }

  private utsSocketProblem(session: UtsSocketMetadata, now: number): 'invalid' | 'expired' | null {
    if (
      session.revocationCheckedAt > now + UTS_RECHECK_INTERVAL_MS ||
      session.authorizedAt > now + UTS_RECHECK_INTERVAL_MS
    ) {
      return 'invalid';
    }
    const deadline = Math.min(
      session.authorizedAt + UTS_MAX_AUTHORIZATION_MS,
      session.expiresAt * 1000
    );
    return now >= deadline ? 'expired' : null;
  }

  private utsSocketUsableAt(state: { utsSession?: unknown }, now: number): boolean {
    const parsed = utsSocketMetadataSchema.safeParse(state.utsSession);
    if (!parsed.success) return false;
    if (this.utsSocketProblem(parsed.data, now) !== null) return false;
    return now - parsed.data.revocationCheckedAt <= UTS_MAX_UNCHECKED_GAP_MS;
  }

  private persistUtsSession(ws: WebSocket, session: UtsSocketMetadata): void {
    const state = this.getState(ws);
    state.utsSession = session;
    this.saveState(ws, state);
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    this.closingSockets.add(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Connection already dead — hibernation will clean up
    }
  }

  private readRawState(ws: WebSocket): SerializedState | null {
    try {
      return (ws.deserializeAttachment() as SerializedState | null) ?? null;
    } catch {
      return null;
    }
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
      this.closeSocket(ws, ZOMBIE_CLOSE_CODE, 'too many unacked events');
    }
  }

  private getState(ws: WebSocket): {
    contexts: Set<string>;
    seq: number;
    acked: number;
    ackReceived: boolean;
    deviceSessionId?: string;
    utsSession?: UtsSocketMetadata;
  } {
    const raw = this.readRawState(ws);
    return {
      contexts: new Set(raw?.contexts ?? []),
      seq: raw?.seq ?? 0,
      acked: raw?.acked ?? 0,
      ackReceived: raw?.ackReceived ?? false,
      ...(raw?.deviceSessionId ? { deviceSessionId: raw.deviceSessionId } : {}),
      ...(raw?.utsSession !== undefined ? { utsSession: raw.utsSession } : {}),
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
      utsSession?: UtsSocketMetadata;
    }
  ): void {
    ws.serializeAttachment({
      contexts: [...state.contexts],
      seq: state.seq,
      acked: state.acked,
      ackReceived: state.ackReceived,
      ...(state.deviceSessionId ? { deviceSessionId: state.deviceSessionId } : {}),
      ...(state.utsSession !== undefined ? { utsSession: state.utsSession } : {}),
    } satisfies SerializedState);
  }
}
