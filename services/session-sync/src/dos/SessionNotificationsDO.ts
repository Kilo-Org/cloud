import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';

import type { Env } from '../env';
import { LIVE_LIMITS, reconnectHint, send, socketProtocol, socketTicket } from '../live/protocol';
import { closeWebSocketQuietly as closeSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import {
  LiveTicketError,
  sameTicket,
  ticketSchema,
  verifyLiveTicket,
  verifyTicket,
  type LiveTicket,
} from '../live/ticket';
import {
  NOTIFICATION_SOCKET_CONTRACT,
  sessionNotificationBatchSchema,
  sessionNotificationSchema,
  type SessionNotification,
} from '../notifications/protocol';
import { userIDSchema } from '../protocol';

const attachmentSchema = z.object({
  ticket: ticketSchema.refine(
    ticket =>
      ticket.aud === NOTIFICATION_SOCKET_CONTRACT.audience &&
      ticket.role === NOTIFICATION_SOCKET_CONTRACT.role
  ),
  rateAt: z.number(),
  rateCount: z.number().int(),
  closed: z.boolean(),
});
type Attachment = z.infer<typeof attachmentSchema>;
const frameSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('reauth'), ticket: z.string().min(1).max(8192) }),
  z.strictObject({ type: z.literal('ping') }),
]);
const publishSchema = z.strictObject({ userID: userIDSchema, event: sessionNotificationSchema });
const publishBatchSchema = z.strictObject({
  userID: userIDSchema,
  events: sessionNotificationBatchSchema,
});
const encoder = new TextEncoder();

function name(userID: string): string {
  return JSON.stringify(['notifications', userID]);
}

