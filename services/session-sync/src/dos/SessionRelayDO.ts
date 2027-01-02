import { DurableObject } from 'cloudflare:workers';
import { and, asc, count, eq, gte, inArray, isNotNull, isNull, lt, lte, sum } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';

import migrations from '../../drizzle-relay/migrations';
import { relayCommands, relayRates, relayState, relayWatches } from '../db/relay-sqlite-schema';
import type { Env } from '../env';
import { encodeLiveEnvelope } from '@kilocode/session-ingest-contracts';
import { withTimeout } from '@kilocode/worker-utils';
import { commandFrame } from '../live/command-frame';
import { closeWebSocketQuietly as closeSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import {
  LIVE_LIMITS,
  liveMetric,
  reconnectHint,
  socketTicket,
  socketProtocol,
} from '../live/protocol';
import {
  LiveTicketError,
  sameTicket,
  ticketSchema,
  verifyLiveTicket,
  verifyTicket,
  type LiveTicket,
} from '../live/ticket';
import {
  liveCommandIDSchema,
  liveCommandBodySchema,
  liveCommandSchema,
  liveCommandTypeSchema,
  sessionIDSchema,
  tenantSchema,
  userIDSchema,
  type Tenant,
} from '../protocol';
import { getPresenceStub } from './SessionPresenceDO';
import { migrationsCurrent } from '@kilocode/worker-utils';
import { diagnostic, metricsEnabled, phase, syncPhase } from '../metrics';
import { tracedRpc, type RpcTraceMetadata } from '../trace';
import {
  LIVE_AUTH_LEASE_TTL_MS,
  invalidateAllLiveAuthLeases,
  invalidateLiveAuthLease,
  type LiveAuthLease,
} from '../live/auth-lease';

const LATEST_MIGRATION_MILLIS = migrations.journal.entries.at(-1)?.when ?? 0;

const commandSchema = liveCommandSchema.extend({
  channel: z.literal('commands'),
  liveOnly: z.boolean().optional(),
  ttlMs: z.number().int().min(1).max(LIVE_LIMITS.mailboxMaxMs).optional(),
});
const frameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('subscribe'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({ type: z.literal('ack'), commandID: liveCommandIDSchema }),
  z.strictObject({ type: z.literal('reauth'), ticket: z.string().min(1).max(8192) }),
]);
const eventSchema = z.strictObject({
  channel: z.literal('events'),
  type: liveCommandTypeSchema,
  body: liveCommandBodySchema,
});
const relayTicketSchema = ticketSchema.refine(ticket => ticket.aud === 'session-relay');
const relayLeaseSchema = z.strictObject({
  version: z.literal(1),
  userID: userIDSchema,
  tenant: tenantSchema,
  sessionID: sessionIDSchema,
  role: z.literal('controller'),
  expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
const attachmentSchema = z.strictObject({
  ticket: relayTicketSchema,
  subscribed: z.boolean(),
  reauthNotified: z.boolean(),
  closed: z.boolean(),
});
type Attachment = z.infer<typeof attachmentSchema>;
type CommandRow = typeof relayCommands.$inferSelect;
type CommandOutcome =
  | { ok: true; body: { commandID: string; status: CommandRow['status'] } }
  | { ok: false; error: { status: number; code: string; message: string } };
type RelayCommandInput = ({ ticket: string } | { lease: LiveAuthLease }) & { command: unknown };
type RelayCommandStatusInput = ({ ticket: string } | { lease: LiveAuthLease }) & {
  commandID: string;
};
type EventEntry = { seq: number; at: number; encoded: string; bytes: number };
type WatchSubject = { userID: string; tenant: Tenant; sessionID: string };
/** One in-flight pass plus at most one coalesced follow-up pass per user. */
type WatchPass = {
  subject: WatchSubject;
  queuedAt: number;
  initialWatchRefreshAt?: number;
  promise: Promise<void>;
  resolve: (value: void | PromiseLike<void>) => void;
};
type WatchQueue = { active: WatchPass | null; pending: WatchPass | null };

const encoder = new TextEncoder();
const receiptMs = LIVE_LIMITS.mailboxMaxMs;
const sequenceBlock = 1024;
const watchRefreshMs = 75_000;
const watchRefreshStorageKey = 'watchRefreshAt';
/** Bounds a stalled presence RPC so it cannot wedge a user queue or relay cleanup. */
const WATCH_RPC_TIMEOUT_MS = 5_000;
const relayName = (tenant: Tenant, sessionID: string) =>
  JSON.stringify([tenant.type, tenant.id, sessionID]);

function error(status: number, code: string, message: string): Response {
  const headers = new Headers();
  if (status === 503) headers.set('retry-after', String(Math.ceil(reconnectHint() / 1000)));
  if (status === 429)
    headers.set(
      'retry-after',
      String(Math.max(1, Math.ceil((60_000 - (Date.now() % 60_000)) / 1000)))
    );
  return Response.json({ error: { code, message } }, { status, headers });
}

function failure(status: number, code: string, message: string): CommandOutcome {
  return { ok: false, error: { status, code, message } };
}

/** One authenticated, opaque live stream and bounded offline mailbox per tenant/session. */
export class SessionRelayDO extends DurableObject<Env> {
  private db;
  private seq = 0;
  private replayFloor = 0;
  private ring: EventEntry[] = [];
  private ringBytes = 0;
  private ceiling = 0;
  private purged = false;
  private alarmAt: number | null | undefined = undefined;
  private alarmSerial: Promise<void> = Promise.resolve();
  private alarmEpoch = 0;
  private watchRefreshAt: number | null = null;
  private watchSerial: Promise<void> = Promise.resolve();
  private watchQueueDepth = 0;
  private watchQueues = new Map<string, WatchQueue>();
  private watchPasses = new Set<Promise<void>>();
  private runnerRates = new Map<string, { window: number; count: number }>();
  private attachments = new Map<WebSocket, Attachment>();
  private socketsHydrated = false;
  // Bounded scalar deadline components mirror the SQLite rows and socket state. Undefined marks a
  // component that must be refreshed from SQLite before it can gate a sweep or schedule an alarm.
  private earliestSocketExpAt: number | null = null;
  private earliestViewerExpAt: number | null = null;
  private earliestReauthAt: number | null = null;
  private runnerConnected = false;
  private nextCommandExpiryAt: number | null | undefined = undefined;
  private nextReceiptExpiryAt: number | null | undefined = undefined;
  private nextRateExpiryAt: number | null | undefined = undefined;
  private hasLiveOnlyPayload: boolean | undefined = undefined;
  private hasWatches: boolean | undefined = undefined;
  // Highest event sequence handed to each socket. Memory only: after reconstruction the replay floor
  // already starts at the stored sequence ceiling, so a persisted value could never change replay.
  private delivered = new WeakMap<WebSocket, number>();
  private identity: { tenant: Tenant; sessionID: string } | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void ctx.blockConcurrencyWhile(() =>
      phase(env, 'relayInitialize', 'initialize', async () => {
        // A hibernation wake of an up-to-date object runs zero migrator work.
        if (!migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS))
          await migrate(this.db, migrations);
        this.db.insert(relayState).values({ id: 1, seq: 0 }).onConflictDoNothing().run();
        const state = this.db.select().from(relayState).where(eq(relayState.id, 1)).get();
        this.seq = state?.seq ?? 0;
        this.ceiling = this.seq;
        this.purged = state?.purged ?? false;
        this.replayFloor = this.seq;
        this.alarmAt = await ctx.storage.getAlarm();
        this.watchRefreshAt = (await ctx.storage.get<number>(watchRefreshStorageKey)) ?? null;
        this.hydrateSockets();
      })
    );
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
      return error(426, 'upgrade_required', 'Expected a WebSocket upgrade');
    const token = socketTicket(request);
    let ticket: Attachment['ticket'] | undefined;
    try {
      ticket = token ? await this.authorize(token, 'upgrade') : undefined;
    } catch (cause) {
      if (!(cause instanceof LiveTicketError)) throw cause;
      return error(cause.status, cause.code, cause.message);
    }
    if (this.purged || !ticket) return error(401, 'unauthorized', 'Invalid relay ticket');
    this.sweep();
    if (!this.takeRate(ticket))
      return error(429, 'rate_limit_exceeded', 'Relay rate limit exceeded');
    const sockets = this.sockets();
    if (ticket.role === 'runner') {
      const prior = sockets.find(([, state]) => state.ticket.role === 'runner');
      if (prior && prior[1].ticket.userID !== ticket.userID)
        return error(409, 'runner_connected', 'A runner is already connected');
      if (prior) this.close(prior[0], prior[1], 4009, 'Runner replaced by reconnect', true);
    }
    if (
      ticket.role !== 'runner' &&
      sockets.filter(([, state]) => state.ticket.role !== 'runner').length >= LIVE_LIMITS.viewers
    )
      return error(503, 'service_overloaded', 'The relay viewer limit is reached');

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const state: Attachment = { ticket, subscribed: false, reauthNotified: false, closed: false };
    this.ctx.acceptWebSocket(server);
    if (!this.saveAttachment(server, state)) {
      this.close(server, state, 1011, 'Transport unavailable');
      await this.schedule();
      return error(503, 'service_unavailable', 'Relay transport unavailable');
    }
    if (!state.closed)
      this.control(server, 'hello', {
        seq: this.seq,
        runnerConnected: Boolean(this.runner()),
        reconnectAfterMs: reconnectHint(),
        reauthAt: new Date(ticket.exp * 1000 - LIVE_LIMITS.heartbeatMs).toISOString(),
        expiresAt: new Date(ticket.exp * 1000).toISOString(),
      });
    if (ticket.role === 'runner') {
      if (!state.closed) this.deliverMailbox(server);
      if (!state.closed) this.broadcastControl('runner_status', { runnerConnected: true });
    } else if (!state.closed) {
      this.ctx.waitUntil(this.notifyWatch(ticket));
    }
    await this.schedule();
    liveMetric(this.env, { route: 'relay.connect', role: ticket.role });
    const selected = socketProtocol(request);
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: selected ? { 'Sec-WebSocket-Protocol': selected } : undefined,
    });
  }
  /** Permanent tombstone: even pre-delete tickets can never reopen this relay. */
  async purge(): Promise<void> {
    this.purged = true;
    const identity = this.relayIdentity();
    if (identity) invalidateLiveAuthLease(this.env, identity);
    else invalidateAllLiveAuthLeases(this.env);
    this.ctx.storage.transactionSync(() => {
      this.db.update(relayState).set({ seq: 0, purged: true }).where(eq(relayState.id, 1)).run();
      this.db.delete(relayCommands).where(gte(relayCommands.ordinal, 0)).run();
      this.db.delete(relayRates).where(gte(relayRates.count, 0)).run();
    });
    this.seq = 0;
    this.ceiling = 0;
    this.replayFloor = 0;
    this.ring = [];
    this.ringBytes = 0;
    this.runnerRates.clear();
    this.nextCommandExpiryAt = null;
    this.nextReceiptExpiryAt = null;
    this.nextRateExpiryAt = null;
    this.hasLiveOnlyPayload = false;
    this.hasWatches = undefined;
    for (const ws of this.ctx.getWebSockets()) {
      const state = this.attachment(ws);
      if (state && !state.closed) this.close(ws, state, 4001, 'Session deleted');
    }
    if (this.attachments.size > 0) {
      this.attachments.clear();
      this.recomputeSocketDeadlines();
    }
    // Tombstoned follow-ups must not start after cleanup begins; in-flight RPCs still drain.
    this.cancelQueuedWatches();
    await this.watchSerial;
    const rows = this.db.select().from(relayWatches).all();
    try {
      const results = await Promise.allSettled(
        rows.map(async row => {
          await withTimeout(
            getPresenceStub(this.env, row.user_id).watch({
              tenant: tenantSchema.parse(row.tenant),
              sessionID: row.session_id,
              watching: false,
            }),
            WATCH_RPC_TIMEOUT_MS,
            'Relay presence watch RPC timed out'
          );
          this.db.delete(relayWatches).where(eq(relayWatches.user_id, row.user_id)).run();
        })
      );
      let failure: unknown;
      let failed = false;
      for (const result of results) {
        if (result.status === 'rejected' && !failed) {
          failure = result.reason;
          failed = true;
        }
      }
      this.hasWatches = undefined;
      const hasWatches = this.watchState();
      if (!hasWatches || failed) {
        this.watchRefreshAt = null;
        await this.ctx.storage.delete(watchRefreshStorageKey);
      }
      if (!hasWatches) this.hasWatches = false;
      if (failed) throw failure;
    } finally {
      await this.schedule();
    }
  }

  async command(input: RelayCommandInput, rpcMetadata?: RpcTraceMetadata): Promise<Response> {
    return tracedRpc('command', rpcMetadata, () => this.commandImpl(input));
  }

  private async commandImpl(input: RelayCommandInput): Promise<Response> {
    const authorized = await this.resolveCommandAuthorization(input);
    if (authorized instanceof Response) return authorized;
    const ticket = authorized;
    if (this.purged || !ticket || ticket.role !== 'controller')
      return error(403, 'forbidden', 'A controller ticket is required');
    this.sweep();
    if (!this.takeRate(ticket))
      return error(429, 'rate_limit_exceeded', 'Relay rate limit exceeded');
    const outcome = this.acceptCommand(ticket, input.command);
    await this.schedule();
    if (!outcome.ok) return error(outcome.error.status, outcome.error.code, outcome.error.message);
    return Response.json(outcome.body);
  }

  async commandStatus(
    input: RelayCommandStatusInput,
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Response> {
    return tracedRpc('commandStatus', rpcMetadata, () => this.commandStatusImpl(input));
  }

  private async commandStatusImpl(input: RelayCommandStatusInput): Promise<Response> {
    const authorized = await this.resolveCommandAuthorization(input);
    if (authorized instanceof Response) return authorized;
    const ticket = authorized;
    if (this.purged || !ticket || ticket.role === 'runner')
      return error(403, 'forbidden', 'A viewer or controller ticket is required');
    this.sweep();
    if (!this.takeRate(ticket, 'status'))
      return error(429, 'rate_limit_exceeded', 'Relay rate limit exceeded');
    await this.schedule();
    if (!liveCommandIDSchema.safeParse(input.commandID).success)
      return error(400, 'invalid_request', 'Invalid command ID');
    const row = this.db
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, input.commandID))
      .get();
    if (!row) return error(404, 'not_found', 'Unknown or no longer retained command');
    return Response.json({ commandID: row.command_id, status: row.status });
  }

  private async resolveCommandAuthorization(
    input: RelayCommandInput | RelayCommandStatusInput
  ): Promise<Attachment['ticket'] | undefined | Response> {
    const lease = 'lease' in input ? input.lease : undefined;
    const ticket = 'ticket' in input ? input.ticket : undefined;
    if ((lease !== undefined) === (ticket !== undefined))
      return error(403, 'forbidden', 'A ticket is required');
    if (lease !== undefined) return this.authorizeLease(lease);
    if (ticket === undefined) return error(403, 'forbidden', 'A ticket is required');
    try {
      return await this.authorize(ticket, 'command');
    } catch (cause) {
      if (!(cause instanceof LiveTicketError)) throw cause;
      return error(cause.status, cause.code, cause.message);
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.purged) return;
    const state = this.attachment(ws);
    if (!state || state.closed) return;
    if (state.ticket.exp * 1000 <= Date.now()) {
      this.close(ws, state, 1008, 'Relay ticket expired');
      await this.schedule();
      return;
    }
    if (!this.takeRate(state.ticket)) {
      if (!this.control(ws, 'error', { code: 'rate_limit_exceeded' })) await this.schedule();
      return;
    }
    if (
      typeof message !== 'string' ||
      encoder.encode(message).byteLength > LIVE_LIMITS.messageBytes
    ) {
      this.close(ws, state, 1009, 'Message exceeds the relay limit');
      await this.schedule();
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(message);
    } catch {
      if (!this.control(ws, 'error', { code: 'invalid_request' })) await this.schedule();
      return;
    }
    const frame = frameSchema.safeParse(value);
    if (frame.success && frame.data.type === 'subscribe' && state.ticket.role !== 'runner') {
      // An unchanged subscription leaves the sweep and the presence watch to the alarm.
      if (this.subscribe(ws, state, frame.data.afterSeq)) {
        this.sweep();
        this.ctx.waitUntil(this.notifyWatch(state.ticket));
      }
      await this.schedule();
      return;
    }
    if (state.ticket.role !== 'runner') this.sweep();
    if (frame.success) {
      if (frame.data.type === 'reauth') {
        const expected = state.ticket;
        const verified = await verifyLiveTicket(frame.data.ticket, this.env, expected, this.ctx);
        const current = this.attachment(ws);
        if (this.purged || !current || current.closed || current.ticket !== expected) return;
        const now = Date.now();
        if (current.ticket.exp * 1000 <= now) {
          this.close(ws, current, 1008, 'Relay ticket expired');
        } else if (!verified.ok) {
          if (verified.retryable) {
            this.control(ws, 'error', {
              code: 'auth_unavailable',
              message: 'Authentication is temporarily unavailable',
            });
          } else {
            this.close(ws, current, 1008, 'Invalid reauthorization');
          }
        } else {
          const fresh = attachmentSchema.shape.ticket.safeParse(verified.ticket);
          if (
            !fresh.success ||
            fresh.data.exp * 1000 <= now ||
            !sameTicket(current.ticket, fresh.data)
          ) {
            this.close(ws, current, 1008, 'Invalid reauthorization');
          } else {
            const ticket = fresh.data;
            current.ticket = ticket;
            current.reauthNotified = false;
            if (!this.saveAttachment(ws, current)) {
              this.close(ws, current, 1011, 'Transport unavailable');
            } else {
              this.control(ws, 'reauthorized', {
                expiresAt: new Date(ticket.exp * 1000).toISOString(),
                reauthAt: new Date(ticket.exp * 1000 - LIVE_LIMITS.heartbeatMs).toISOString(),
              });
              if (ticket.role !== 'runner') this.ctx.waitUntil(this.notifyWatch(ticket));
            }
          }
        }
      } else if (frame.data.type === 'ack' && state.ticket.role === 'runner') {
        this.ack(frame.data.commandID);
      } else {
        this.control(ws, 'error', { code: 'forbidden' });
      }
    } else if (state.ticket.role === 'runner') {
      const event = eventSchema.safeParse(value);
      if (event.success) this.publish(ws, state.ticket, event.data);
      else this.control(ws, 'error', { code: 'invalid_request' });
      return;
    } else if (state.ticket.role === 'controller') {
      const outcome = this.acceptCommand(state.ticket, value);
      if (outcome.ok) this.control(ws, 'command_status', outcome.body);
      else
        this.control(ws, 'error', {
          code: outcome.error.code,
          message: outcome.error.message,
        });
    } else {
      this.control(ws, 'error', { code: 'forbidden' });
    }
    await this.schedule();
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    const state = this.attachment(ws);
    if (state && !state.closed) this.close(ws, state, code, reason);
    await this.schedule();
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const state = this.attachment(ws);
    if (state && !state.closed) this.close(ws, state, 1011, 'WebSocket error');
    await this.schedule();
  }

  override async alarm(): Promise<void> {
    this.alarmEpoch++;
    this.alarmAt = null;
    this.sweep(true);
    const now = Date.now();
    const users = new Map<string, Pick<LiveTicket, 'userID' | 'tenant' | 'sessionID'>>();
    for (const [ws, state] of this.sockets()) {
      if (
        state.ticket.role !== 'runner' &&
        !state.reauthNotified &&
        state.ticket.exp * 1000 - LIVE_LIMITS.heartbeatMs <= now
      ) {
        state.reauthNotified = true;
        if (!this.saveAttachment(ws, state)) {
          this.close(ws, state, 1011, 'Transport unavailable');
          continue;
        }
        this.control(ws, 'reauth_required', {
          expiresAt: new Date(state.ticket.exp * 1000).toISOString(),
        });
      }
      if (!state.closed && state.ticket.role !== 'runner')
        users.set(state.ticket.userID, state.ticket);
    }
    if (this.watchState() && (this.watchRefreshAt === null || now >= this.watchRefreshAt)) {
      const nextWatchRefreshAt = now + watchRefreshMs;
      await this.ctx.storage.put(watchRefreshStorageKey, nextWatchRefreshAt);
      this.watchRefreshAt = nextWatchRefreshAt;
      for (const row of this.db.select().from(relayWatches).all()) {
        users.set(row.user_id, {
          tenant: tenantSchema.parse(row.tenant),
          sessionID: row.session_id,
          userID: row.user_id,
        });
      }
      for (const ticket of users.values()) this.ctx.waitUntil(this.notifyWatch(ticket));
    }
    this.refreshWatchState();
    await this.schedule();
  }

  private async authorize(
    token: string,
    source: 'upgrade' | 'command'
  ): Promise<Attachment['ticket'] | undefined> {
    if (this.purged) return undefined;
    const ticket = await verifyTicket(token, this.env, 'session-relay', this.ctx, source);
    if (this.purged || !ticket?.sessionID) return undefined;
    const name = relayName(ticket.tenant, ticket.sessionID);
    if (!this.env.SESSION_RELAY_DO.idFromName(name).equals(this.ctx.id)) return undefined;
    const parsed = attachmentSchema.shape.ticket.safeParse(ticket);
    if (!parsed.success || !parsed.data.sessionID) return undefined;
    this.identity = { tenant: parsed.data.tenant, sessionID: parsed.data.sessionID };
    return parsed.data;
  }

  private authorizeLease(input: unknown): Attachment['ticket'] | undefined {
    if (this.purged) return undefined;
    const parsed = relayLeaseSchema.safeParse(input);
    if (!parsed.success) return undefined;
    const lease = parsed.data;
    const now = Date.now();
    if (lease.expiresAt <= now || lease.expiresAt > now + LIVE_AUTH_LEASE_TTL_MS) return undefined;
    if (!this.env.ENVIRONMENT) return undefined;
    const name = relayName(lease.tenant, lease.sessionID);
    if (!this.env.SESSION_RELAY_DO.idFromName(name).equals(this.ctx.id)) return undefined;
    const exp = Math.ceil(lease.expiresAt / 1000);
    const ticket = attachmentSchema.shape.ticket.safeParse({
      version: 1,
      aud: 'session-relay',
      env: this.env.ENVIRONMENT,
      tenant: lease.tenant,
      sessionID: lease.sessionID,
      userID: lease.userID,
      role: 'controller',
      exp,
      iat: exp - 1,
    });
    if (!ticket.success) return undefined;
    this.identity = { tenant: ticket.data.tenant, sessionID: lease.sessionID };
    return ticket.data;
  }

  private relayIdentity(): { tenant: Tenant; sessionID: string } | undefined {
    if (this.identity) return this.identity;
    const name = (this.ctx.id as { name?: string }).name;
    if (!name) return undefined;
    try {
      const value: unknown = JSON.parse(name);
      if (
        Array.isArray(value) &&
        value.length === 3 &&
        typeof value[0] === 'string' &&
        typeof value[1] === 'string' &&
        typeof value[2] === 'string'
      ) {
        const tenant = tenantSchema.safeParse({ type: value[0], id: value[1] });
        if (tenant.success) return { tenant: tenant.data, sessionID: value[2] };
      }
    } catch {
      // Fall back to invalidating all leases for this binding.
    }
    return undefined;
  }

  private attachment(ws: WebSocket): Attachment | undefined {
    const cached = this.attachments.get(ws);
    if (cached) return cached;
    let value: unknown;
    try {
      value = ws.deserializeAttachment();
    } catch {
      ws.close(1008, 'Invalid relay attachment');
      return undefined;
    }
    const parsed = attachmentSchema.safeParse(value);
    if (!parsed.success) {
      ws.close(1008, 'Invalid relay attachment');
      return undefined;
    }
    if (parsed.data.closed) {
      ws.close(1000, 'Relay connection closed');
      return undefined;
    }
    this.attachments.set(ws, parsed.data);
    this.recomputeSocketDeadlines();
    return parsed.data;
  }

  private saveAttachment(ws: WebSocket, state: Attachment): boolean {
    let saved = false;
    try {
      ws.serializeAttachment(state);
      saved = true;
    } catch {
      // A dead or already disconnected socket may reject attachment writes during cleanup.
      saved = false;
    }
    if (state.closed) this.attachments.delete(ws);
    else if (saved) this.attachments.set(ws, state);
    // Callers may mutate the cached attachment before persisting it; keep deadlines coherent even
    // when persistence rejects because the peer just disconnected.
    this.recomputeSocketDeadlines();
    return saved;
  }

  private hydrateSockets(): void {
    if (this.socketsHydrated) return;
    this.socketsHydrated = true;
    for (const ws of this.ctx.getWebSockets()) this.attachment(ws);
    this.recomputeSocketDeadlines();
  }

  private recomputeSocketDeadlines(): void {
    let earliestSocket: number | null = null;
    let earliestViewer: number | null = null;
    let earliestReauth: number | null = null;
    let runnerConnected = false;
    for (const state of this.attachments.values()) {
      if (state.closed) continue;
      const expAt = state.ticket.exp * 1000;
      if (earliestSocket === null || expAt < earliestSocket) earliestSocket = expAt;
      if (state.ticket.role === 'runner') {
        runnerConnected = true;
        continue;
      }
      if (earliestViewer === null || expAt < earliestViewer) earliestViewer = expAt;
      if (!state.reauthNotified) {
        const reauthAt = expAt - LIVE_LIMITS.heartbeatMs;
        if (earliestReauth === null || reauthAt < earliestReauth) earliestReauth = reauthAt;
      }
    }
    this.earliestSocketExpAt = earliestSocket;
    this.earliestViewerExpAt = earliestViewer;
    this.earliestReauthAt = earliestReauth;
    this.runnerConnected = runnerConnected;
  }

  private sockets(): Array<[WebSocket, Attachment]> {
    this.hydrateSockets();
    const sockets: Array<[WebSocket, Attachment]> = [];
    const now = Date.now();
    for (const [ws, state] of this.attachments) {
      if (!state.closed && state.ticket.exp * 1000 > now) sockets.push([ws, state]);
    }
    return sockets;
  }

  private viewerSockets(): WebSocket[] {
    this.hydrateSockets();
    const sockets: WebSocket[] = [];
    const now = Date.now();
    for (const [ws, state] of this.attachments) {
      if (!state.closed && state.ticket.role !== 'runner' && state.ticket.exp * 1000 > now)
        sockets.push(ws);
    }
    return sockets;
  }

  private runner(): WebSocket | undefined {
    return this.sockets().find(([, state]) => state.ticket.role === 'runner')?.[0];
  }

  private commandExpiryDeadline(): number | null {
    if (this.nextCommandExpiryAt === undefined) {
      const row = this.db
        .select({ at: relayCommands.expires_at })
        .from(relayCommands)
        .where(isNotNull(relayCommands.payload))
        .orderBy(asc(relayCommands.expires_at))
        .limit(1)
        .get();
      this.nextCommandExpiryAt = row?.at ?? null;
    }
    return this.nextCommandExpiryAt;
  }

  private receiptExpiryDeadline(): number | null {
    if (this.nextReceiptExpiryAt === undefined) {
      const row = this.db
        .select({ at: relayCommands.finished_at })
        .from(relayCommands)
        .where(isNotNull(relayCommands.finished_at))
        .orderBy(asc(relayCommands.finished_at))
        .limit(1)
        .get();
      this.nextReceiptExpiryAt = row?.at ?? null;
    }
    return this.nextReceiptExpiryAt;
  }

  private rateExpiryDeadline(): number | null {
    if (this.nextRateExpiryAt === undefined) {
      const row = this.db
        .select({ window: relayRates.window })
        .from(relayRates)
        .orderBy(asc(relayRates.window))
        .limit(1)
        .get();
      this.nextRateExpiryAt = row ? (row.window + 1) * 60_000 : null;
    }
    return this.nextRateExpiryAt;
  }

  private liveOnlyPayload(): boolean {
    if (this.hasLiveOnlyPayload === undefined) {
      const row = this.db
        .select({ ordinal: relayCommands.ordinal })
        .from(relayCommands)
        .where(and(eq(relayCommands.live_only, true), isNotNull(relayCommands.payload)))
        .limit(1)
        .get();
      this.hasLiveOnlyPayload = row !== undefined;
    }
    return this.hasLiveOnlyPayload;
  }

  private watchState(): boolean {
    if (this.hasWatches === undefined) {
      this.hasWatches = this.db.select().from(relayWatches).limit(1).get() !== undefined;
    }
    return this.hasWatches;
  }

  private refreshDbDeadlines(): void {
    this.nextCommandExpiryAt = undefined;
    this.nextReceiptExpiryAt = undefined;
    this.nextRateExpiryAt = undefined;
    this.hasLiveOnlyPayload = undefined;
    this.commandExpiryDeadline();
    this.receiptExpiryDeadline();
    this.rateExpiryDeadline();
    this.liveOnlyPayload();
  }

  private refreshWatchState(): void {
    this.hasWatches = undefined;
    this.watchState();
  }

  private noteCommandInserted(expiresAt: number, liveOnly: boolean): void {
    if (this.nextCommandExpiryAt !== undefined)
      this.nextCommandExpiryAt =
        this.nextCommandExpiryAt === null
          ? expiresAt
          : Math.min(this.nextCommandExpiryAt, expiresAt);
    if (liveOnly) this.hasLiveOnlyPayload = true;
  }

  private noteReceiptFinished(finishedAt: number): void {
    if (this.nextReceiptExpiryAt !== undefined)
      this.nextReceiptExpiryAt =
        this.nextReceiptExpiryAt === null
          ? finishedAt
          : Math.min(this.nextReceiptExpiryAt, finishedAt);
  }

  private takeRate(ticket: LiveTicket, operation: 'write' | 'status' = 'write'): boolean {
    const now = Date.now();
    const window = Math.floor(now / 60_000);
    if (ticket.role === 'runner') {
      const prior = this.runnerRates.get(ticket.userID);
      const used = prior?.window === window ? prior.count : 0;
      if (used >= LIVE_LIMITS.rates.runner) return false;
      this.runnerRates.set(ticket.userID, { window, count: used + 1 });
      return true;
    }
    const key = JSON.stringify([ticket.userID, ticket.role, operation]);
    const prior = this.db.select().from(relayRates).where(eq(relayRates.key, key)).get();
    const used = prior?.window === window ? prior.count : 0;
    if (used >= LIVE_LIMITS.rates[ticket.role]) return false;
    this.db
      .insert(relayRates)
      .values({ key, window, count: used + 1 })
      .onConflictDoUpdate({
        target: relayRates.key,
        set: { window, count: used + 1 },
      })
      .run();
    if (prior && prior.window < window) {
      this.nextRateExpiryAt = undefined;
    } else if (this.nextRateExpiryAt !== undefined) {
      const expiry = (window + 1) * 60_000;
      this.nextRateExpiryAt =
        this.nextRateExpiryAt === null ? expiry : Math.min(this.nextRateExpiryAt, expiry);
    }
    return true;
  }

  private controlText(type: string, body: unknown): string {
    return encodeLiveEnvelope(
      {
        channel: 'control',
        seq: this.seq,
        from: 'server',
        at: Date.now(),
        type,
      },
      body
    );
  }

  private sendEncoded(ws: WebSocket, text: string): boolean {
    try {
      ws.send(text);
      return true;
    } catch {
      const state = this.attachments.get(ws);
      if (state && !state.closed) {
        this.close(ws, state, 1011, 'Transport unavailable');
      } else {
        this.attachments.delete(ws);
        this.recomputeSocketDeadlines();
        closeSocketQuietly(ws, 1011, 'Transport unavailable');
      }
      return false;
    }
  }

  private control(ws: WebSocket, type: string, body: unknown): boolean {
    return this.sendEncoded(ws, this.controlText(type, body));
  }

  private broadcastControl(type: string, body: unknown): void {
    const viewers = this.viewerSockets();
    if (viewers.length === 0) return;
    const encoded = this.controlText(type, body);
    for (const ws of viewers) this.sendEncoded(ws, encoded);
  }

  private broadcastCommandStatuses(
    updates: ReadonlyArray<{ commandID: string; status: 'delivered' | 'expired' }>
  ): void {
    if (updates.length === 0) return;
    const viewers = this.viewerSockets();
    if (viewers.length === 0) return;
    let alive = viewers.length;
    for (const { commandID, status } of updates) {
      if (alive === 0) return;
      const encoded = this.controlText('command_status', { commandID, status });
      let write = 0;
      for (let read = 0; read < alive; read++) {
        const ws = viewers[read];
        if (ws && this.sendEncoded(ws, encoded)) viewers[write++] = ws;
      }
      alive = write;
    }
  }

  private close(
    ws: WebSocket,
    state: Attachment,
    code: number,
    reason: string,
    replaced = false,
    deferredCleanup = false
  ): void {
    if (state.closed) {
      if (this.attachments.delete(ws)) this.recomputeSocketDeadlines();
      return;
    }
    state.closed = true;
    this.saveAttachment(ws, state);
    // A peer's 1004/1005/out-of-range code or an over-long reason would throw from close()
    // and strand the mailbox and broadcast work below.
    closeSocketQuietly(ws, code, reason);
    if (state.ticket.role === 'runner') {
      if (deferredCleanup) return;
      this.expireLiveOnly();
      if (!replaced)
        this.broadcastControl('runner_status', { runnerConnected: Boolean(this.runner()) });
    } else if (!this.purged && !deferredCleanup) {
      this.ctx.waitUntil(this.notifyWatch(state.ticket));
    }
  }

  private notifyWatch(ticket: Pick<LiveTicket, 'userID' | 'tenant' | 'sessionID'>): Promise<void> {
    if (!ticket.sessionID) return Promise.resolve();
    const subject: WatchSubject = {
      userID: ticket.userID,
      tenant: ticket.tenant,
      sessionID: ticket.sessionID,
    };
    const hadWatches = this.watchState();
    syncPhase(
      this.env,
      'relayWatch',
      'watch_storage',
      () =>
        this.db
          .insert(relayWatches)
          .values({
            user_id: subject.userID,
            tenant: subject.tenant,
            session_id: subject.sessionID,
          })
          .onConflictDoNothing()
          .run(),
      subject.tenant.type
    );
    let initialWatchRefreshAt: number | undefined;
    if (!hadWatches && this.watchRefreshAt === null) {
      initialWatchRefreshAt = Date.now() + watchRefreshMs;
      this.watchRefreshAt = initialWatchRefreshAt;
    }
    this.hasWatches = true;
    let queue = this.watchQueues.get(subject.userID);
    if (!queue) {
      queue = { active: null, pending: null };
      this.watchQueues.set(subject.userID, queue);
    }
    const queuedAt = metricsEnabled(this.env) ? performance.now() : 0;
    const pending = queue.pending;
    if (pending) {
      pending.subject = subject;
      if (pending.initialWatchRefreshAt === undefined && initialWatchRefreshAt !== undefined)
        pending.initialWatchRefreshAt = initialWatchRefreshAt;
      if (queuedAt > 0 && (pending.queuedAt === 0 || queuedAt < pending.queuedAt))
        pending.queuedAt = queuedAt;
      return pending.promise;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const pass: WatchPass = {
      subject,
      queuedAt,
      initialWatchRefreshAt,
      promise,
      resolve,
    };
    queue.pending = pass;
    this.watchPasses.add(promise);
    this.watchQueueDepth++;
    this.refreshWatchSerial();
    if (queue.active === null) queueMicrotask(() => this.promoteWatch(subject.userID, queue));
    return promise;
  }

  private refreshWatchSerial(): void {
    if (this.watchPasses.size === 0) {
      this.watchSerial = Promise.resolve();
      return;
    }
    this.watchSerial = Promise.all(this.watchPasses).then(
      () => undefined,
      () => undefined
    );
  }

  private removeWatchPass(pass: WatchPass): void {
    if (this.watchPasses.delete(pass.promise))
      this.watchQueueDepth = Math.max(0, this.watchQueueDepth - 1);
  }

  private cancelQueuedWatches(): void {
    for (const [userID, queue] of this.watchQueues) {
      const pending = queue.pending;
      if (pending) {
        queue.pending = null;
        this.removeWatchPass(pending);
        pending.resolve();
      }
      if (queue.active === null) this.dropWatchQueue(userID, queue);
    }
    this.refreshWatchSerial();
  }

  private dropWatchQueue(userID: string, queue: WatchQueue): void {
    if (queue.active === null && queue.pending === null && this.watchQueues.get(userID) === queue)
      this.watchQueues.delete(userID);
  }

  private promoteWatch(userID: string, queue: WatchQueue): void {
    if (queue.active !== null) return;
    const pass = queue.pending;
    if (!pass) {
      this.dropWatchQueue(userID, queue);
      return;
    }
    queue.pending = null;
    queue.active = pass;
    const runner = (async () => {
      try {
        await this.runWatchPass(pass);
      } catch (error) {
        try {
          this.reportWatchFailure(pass, error);
        } catch {
          // Failure reporting must not wedge the per-user queue or reject deferred work.
        }
      } finally {
        if (queue.active === pass) queue.active = null;
        this.removeWatchPass(pass);
        this.refreshWatchSerial();
        pass.resolve();
        if (queue.pending) this.promoteWatch(userID, queue);
        else this.dropWatchQueue(userID, queue);
      }
    })();
    void runner.catch(() => undefined);
  }

  private async runWatchPass(pass: WatchPass): Promise<void> {
    const subject = pass.subject;
    if (pass.initialWatchRefreshAt !== undefined)
      await this.ctx.storage.put(watchRefreshStorageKey, pass.initialWatchRefreshAt);
    diagnostic(this.env, {
      operation: 'relayWatch',
      stage: 'watch_queue',
      tenant: subject.tenant.type,
      durationMs: pass.queuedAt ? performance.now() - pass.queuedAt : 0,
      queueDepth: this.watchQueueDepth,
    });
    const watching =
      !this.purged &&
      this.sockets().some(
        ([, state]) => state.ticket.role !== 'runner' && state.ticket.userID === subject.userID
      );
    await phase(
      this.env,
      'relayWatch',
      'watch_rpc',
      () =>
        withTimeout(
          getPresenceStub(this.env, subject.userID).watch({
            tenant: subject.tenant,
            sessionID: subject.sessionID,
            watching,
          }),
          WATCH_RPC_TIMEOUT_MS,
          'Relay presence watch RPC timed out'
        ),
      subject.tenant.type
    );
    const stillWatching =
      !this.purged &&
      this.sockets().some(
        ([, state]) => state.ticket.role !== 'runner' && state.ticket.userID === subject.userID
      );
    if (!watching && !stillWatching) {
      syncPhase(
        this.env,
        'relayWatch',
        'watch_storage',
        () => this.db.delete(relayWatches).where(eq(relayWatches.user_id, subject.userID)).run(),
        subject.tenant.type
      );
      this.hasWatches = undefined;
      if (!this.watchState()) {
        this.watchRefreshAt = null;
        await this.ctx.storage.delete(watchRefreshStorageKey);
      }
      await this.schedule();
    }
  }

  private reportWatchFailure(pass: WatchPass, error: unknown): void {
    const subject = pass.subject;
    diagnostic(this.env, {
      operation: 'relayWatch',
      stage: 'watch_queue',
      tenant: subject.tenant.type,
      outcome: 'error',
      error,
      queueDepth: this.watchQueueDepth,
    });
    console.error('Relay presence watch failed');
    for (const [ws, state] of this.sockets()) {
      if (state.ticket.role !== 'runner' && state.ticket.userID === subject.userID)
        this.control(ws, 'error', {
          code: 'watch_unavailable',
          message: 'Live publishing could not be enabled',
        });
    }
  }

  private trimRing(now: number): void {
    while (this.ring.length > 0) {
      const first = this.ring[0];
      if (
        !first ||
        (first.at > now - LIVE_LIMITS.ringMs && this.ringBytes <= LIVE_LIMITS.ringBytes)
      )
        break;
      this.ring.shift();
      this.ringBytes -= first.bytes;
      this.replayFloor = first.seq;
    }
  }

  /** Replays only what this socket has not received; true when its subscription changed. */
  private subscribe(ws: WebSocket, state: Attachment, afterSeq: number): boolean {
    this.trimRing(Date.now());
    const wasSubscribed = state.subscribed;
    state.subscribed = afterSeq >= this.replayFloor && afterSeq <= this.seq;
    if (!this.saveAttachment(ws, state)) {
      this.close(ws, state, 1011, 'Transport unavailable');
      return false;
    }
    if (afterSeq < this.replayFloor || afterSeq > this.seq) {
      this.control(ws, 'reset_required', { seq: this.seq });
      return wasSubscribed;
    }
    const cursor = Math.max(afterSeq, this.delivered.get(ws) ?? 0);
    let replayed = false;
    for (const entry of this.ring) {
      if (entry.seq <= cursor) continue;
      if (!this.sendText(ws, state, entry.encoded, 'Event delivery failed')) return false;
      replayed = true;
    }
    this.delivered.set(ws, this.seq);
    this.control(ws, 'subscribed', { seq: this.seq, cursor });
    return !wasSubscribed || replayed;
  }

  /** Sends one encoded frame; a transport failure closes the socket with the caller's reason. */
  private sendText(ws: WebSocket, state: Attachment, text: string, failure: string): boolean {
    try {
      ws.send(text);
      return true;
    } catch {
      if (!state.closed) this.close(ws, state, 1011, failure);
      return false;
    }
  }

  private publish(ws: WebSocket, ticket: LiveTicket, event: z.infer<typeof eventSchema>): void {
    if (this.seq >= Number.MAX_SAFE_INTEGER) {
      this.control(ws, 'error', { code: 'sequence_exhausted' });
      return;
    }
    const at = Date.now();
    const seq = this.seq + 1;
    const encoded = encodeLiveEnvelope(
      {
        channel: 'events',
        seq,
        from: ticket.userID,
        at,
        type: event.type,
      },
      event.body
    );
    const bytes = encoder.encode(encoded).byteLength;
    if (bytes > LIVE_LIMITS.messageBytes) {
      this.control(ws, 'error', { code: 'message_too_large' });
      return;
    }
    if (seq > this.ceiling) {
      const ceiling = Math.min(Number.MAX_SAFE_INTEGER, this.ceiling + sequenceBlock);
      this.db.update(relayState).set({ seq: ceiling }).where(eq(relayState.id, 1)).run();
      this.ceiling = ceiling;
    }
    this.seq = seq;
    this.ring.push({ seq, at, encoded, bytes });
    this.ringBytes += bytes;
    this.trimRing(at);
    let fanout = 0;
    for (const [viewer, state] of this.sockets()) {
      if (state.ticket.role !== 'runner' && state.subscribed) {
        if (!this.sendText(viewer, state, encoded, 'Event delivery failed')) continue;
        this.delivered.set(viewer, seq);
        fanout++;
      }
    }
    liveMetric(this.env, {
      route: 'relay.events',
      role: 'runner',
      bytes,
      fanout,
      latencyMs: Date.now() - at,
    });
  }

  private acceptCommand(ticket: LiveTicket, input: unknown): CommandOutcome {
    const parsed = commandSchema.safeParse(input);
    if (!parsed.success) return failure(400, 'invalid_request', 'Invalid command frame');
    const command = parsed.data;
    const payload = JSON.stringify(command.body);
    const bytes = encoder.encode(JSON.stringify(command)).byteLength;
    const now = Date.now();
    const ttl = command.ttlMs ?? LIVE_LIMITS.mailboxDefaultMs;
    // Reserve envelope overhead too, so accepted payloads always fit the runner's wire bound.
    const worstCase = encoder.encode(
      commandFrame(
        {
          commandID: command.commandID,
          from: ticket.userID,
          type: command.type,
          payload,
          expiresAt: now + ttl,
          liveOnly: command.liveOnly ?? false,
          createdAt: now,
        },
        Number.MAX_SAFE_INTEGER
      )
    ).byteLength;
    if (bytes > LIVE_LIMITS.messageBytes || worstCase > LIVE_LIMITS.messageBytes)
      return failure(413, 'message_too_large', 'Command exceeds the relay limit');
    const prior = this.db
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, command.commandID))
      .get();
    if (prior) return { ok: true, body: { commandID: command.commandID, status: prior.status } };
    const runner = this.runner();
    if (command.liveOnly && !runner)
      return failure(409, 'runner_offline', 'This command requires a connected runner');
    const active = this.db
      .select({ items: count(), bytes: sum(relayCommands.bytes) })
      .from(relayCommands)
      .where(and(isNotNull(relayCommands.payload), gte(relayCommands.expires_at, 0)))
      .get();
    if (
      (active?.items ?? 0) >= LIVE_LIMITS.mailboxItems ||
      Number(active?.bytes ?? 0) + bytes > LIVE_LIMITS.mailboxBytes
    )
      return failure(503, 'service_overloaded', 'The command mailbox is full');
    this.makeReceiptRoom();
    const expiresAt = now + ttl;
    const liveOnly = command.liveOnly ?? false;
    const row = this.db
      .insert(relayCommands)
      .values({
        command_id: command.commandID,
        from: ticket.userID,
        type: command.type,
        payload,
        bytes,
        live_only: liveOnly,
        created_at: now,
        expires_at: expiresAt,
        delivered_at: null,
        status: 'queued',
        finished_at: null,
      })
      .returning()
      .get();
    this.noteCommandInserted(expiresAt, liveOnly);
    const status =
      runner && row && row.payload !== null
        ? this.deliverCommand(runner, row, row.payload)
        : (row?.status ?? 'queued');
    liveMetric(this.env, {
      route: 'relay.commands',
      role: ticket.role,
      bytes,
      fanout: runner ? 1 : 0,
    });
    return {
      ok: true,
      body: { commandID: command.commandID, status },
    };
  }

  private commandText(row: CommandRow, payload: string): string {
    return commandFrame(
      {
        commandID: row.command_id,
        from: row.from,
        type: row.type,
        payload,
        expiresAt: row.expires_at,
        liveOnly: row.live_only,
        createdAt: row.created_at,
      },
      this.seq
    );
  }

  private deliverCommand(ws: WebSocket, row: CommandRow, payload: string): CommandRow['status'] {
    const state = this.attachment(ws);
    if (!state || state.closed) return row.status;
    if (!this.sendText(ws, state, this.commandText(row, payload), 'Command delivery failed')) {
      // Closing the failed runner expires live-only queued rows, so report the persisted status.
      const current = this.db
        .select({ status: relayCommands.status })
        .from(relayCommands)
        .where(eq(relayCommands.command_id, row.command_id))
        .get();
      return current?.status ?? row.status;
    }
    // Delivery is not acknowledgement: a retained row replays on every runner connection. Only the
    // first hand-off changes stored state, so a replay writes nothing and announces nothing.
    if (row.status === 'delivered' && row.delivered_at !== null) return row.status;
    this.db
      .update(relayCommands)
      .set({ status: 'delivered', delivered_at: row.delivered_at ?? Date.now() })
      .where(eq(relayCommands.command_id, row.command_id))
      .run();
    if (row.status !== 'delivered')
      this.broadcastCommandStatuses([{ commandID: row.command_id, status: 'delivered' }]);
    return 'delivered';
  }

  private deliverMailbox(ws: WebSocket): void {
    const rows = this.db
      .select()
      .from(relayCommands)
      .where(isNotNull(relayCommands.payload))
      .orderBy(asc(relayCommands.ordinal))
      .all();
    const state = this.attachment(ws);
    if (!state || state.closed) return;
    for (const row of rows) {
      if (row.live_only) {
        this.hasLiveOnlyPayload = true;
        break;
      }
    }
    const updateIDs: string[] = [];
    const announced: Array<{ commandID: string; status: 'delivered' }> = [];
    let failed = false;
    for (const row of rows) {
      if (row.payload === null) continue;
      if (state.closed) break;
      try {
        ws.send(this.commandText(row, row.payload));
      } catch {
        failed = true;
        break;
      }
      if (row.status === 'delivered' && row.delivered_at !== null) continue;
      updateIDs.push(row.command_id);
      if (row.status !== 'delivered')
        announced.push({ commandID: row.command_id, status: 'delivered' });
    }
    if (updateIDs.length > 0) {
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        for (let i = 0; i < updateIDs.length; i += 90) {
          const ids = updateIDs.slice(i, i + 90);
          this.db
            .update(relayCommands)
            .set({ status: 'delivered', delivered_at: now })
            .where(inArray(relayCommands.command_id, ids))
            .run();
        }
      });
      if (announced.length > 0) this.broadcastCommandStatuses(announced);
    }
    if (failed && !state.closed) this.close(ws, state, 1011, 'Command delivery failed');
  }

  private ack(commandID: string): void {
    const now = Date.now();
    const row = this.db
      .update(relayCommands)
      .set({ status: 'delivered', payload: null, bytes: 0, finished_at: now })
      .where(
        and(
          eq(relayCommands.command_id, commandID),
          eq(relayCommands.status, 'delivered'),
          isNotNull(relayCommands.payload)
        )
      )
      .returning()
      .get();
    if (!row) return;
    this.nextCommandExpiryAt = undefined;
    this.noteReceiptFinished(now);
    if (row.live_only) this.hasLiveOnlyPayload = undefined;
    this.broadcastCommandStatuses([{ commandID, status: 'delivered' }]);
  }

  private makeReceiptRoom(): void {
    const total = this.db.select({ items: count() }).from(relayCommands).get()?.items ?? 0;
    if (total < LIVE_LIMITS.mailboxItems) return;
    const finished = this.db
      .select({ ordinal: relayCommands.ordinal })
      .from(relayCommands)
      .where(isNull(relayCommands.payload))
      .orderBy(asc(relayCommands.finished_at))
      .limit(total - LIVE_LIMITS.mailboxItems + 1)
      .all();
    if (finished.length === 0) return;
    for (const row of finished)
      this.db.delete(relayCommands).where(eq(relayCommands.ordinal, row.ordinal)).run();
    this.nextReceiptExpiryAt = undefined;
  }

  private expireLiveOnlyRows(now: number): string[] {
    const expired = this.db
      .update(relayCommands)
      .set({ status: 'expired', payload: null, bytes: 0, finished_at: now })
      .where(and(eq(relayCommands.status, 'queued'), eq(relayCommands.live_only, true)))
      .returning({ commandID: relayCommands.command_id })
      .all();
    this.db
      .update(relayCommands)
      .set({ payload: null, bytes: 0, finished_at: now })
      .where(
        and(
          eq(relayCommands.status, 'delivered'),
          eq(relayCommands.live_only, true),
          isNotNull(relayCommands.payload)
        )
      )
      .run();
    this.hasLiveOnlyPayload = false;
    this.nextCommandExpiryAt = undefined;
    this.noteReceiptFinished(now);
    return expired.map(row => row.commandID);
  }

  private expireLiveOnly(): void {
    if (!this.liveOnlyPayload()) return;
    const now = Date.now();
    let expired: string[] = [];
    this.ctx.storage.transactionSync(() => {
      expired = this.expireLiveOnlyRows(now);
    });
    this.broadcastCommandStatuses(
      expired.map(commandID => ({ commandID, status: 'expired' as const }))
    );
  }

  private sweep(force = false): void {
    this.hydrateSockets();
    const now = Date.now();
    let commandDue = force;
    let receiptDue = force;
    let rateDue = force;
    let liveOnlyDue = false;
    let socketDue = force;
    if (!force) {
      const commandAt = this.commandExpiryDeadline();
      const receiptAt = this.receiptExpiryDeadline();
      const rateAt = this.rateExpiryDeadline();
      const liveOnly = this.liveOnlyPayload();
      socketDue = this.earliestSocketExpAt !== null && this.earliestSocketExpAt <= now;
      commandDue = commandAt !== null && commandAt <= now;
      receiptDue = receiptAt !== null && receiptAt + receiptMs <= now;
      rateDue = rateAt !== null && rateAt <= now;
      liveOnlyDue = !this.runnerConnected && liveOnly;
      if (!socketDue && !commandDue && !receiptDue && !rateDue && !liveOnlyDue) {
        this.trimRing(now);
        return;
      }
    }
    let closedRunner = false;
    const closedViewers: LiveTicket[] = [];
    if (socketDue) {
      const liveSockets = new Set(this.ctx.getWebSockets());
      let pruned = false;
      for (const [ws, state] of [...this.attachments]) {
        if (liveSockets.has(ws)) continue;
        this.attachments.delete(ws);
        pruned = true;
        if (!state.closed) {
          state.closed = true;
          if (state.ticket.role === 'runner') closedRunner = true;
          else if (!this.purged) closedViewers.push(state.ticket);
        }
      }
      if (pruned) this.recomputeSocketDeadlines();
      for (const ws of liveSockets) {
        const state = this.attachment(ws);
        if (!state || state.closed || state.ticket.exp * 1000 > now) continue;
        if (state.ticket.role === 'runner') closedRunner = true;
        else if (!this.purged) closedViewers.push(state.ticket);
        this.close(ws, state, 1008, 'Relay ticket expired', false, true);
      }
    }
    if (force) liveOnlyDue = !this.runnerConnected;
    else if (!this.runnerConnected) liveOnlyDue = this.liveOnlyPayload();
    else liveOnlyDue = false;
    if (liveOnlyDue || commandDue || receiptDue || rateDue) {
      let expired: string[] = [];
      this.ctx.storage.transactionSync(() => {
        if (liveOnlyDue) expired = expired.concat(this.expireLiveOnlyRows(now));
        if (commandDue) {
          const rows = this.db
            .update(relayCommands)
            .set({ status: 'expired', payload: null, bytes: 0, finished_at: now })
            .where(and(eq(relayCommands.status, 'queued'), lte(relayCommands.expires_at, now)))
            .returning({ commandID: relayCommands.command_id })
            .all();
          expired.push(...rows.map(row => row.commandID));
          this.db
            .update(relayCommands)
            .set({ payload: null, bytes: 0, finished_at: now })
            .where(
              and(
                eq(relayCommands.status, 'delivered'),
                isNotNull(relayCommands.payload),
                lte(relayCommands.expires_at, now)
              )
            )
            .run();
        }
        if (receiptDue)
          this.db
            .delete(relayCommands)
            .where(
              and(isNull(relayCommands.payload), lte(relayCommands.finished_at, now - receiptMs))
            )
            .run();
        if (rateDue)
          this.db
            .delete(relayRates)
            .where(lt(relayRates.window, Math.floor(now / 60_000)))
            .run();
      });
      if (expired.length > 0)
        this.broadcastCommandStatuses(
          expired.map(commandID => ({ commandID, status: 'expired' as const }))
        );
      this.refreshDbDeadlines();
    }
    if (closedRunner)
      this.broadcastControl('runner_status', { runnerConnected: Boolean(this.runner()) });
    for (const ticket of closedViewers) this.ctx.waitUntil(this.notifyWatch(ticket));
    this.trimRing(now);
  }

  private schedule(): Promise<void> {
    const run = this.alarmSerial.then(() => this.reconcileAlarm());
    this.alarmSerial = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async reconcileAlarm(): Promise<void> {
    this.hydrateSockets();
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    if (this.earliestViewerExpAt !== null) next = Math.min(next, this.earliestViewerExpAt);
    if (this.earliestReauthAt !== null)
      next = Math.min(next, Math.max(now + 1, this.earliestReauthAt));
    if (this.watchState()) next = Math.min(next, this.watchRefreshAt ?? now);
    const commandAt = this.commandExpiryDeadline();
    if (commandAt !== null) next = Math.min(next, commandAt);
    const receiptAt = this.receiptExpiryDeadline();
    if (receiptAt !== null) next = Math.min(next, receiptAt + receiptMs);
    const rateAt = this.rateExpiryDeadline();
    if (rateAt !== null) next = Math.min(next, rateAt);
    const deadline = Number.isFinite(next) ? Math.max(now + 1, next) : null;
    if (deadline === this.alarmAt) return;
    const epoch = this.alarmEpoch;
    try {
      if (deadline === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(deadline);
    } catch (error) {
      this.alarmAt = undefined;
      throw error;
    }
    this.alarmAt = this.alarmEpoch === epoch ? deadline : undefined;
  }
}

export const getRelayStub = (
  env: Pick<Env, 'SESSION_RELAY_DO'>,
  tenant: Tenant,
  sessionID: string
) => env.SESSION_RELAY_DO.get(env.SESSION_RELAY_DO.idFromName(relayName(tenant, sessionID)));