export class SessionNotificationsDO extends DurableObject<Env> {
  private attachments = new Map<WebSocket, Attachment>();
  private alarmAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      for (const ws of ctx.getWebSockets()) {
        let value: unknown;
        try {
          value = ws.deserializeAttachment();
        } catch {
          value = undefined;
        }
        const saved = attachmentSchema.safeParse(value);
        if (saved.success && !saved.data.closed) {
          this.attachments.set(ws, saved.data);
        } else {
          closeSocketQuietly(
            ws,
            saved.success ? 1000 : 1008,
            saved.success ? 'Connection already closed' : 'Invalid connection metadata'
          );
        }
      }
      this.alarmAt = await ctx.storage.getAlarm();
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const token = socketTicket(request);
    let ticket: LiveTicket | undefined;
    try {
      ticket = token
        ? await verifyTicket(
            token,
            this.env,
            NOTIFICATION_SOCKET_CONTRACT.audience,
            this.ctx,
            'upgrade'
          )
        : undefined;
    } catch (error) {
      if (!(error instanceof LiveTicketError)) throw error;
      return Response.json(
        { error: { code: error.code, message: error.message } },
        { status: error.status, headers: { 'cache-control': 'no-store' } }
      );
    }
    if (
      !ticket ||
      ticket.role !== NOTIFICATION_SOCKET_CONTRACT.role ||
      !this.matches(ticket.userID)
    ) {
      return new Response('Invalid notification ticket', { status: 401 });
    }
    const connections = this.connections();
    if (connections.length >= LIVE_LIMITS.viewers) {
      return Response.json(
        { error: { code: 'service_overloaded', message: 'Notification connection limit reached' } },
        { status: 503, headers: { 'retry-after': '60' } }
      );
    }
    const state = attachmentSchema.parse({
      ticket,
      rateAt: Date.now(),
      rateCount: 0,
      closed: false,
    });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    this.saveAttachment(pair[1], state);
    this.control(pair[1], 'hello', this.lifetime(ticket));
    await this.schedule();
    const protocol = socketProtocol(request);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: protocol ? { 'sec-websocket-protocol': protocol } : undefined,
    });
  }

  publish(input: unknown): { delivered: number } {
    const { userID, event } = publishSchema.parse(input);
    if (!this.matches(userID)) throw new Error('Notification user does not match');
    return { delivered: this.broadcast([event]) };
  }

  publishBatch(input: unknown): { delivered: number } {
    const { userID, events } = publishBatchSchema.parse(input);
    if (!this.matches(userID)) throw new Error('Notification user does not match');
    return { delivered: this.broadcast(events) };
  }

  private broadcast(events: SessionNotification[]): number {
    const connections = this.connections();
    let delivered = 0;
    for (const event of events) {
      for (const [ws, state] of connections) {
        if (state.closed) continue;
        const tenant = state.ticket.tenant;
        if (tenant.type !== event.session.tenant.type || tenant.id !== event.session.tenant.id)
          continue;
        if (send(ws, event)) delivered++;
        else this.close(ws, state, 1011, 'Notification delivery failed');
      }
    }
    return delivered;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const state = this.attachment(ws);
    if (!state || state.closed) return;
    const now = Date.now();
    if (state.ticket.exp * 1000 <= now) {
      this.close(ws, state, 4001, 'Ticket expired');
      await this.schedule();
      return;
    }
    if (
      (typeof message === 'string' ? encoder.encode(message).byteLength : message.byteLength) > 8192
    ) {
      this.close(ws, state, 1009, 'Message too large');
      await this.schedule();
      return;
    }
    if (now - state.rateAt >= 60_000) {
      state.rateAt = now;
      state.rateCount = 0;
    }
    state.rateCount++;
    this.saveAttachment(ws, state);
    if (state.rateCount > LIVE_LIMITS.rates.viewer) {
      this.close(ws, state, 1008, 'Rate limit exceeded');
      await this.schedule();
      return;
    }
    let value: unknown;
    try {
      value = typeof message === 'string' ? JSON.parse(message) : undefined;
    } catch {
      value = undefined;
    }
    const frame = frameSchema.safeParse(value);
    if (!frame.success) {
      this.control(ws, 'error', { code: 'invalid_request' });
      return;
    }
    if (frame.data.type === 'ping') {
      this.control(ws, 'pong', {});
      return;
    }
    const expected = state.ticket;
    const verified = await verifyLiveTicket(frame.data.ticket, this.env, expected, this.ctx);
    const current = this.attachment(ws);
    if (!current || current.closed || current.ticket !== expected) return;
    const checkedAt = Date.now();
    if (current.ticket.exp * 1000 <= checkedAt) {
      this.close(ws, current, 4001, 'Ticket expired');
    } else if (!verified.ok) {
      if (verified.retryable) {
        this.control(ws, 'error', {
          code: 'auth_unavailable',
          message: 'Authentication is temporarily unavailable',
        });
      } else {
        this.close(ws, current, 1008, 'Invalid reauthorization');
      }
    } else if (
      !sameTicket(current.ticket, verified.ticket) ||
      verified.ticket.exp * 1000 <= checkedAt
    ) {
      this.close(ws, current, 1008, 'Invalid reauthorization');
    } else {
      const renewed = attachmentSchema.parse({ ...current, ticket: verified.ticket });
      this.saveAttachment(ws, renewed);
      this.control(ws, 'reauthorized', this.lifetime(verified.ticket));
    }
    await this.schedule();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const state = this.attachment(ws);
    if (state) this.close(ws, state, 1000, 'Connection closed');
    await this.schedule();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const state = this.attachment(ws);
    if (state) this.close(ws, state, 1011, 'Transport unavailable');
    await this.schedule();
  }

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    await this.schedule();
  }

  private matches(userID: string): boolean {
    return this.ctx.id.equals(this.env.SESSION_NOTIFICATIONS_DO.idFromName(name(userID)));
  }

  private attachment(ws: WebSocket): Attachment | undefined {
    return this.attachments.get(ws);
  }

  private saveAttachment(ws: WebSocket, state: Attachment): void {
    ws.serializeAttachment(state);
    this.attachments.set(ws, state);
  }

  private connections(): Array<[WebSocket, Attachment]> {
    const active: Array<[WebSocket, Attachment]> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const state = this.attachment(ws);
      if (!state || state.closed) continue;
      if (state.ticket.exp * 1000 <= Date.now()) this.close(ws, state, 4001, 'Ticket expired');
      else active.push([ws, state]);
    }
    return active;
  }

  private close(ws: WebSocket, state: Attachment, code: number, reason: string): void {
    if (state.closed) return;
    state.closed = true;
    this.attachments.delete(ws);
    // Both calls can throw once the peer has closed: the marker is best effort, and a socket that
    // is already going away is left as it is so one dead socket never fails its siblings' close.
    try {
      ws.serializeAttachment(state);
    } catch {
      // The peer can close before this handler runs.
    }
    closeSocketQuietly(ws, code, reason);
  }

  private control(ws: WebSocket, type: string, body: unknown): void {
    send(ws, { version: 1, type, body });
  }

  private lifetime(ticket: LiveTicket) {
    return {
      expiresAt: new Date(ticket.exp * 1000).toISOString(),
      reauthAt: new Date(
        Math.max(Date.now(), ticket.exp * 1000 - LIVE_LIMITS.heartbeatMs)
      ).toISOString(),
      reconnectAfterMs: reconnectHint(),
      resetRequired: true,
    };
  }

  private async schedule(): Promise<void> {
    let due: number | null = null;
    for (const [, state] of this.connections()) {
      const expiration = state.ticket.exp * 1000;
      if (due === null || expiration < due) due = expiration;
    }
    if (due === null) {
      if (this.alarmAt !== null) {
        this.alarmAt = null;
        await this.ctx.storage.deleteAlarm();
      }
    } else if (this.alarmAt !== due) {
      this.alarmAt = due;
      await this.ctx.storage.setAlarm(due);
    }
  }
}

export function getSessionNotificationsDOStub(
  env: Pick<Env, 'SESSION_NOTIFICATIONS_DO'>,
  userID: string
) {
  return env.SESSION_NOTIFICATIONS_DO.get(env.SESSION_NOTIFICATIONS_DO.idFromName(name(userID)));
}
