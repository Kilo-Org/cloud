import { DurableObject } from 'cloudflare:workers';
import { hostedRunnerInstanceIDSchema } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { asc, count, eq, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';

import migrations from '../../drizzle-presence/migrations';
import {
  presenceAdvertisements,
  presenceCommandRates,
  presenceCommandReceipts,
  presenceCommandRoutes,
} from '../db/presence-sqlite-schema';
import { encodeLiveEnvelope } from '@kilocode/session-ingest-contracts';
import type { Env } from '../env';
import { closeWebSocketQuietly as closeSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import {
  LIVE_LIMITS,
  liveMetric,
  reconnectHint,
  sendEnvelope,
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
  liveInstanceIDSchema,
  sessionIDSchema,
  tenantSchema,
  type Tenant,
} from '../protocol';
import { migrationsCurrent } from '@kilocode/worker-utils';
import { diagnostic, phase } from '../metrics';
import { tracedRpc, type RpcTraceMetadata } from '../trace';

const LATEST_MIGRATION_MILLIS = migrations.journal.entries.at(-1)?.when ?? 0;

const WATCH_LEASE_MS = 5 * 60_000;
const WATCH_LIMIT = 128;
const INSTANCE_LIMIT = 32;
const PROVISIONAL_RUNNER_LIMIT = 8;
const ATTACHMENT_BYTES = 1_536;
const ADVERTISEMENT_BYTES = 8_192;
const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_ROUTE_LIMIT = 1_000;
const COMMAND_RECEIPT_MS = LIVE_LIMITS.mailboxMaxMs;
const COMMAND_RECEIPT_SWEEP_MS = 60_000;
const COMMAND_RECEIPT_LIMIT = COMMAND_ROUTE_LIMIT;
const COMMAND_RECEIPT_INSERT_CHUNK = 10;
const ORPHAN_QUERY_CHUNK = 32;
const encoder = new TextEncoder();
const text = z.string().max(256);

const advertisementSchema = z.strictObject({
  name: text,
  projectName: text,
  version: z.string().max(64),
  kind: z.enum(['cli', 'remote']),
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  gitBranch: text.nullable(),
  capabilities: z.array(z.string().min(1).max(64)).max(32),
  sessions: z.array(sessionIDSchema).max(100),
});
export type InstanceAdvertisement = z.infer<typeof advertisementSchema>;
export type Instance = {
  instanceID: string;
  tenant: Tenant;
  advertisement: InstanceAdvertisement;
  online: boolean;
  lastHeartbeatAt: number;
};

const presenceTicketSchema = ticketSchema.refine(ticket => ticket.aud === 'session-presence');
const attachmentSchema = z.strictObject({
  connectionID: z.uuid(),
  ticket: presenceTicketSchema,
  subscribed: z.boolean(),
  lastHeartbeatAt: z.number(),
  instanceID: liveInstanceIDSchema.optional(),
  rateAt: z.number(),
  rateCount: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  closed: z.boolean(),
});
type Attachment = z.infer<typeof attachmentSchema>;
/** Why a presence fan-out happened; recorded on the `presence_broadcast` metric. */
type BroadcastReason =
  | 'heartbeat'
  | 'ticket_expired'
  | 'heartbeat_stale'
  | 'message_too_large'
  | 'rate_limited'
  | 'reauthorization_failed'
  | 'socket_closed'
  | 'socket_error';
const watchSchema = z.strictObject({
  tenant: tenantSchema,
  sessionID: sessionIDSchema,
  expiresAt: z.number().int(),
});
type Watch = z.infer<typeof watchSchema>;
const watchInputSchema = watchSchema.omit({ expiresAt: true }).extend({ watching: z.boolean() });
const commandSchema = liveCommandSchema.extend({
  channel: z.literal('commands'),
  instanceID: liveInstanceIDSchema,
});
type CommandFailure = {
  ok: false;
  status: number;
  code: string;
  message: string;
  retryAfter?: number;
};
type CommandResult =
  | CommandFailure
  | {
      ok: true;
      commandID: string;
      instanceID: string;
      expiresAt: number;
      status: 'pending';
    }
  | {
      ok: true;
      commandID: string;
      instanceID: string;
      status: 'unknown';
    };
type CommandRoute = typeof presenceCommandRoutes.$inferSelect;
type CommandReceipt = typeof presenceCommandReceipts.$inferInsert;
type CommandStatus = 'replied' | 'unknown';
type HTTPWaiter = { resolve: (response: Response) => void; cancel: () => void };
const frameSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('reauth'), ticket: z.string().min(1).max(8_192) }),
  z.strictObject({ type: z.literal('subscribe') }),
  z.strictObject({
    type: z.literal('heartbeat'),
    instanceID: liveInstanceIDSchema,
    advertisement: advertisementSchema,
  }),
  z.strictObject({
    type: z.literal('reply'),
    commandID: liveCommandIDSchema,
    body: liveCommandBodySchema,
  }),
]);

function sameTenant(a: Tenant, b: Tenant): boolean {
  return a.type === b.type && a.id === b.id;
}

function advertisedRunnerID(state: Attachment): string | undefined {
  if (state.ticket.role !== 'runner' || state.instanceID === undefined) return undefined;
  if (state.ticket.runnerInstanceID !== undefined) return state.ticket.runnerInstanceID;
  if (!hostedRunnerInstanceIDSchema.safeParse(state.instanceID).success) return state.instanceID;
}

function byteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

type SnapshotEntry = {
  instanceID: string;
  tenant: Tenant;
  advertisementBytes: number;
  online: boolean;
  lastHeartbeatAt: number;
};

const SNAPSHOT_PREFIX_BYTES = encoder.encode('{"instances":[').byteLength;
const SNAPSHOT_SUFFIX_BYTES = encoder.encode(']}').byteLength;
const ADVERTISEMENT_FIELD_BYTES = encoder.encode(',"advertisement":').byteLength;

/** Exact JSON.stringify({ instances }) bytes without re-serializing advertisements. */
function snapshotByteLength(instances: readonly SnapshotEntry[]): number {
  let bytes = SNAPSHOT_PREFIX_BYTES + SNAPSHOT_SUFFIX_BYTES;
  let first = true;
  for (const instance of instances) {
    if (!first) bytes++;
    first = false;
    bytes +=
      encoder.encode(JSON.stringify({ instanceID: instance.instanceID, tenant: instance.tenant }))
        .byteLength -
      1 +
      ADVERTISEMENT_FIELD_BYTES +
      instance.advertisementBytes +
      encoder.encode(
        `,"online":${instance.online ? 'true' : 'false'},"lastHeartbeatAt":${instance.lastHeartbeatAt}}`
      ).byteLength;
  }
  return bytes;
}

function presenceName(userID: string): string {
  return JSON.stringify(['presence', userID]);
}

function chunks<T>(items: readonly T[]): T[][] {
  return batches(items, ORPHAN_QUERY_CHUNK);
}

function batches<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    result.push(items.slice(index, index + size));
  return result;
}

/** One user's process advertisements; heartbeat state lives only in hibernation attachments. */
export class SessionPresenceDO extends DurableObject<Env> {
  private watches: Watch[] = [];
  private alarmAt: number | null | undefined = undefined;
  private alarmSerial: Promise<void> = Promise.resolve();
  private alarmEpoch = 0;
  private db;
  private attachments = new Map<WebSocket, Attachment>();
  private advertisements = new Map<
    string,
    { value: InstanceAdvertisement; encoded: string; bytes: number }
  >();
  private httpWaiters = new Map<string, HTTPWaiter>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void ctx.blockConcurrencyWhile(() =>
      phase(env, 'presenceInitialize', 'initialize', async () => {
        // A hibernation wake of an up-to-date object runs zero migrator work.
        if (!migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS))
          await migrate(this.db, migrations);
        const active = new Set<string>();
        for (const ws of ctx.getWebSockets()) {
          let value: unknown;
          try {
            value = ws.deserializeAttachment();
          } catch {
            value = undefined;
          }
          const saved = attachmentSchema.safeParse(value);
          if (saved.success && !saved.data.closed) {
            active.add(saved.data.connectionID);
            this.attachments.set(ws, saved.data);
          } else {
            try {
              ws.close(
                saved.success ? 1000 : 1008,
                saved.success ? 'Connection already closed' : 'Invalid connection metadata'
              );
            } catch {
              // A transport that already disconnected has no open socket to reclaim.
            }
          }
        }
        for (const row of this.db.select().from(presenceAdvertisements).all()) {
          let value: unknown;
          try {
            value = JSON.parse(row.advertisement);
          } catch {
            value = undefined;
          }
          const advertisement = advertisementSchema.safeParse(value);
          if (active.has(row.connection_id) && advertisement.success) {
            this.advertisements.set(row.connection_id, {
              value: advertisement.data,
              encoded: row.advertisement,
              bytes: encoder.encode(row.advertisement).byteLength,
            });
          } else {
            this.db
              .delete(presenceAdvertisements)
              .where(eq(presenceAdvertisements.connection_id, row.connection_id))
              .run();
          }
        }
        const saved = await ctx.storage.get<unknown>('watches');
        if (saved !== undefined) this.watches = z.array(watchSchema).max(WATCH_LIMIT).parse(saved);
        this.alarmAt = await ctx.storage.getAlarm();
        // An object with no routes pays a single LIMIT 1 probe instead of running the
        // indexed bulk cleanup on every wake.
        const now = Date.now();
        const hasRoutes =
          this.db
            .select({ commandID: presenceCommandRoutes.command_id })
            .from(presenceCommandRoutes)
            .limit(1)
            .get() !== undefined;
        if (hasRoutes) {
          const removed = this.ctx.storage.transactionSync(() => {
            if (active.size === 0) {
              // No active sockets means no waiters or controllers to notify.
              const routes = this.db.delete(presenceCommandRoutes).returning().all();
              this.recordReceipts(routes, 'unknown', now);
              return routes;
            }
            const routes: CommandRoute[] = [
              ...this.db
                .delete(presenceCommandRoutes)
                .where(lte(presenceCommandRoutes.expires_at, now))
                .returning()
                .all(),
              ...this.db
                .delete(presenceCommandRoutes)
                .where(isNull(presenceCommandRoutes.controller_connection_id))
                .returning()
                .all(),
            ];
            const orphanedRunners = this.db
              .selectDistinct({ id: presenceCommandRoutes.runner_connection_id })
              .from(presenceCommandRoutes)
              .all()
              .map(row => row.id)
              .filter(id => !active.has(id));
            const orphanedControllers = this.db
              .selectDistinct({ id: presenceCommandRoutes.controller_connection_id })
              .from(presenceCommandRoutes)
              .all()
              .map(row => row.id)
              .filter((id): id is string => id !== null && !active.has(id));
            for (const chunk of chunks(orphanedRunners))
              routes.push(
                ...this.db
                  .delete(presenceCommandRoutes)
                  .where(inArray(presenceCommandRoutes.runner_connection_id, chunk))
                  .returning()
                  .all()
              );
            for (const chunk of chunks(orphanedControllers))
              routes.push(
                ...this.db
                  .delete(presenceCommandRoutes)
                  .where(inArray(presenceCommandRoutes.controller_connection_id, chunk))
                  .returning()
                  .all()
              );
            this.recordReceipts(routes, 'unknown', now);
            return routes;
          });
          this.notifyUnknown(removed);
        }
        this.db
          .delete(presenceCommandReceipts)
          .where(lte(presenceCommandReceipts.expires_at, now))
          .run();
        this.db
          .delete(presenceCommandRates)
          .where(lt(presenceCommandRates.window, Math.floor(now / 60_000)))
          .run();
      })
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const token = socketTicket(request);
    let ticket: LiveTicket | undefined;
    try {
      ticket = token
        ? await verifyTicket(token, this.env, 'session-presence', this.ctx, 'upgrade')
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
      ticket.sessionID !== undefined ||
      !this.ctx.id.equals(this.env.SESSION_PRESENCE_DO.idFromName(presenceName(ticket.userID)))
    ) {
      return new Response('Invalid presence ticket', { status: 401 });
    }
    await this.sweep();
    const connections = this.connections();
    const limit = ticket.role === 'runner' ? PROVISIONAL_RUNNER_LIMIT : LIVE_LIMITS.viewers;
    const competing = connections.filter(([, state]) =>
      ticket.role === 'runner'
        ? state.ticket.role === 'runner' && state.instanceID === undefined
        : state.ticket.role !== 'runner'
    );
    if (competing.length >= limit) {
      return Response.json(
        { error: { code: 'service_overloaded', message: 'Presence connection limit reached' } },
        { status: 503, headers: { 'retry-after': String(Math.ceil(reconnectHint() / 1000)) } }
      );
    }
    const parsed = presenceTicketSchema.safeParse(ticket);
    if (!parsed.success) return new Response('Invalid presence ticket', { status: 401 });
    const now = Date.now();
    const state: Attachment = {
      connectionID: crypto.randomUUID(),
      ticket: parsed.data,
      subscribed: false,
      lastHeartbeatAt: now,
      rateAt: now,
      rateCount: 0,
      seq: 0,
      closed: false,
    };
    if (byteLength(state) > ATTACHMENT_BYTES) {
      return Response.json(
        { error: { code: 'service_overloaded', message: 'Presence attachment budget exceeded' } },
        { status: 503, headers: { 'retry-after': '60' } }
      );
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    if (
      !this.saveAttachment(pair[1], state) ||
      !this.emit(pair[1], state, 'hello', {
        heartbeatMs: LIVE_LIMITS.heartbeatMs,
        reconnectAfterMs: reconnectHint(),
        expiresAt: new Date(ticket.exp * 1000).toISOString(),
        reauthAt: new Date(
          Math.max(now, ticket.exp * 1000 - LIVE_LIMITS.heartbeatMs)
        ).toISOString(),
      })
    ) {
      this.close(pair[1], state, 1011, 'Transport unavailable');
      return Response.json(
        { error: { code: 'service_unavailable', message: 'Presence transport unavailable' } },
        { status: 503, headers: { 'retry-after': String(Math.ceil(reconnectHint() / 1000)) } }
      );
    }
    await this.schedule();
    liveMetric(this.env, { route: 'presence_connect', role: ticket.role });
    const protocol = socketProtocol(request);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: protocol ? { 'sec-websocket-protocol': protocol } : undefined,
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let state = this.attachment(ws);
    if (!state || state.closed) return;
    const now = Date.now();
    if (state.ticket.exp * 1000 <= now) {
      this.closeAndBroadcast(ws, state, 4001, 'Ticket expired', 'ticket_expired');
      return;
    }
    if (state.ticket.role === 'runner' && state.lastHeartbeatAt + LIVE_LIMITS.staleMs <= now) {
      this.closeAndBroadcast(ws, state, 4000, 'Heartbeat stale', 'heartbeat_stale');
      return;
    }
    const bytes =
      typeof message === 'string' ? encoder.encode(message).byteLength : message.byteLength;
    if (bytes > LIVE_LIMITS.messageBytes) {
      this.closeAndBroadcast(ws, state, 1009, 'Message too large', 'message_too_large');
      return;
    }
    let value: unknown;
    try {
      value = typeof message === 'string' ? JSON.parse(message) : undefined;
    } catch {
      value = undefined;
    }
    if (now - state.rateAt >= 60_000) {
      state.rateAt = now;
      state.rateCount = 0;
    }
    state.rateCount++;
    if (!this.saveAttachment(ws, state)) {
      this.closeAndBroadcast(ws, state, 1011, 'Transport unavailable', 'socket_error');
      return;
    }
    if (state.rateCount > LIVE_LIMITS.rates[state.ticket.role]) {
      this.closeAndBroadcast(ws, state, 1008, 'Rate limit exceeded', 'rate_limited');
      return;
    }
    const commandFrame =
      typeof value === 'object' &&
      value !== null &&
      'channel' in value &&
      value.channel === 'commands';
    if (commandFrame && state.ticket.role === 'controller') {
      const result = this.acceptCommand(state.ticket, value, state.connectionID);
      if (result.ok) {
        this.emit(ws, state, 'command_status', {
          commandID: result.commandID,
          instanceID: result.instanceID,
          status: result.status === 'pending' ? 'delivered' : 'unknown',
        });
      } else {
        this.emit(ws, state, 'error', {
          code: result.code,
          message: result.message,
          ...(result.retryAfter === undefined ? {} : { retryAfterMs: result.retryAfter * 1000 }),
        });
      }
      await this.schedule();
      return;
    }
    if (commandFrame) {
      this.emit(ws, state, 'error', {
        code: 'forbidden',
        message: 'A controller ticket is required',
      });
      return;
    }
    const parsed = frameSchema.safeParse(value);
    if (!parsed.success) {
      this.emit(ws, state, 'error', { code: 'invalid_request', message: 'Invalid presence frame' });
      return;
    }
    const frame = parsed.data;
    if (frame.type === 'reauth') {
      const expected = state.ticket;
      const verified = await verifyLiveTicket(frame.ticket, this.env, expected, this.ctx);
      state = this.attachment(ws);
      if (!state || state.closed || state.ticket !== expected) return;
      const now = Date.now();
      if (state.ticket.exp * 1000 <= now) {
        this.closeAndBroadcast(ws, state, 4001, 'Ticket expired', 'ticket_expired');
        return;
      }
      if (!verified.ok) {
        if (verified.retryable) {
          this.emit(ws, state, 'error', {
            code: 'auth_unavailable',
            message: 'Authentication is temporarily unavailable',
          });
          await this.schedule();
          return;
        }
        this.closeAndBroadcast(
          ws,
          state,
          4001,
          'Invalid reauthorization',
          'reauthorization_failed'
        );
        return;
      }
      const fresh = presenceTicketSchema.safeParse(verified.ticket);
      if (!fresh.success || !sameTicket(state.ticket, fresh.data) || fresh.data.exp * 1000 <= now) {
        this.closeAndBroadcast(
          ws,
          state,
          4001,
          'Invalid reauthorization',
          'reauthorization_failed'
        );
        return;
      }
      const ticket = fresh.data;
      state.ticket = ticket;
      this.emit(ws, state, 'reauthorized', {
        expiresAt: new Date(ticket.exp * 1000).toISOString(),
        reauthAt: new Date(
          Math.max(Date.now(), ticket.exp * 1000 - LIVE_LIMITS.heartbeatMs)
        ).toISOString(),
      });
      await this.schedule();
    } else if (frame.type === 'subscribe' && state.ticket.role !== 'runner') {
      state.subscribed = true;
      this.emit(ws, state, 'instances', { instances: this.instances(state.ticket.tenant) });
    } else if (frame.type === 'reply' && state.ticket.role === 'runner') {
      this.acceptReply(ws, state, frame.commandID, frame.body);
      await this.schedule();
    } else if (frame.type === 'heartbeat' && state.ticket.role === 'runner') {
      if (
        hostedRunnerInstanceIDSchema.safeParse(frame.instanceID).success &&
        frame.instanceID !== state.ticket.runnerInstanceID
      ) {
        console.warn({
          event: 'session_sync_runner_heartbeat_denied',
          code: 'hosted_instance_mismatch',
        });
        this.emit(ws, state, 'error', {
          code: 'forbidden',
          message: 'Instance identity does not match the ticket',
        });
        return;
      }
      if (state.instanceID !== undefined && state.instanceID !== frame.instanceID) {
        this.emit(ws, state, 'error', {
          code: 'invalid_request',
          message: 'Instance identity cannot change',
        });
        return;
      }
      const instanceID = state.ticket.runnerInstanceID ?? frame.instanceID;
      const tenant = state.ticket.tenant;
      const encoded = JSON.stringify(frame.advertisement);
      const encodedBytes = encoder.encode(encoded).byteLength;
      const previous = this.advertisements.get(state.connectionID);
      const advertisementChanged = previous?.encoded !== encoded;
      let snapshotBudgetNeeded =
        advertisementChanged ||
        !this.contributesToInstances(state) ||
        String(now).length !== String(state.lastHeartbeatAt).length;

      const replaced: [WebSocket, Attachment][] = [];
      let advertisedRunners = 0;
      const candidate: SnapshotEntry[] = [];
      // One pass finds replaced sockets, counts advertised runners and collects the
      // tenant's next snapshot entries. Offline peers also need a budget recheck
      // because `false` is one byte longer than `true` for each of them.
      for (const [other, attachment] of this.connections()) {
        const otherAdvertisedID = advertisedRunnerID(attachment);
        if (
          other !== ws &&
          otherAdvertisedID === instanceID &&
          sameTenant(attachment.ticket.tenant, tenant)
        ) {
          replaced.push([other, attachment]);
          if (this.contributesToInstances(attachment)) snapshotBudgetNeeded = true;
        }
        if (attachment.ticket.role === 'runner' && attachment.instanceID !== undefined)
          advertisedRunners++;
        if (
          !sameTenant(attachment.ticket.tenant, tenant) ||
          otherAdvertisedID === undefined ||
          otherAdvertisedID === instanceID
        )
          continue;
        const advertisement = this.advertisements.get(attachment.connectionID);
        if (!advertisement) continue;
        const online = this.online(attachment, now);
        if (!online) snapshotBudgetNeeded = true;
        candidate.push({
          instanceID: otherAdvertisedID,
          tenant: attachment.ticket.tenant,
          advertisementBytes: advertisement.bytes,
          online,
          lastHeartbeatAt: attachment.lastHeartbeatAt,
        });
      }
      if (
        state.instanceID === undefined &&
        replaced.length === 0 &&
        advertisedRunners >= INSTANCE_LIMIT
      ) {
        this.close(ws, state, 1013, 'Presence instance limit reached');
        return;
      }
      const next: Attachment = {
        ...state,
        instanceID: frame.instanceID,
        lastHeartbeatAt: now,
      };
      if (snapshotBudgetNeeded) {
        candidate.push({
          instanceID,
          tenant: state.ticket.tenant,
          advertisementBytes: encodedBytes,
          online: true,
          lastHeartbeatAt: now,
        });
      }
      if (
        byteLength(next) > ATTACHMENT_BYTES ||
        encodedBytes > ADVERTISEMENT_BYTES ||
        (snapshotBudgetNeeded && snapshotByteLength(candidate) > LIVE_LIMITS.messageBytes - 512)
      ) {
        this.emit(ws, state, 'error', {
          code: 'invalid_request',
          message: 'Presence advertisement budget exceeded',
        });
        return;
      }
      // Viewers only need a new snapshot when this heartbeat changes what they can
      // see; a heartbeat that refreshes the timestamp alone must not fan out.
      const before: string[] = [];
      if (this.contributesToInstances(state)) {
        before.push(
          JSON.stringify([advertisedRunnerID(state), previous?.encoded, this.online(state, now)])
        );
      }
      for (const [, old] of replaced) {
        if (!this.contributesToInstances(old)) continue;
        before.push(
          JSON.stringify([
            advertisedRunnerID(old),
            this.advertisements.get(old.connectionID)?.encoded,
            this.online(old, now),
          ])
        );
      }
      const after = JSON.stringify([instanceID, encoded, true]);
      const snapshotChanged = before.length !== 1 || before[0] !== after;
      if (advertisementChanged) {
        this.db
          .insert(presenceAdvertisements)
          .values({
            connection_id: next.connectionID,
            advertisement: encoded,
          })
          .onConflictDoUpdate({
            target: presenceAdvertisements.connection_id,
            set: { advertisement: encoded },
          })
          .run();
        this.advertisements.set(next.connectionID, {
          value: frame.advertisement,
          encoded,
          bytes: encodedBytes,
        });
      }
      for (const [oldSocket, oldState] of replaced) {
        this.close(oldSocket, oldState, 4009, 'Instance reconnected');
      }
      if (!this.saveAttachment(ws, next)) {
        this.closeAndBroadcast(ws, next, 1011, 'Transport unavailable', 'socket_error');
        return;
      }
      if (!this.emit(ws, next, 'heartbeat_ack', { lastHeartbeatAt: now })) return;
      for (const watch of this.watches) {
        if (
          watch.expiresAt > now &&
          sameTenant(watch.tenant, next.ticket.tenant) &&
          frame.advertisement.sessions.includes(watch.sessionID)
        ) {
          this.emit(ws, next, 'watch', {
            tenant: watch.tenant,
            sessionID: watch.sessionID,
            watching: true,
          });
        }
      }
      if (snapshotChanged) this.broadcast('heartbeat');
      await this.schedule();
    } else {
      this.emit(ws, state, 'error', {
        code: 'forbidden',
        message: 'Frame not allowed for this role',
      });
    }
    liveMetric(this.env, {
      route: 'presence_message',
      role: state.ticket.role,
      bytes,
      latencyMs: Date.now() - now,
    });
  }

  async command(
    input: { ticket: string; command: unknown },
    rpcMetadata?: RpcTraceMetadata
  ): Promise<Response> {
    return tracedRpc('command', rpcMetadata, () => this.commandImpl(input));
  }

  private async commandImpl(input: { ticket: string; command: unknown }): Promise<Response> {
    let ticket: LiveTicket | undefined;
    try {
      ticket = await verifyTicket(input.ticket, this.env, 'session-presence', this.ctx, 'command');
    } catch (error) {
      if (!(error instanceof LiveTicketError)) throw error;
      return Response.json(
        { error: { code: error.code, message: error.message } },
        { status: error.status, headers: { 'cache-control': 'no-store' } }
      );
    }
    if (
      !ticket ||
      ticket.role !== 'controller' ||
      ticket.sessionID !== undefined ||
      !this.ctx.id.equals(this.env.SESSION_PRESENCE_DO.idFromName(presenceName(ticket.userID)))
    ) {
      return Response.json(
        { error: { code: 'forbidden', message: 'A controller ticket is required' } },
        { status: 403 }
      );
    }
    await this.sweep();
    const result = this.acceptCommand(ticket, input.command, null);
    if (!result.ok) {
      await this.schedule();
      return Response.json(
        { error: { code: result.code, message: result.message } },
        {
          status: result.status,
          headers:
            result.retryAfter === undefined
              ? undefined
              : { 'retry-after': String(result.retryAfter) },
        }
      );
    }
    if (result.status === 'unknown') {
      await this.schedule();
      return Response.json(
        {
          commandID: result.commandID,
          instanceID: result.instanceID,
          status: 'unknown',
        },
        { status: 202 }
      );
    }
    const pending = Promise.withResolvers<Response>();
    const timer = setTimeout(
      () => {
        const now = Date.now();
        this.ctx.storage.transactionSync(() => {
          const removed = this.db
            .delete(presenceCommandRoutes)
            .where(eq(presenceCommandRoutes.command_id, result.commandID))
            .returning()
            .all();
          this.recordReceipts(removed, 'unknown', now);
        });
        this.httpWaiters.delete(result.commandID);
        pending.resolve(
          Response.json(
            {
              commandID: result.commandID,
              instanceID: result.instanceID,
              status: 'unknown',
            },
            { status: 202 }
          )
        );
      },
      Math.max(0, result.expiresAt - Date.now())
    );
    this.httpWaiters.set(result.commandID, {
      resolve: pending.resolve,
      cancel: () => clearTimeout(timer),
    });
    await this.schedule();
    return pending.promise;
  }

  private acceptCommand(
    ticket: LiveTicket,
    input: unknown,
    controllerConnectionID: string | null
  ): CommandResult {
    if (ticket.role !== 'controller' || ticket.exp * 1000 <= Date.now()) {
      return {
        ok: false,
        status: 403,
        code: 'forbidden',
        message: 'A controller ticket is required',
      };
    }
    const now = Date.now();
    this.expireCommands(now);
    const window = Math.floor(now / 60_000);
    const key = JSON.stringify([ticket.userID, ticket.tenant.type, ticket.tenant.id]);
    const prior = this.db
      .select()
      .from(presenceCommandRates)
      .where(eq(presenceCommandRates.key, key))
      .get();
    const used = prior?.window === window ? prior.count : 0;
    if (used >= LIVE_LIMITS.rates.controller) {
      return {
        ok: false,
        status: 429,
        code: 'rate_limit_exceeded',
        message: 'Presence command rate limit exceeded',
        retryAfter: Math.max(1, Math.ceil(((window + 1) * 60_000 - now) / 1000)),
      };
    }
    this.db
      .insert(presenceCommandRates)
      .values({ key, window, count: used + 1 })
      .onConflictDoUpdate({ target: presenceCommandRates.key, set: { window, count: used + 1 } })
      .run();
    const parsed = commandSchema.safeParse(input);
    if (!parsed.success)
      return {
        ok: false,
        status: 400,
        code: 'invalid_request',
        message: 'Invalid instance command',
      };
    const command = parsed.data;
    const runner = this.connections().find(
      ([, state]) =>
        advertisedRunnerID(state) === command.instanceID &&
        sameTenant(state.ticket.tenant, ticket.tenant) &&
        this.advertisements.has(state.connectionID) &&
        this.online(state, now)
    );
    // The hosted CLI sees its own socket label; controllers see the ticket-bound instance ID.
    const body = {
      commandID: command.commandID,
      instanceID: runner?.[1].instanceID ?? command.instanceID,
      payload: command.body,
    };
    if (
      byteLength(command) > LIVE_LIMITS.messageBytes ||
      encoder.encode(
        encodeLiveEnvelope(
          {
            channel: 'commands',
            seq: Number.MAX_SAFE_INTEGER,
            from: ticket.userID,
            at: now,
            type: command.type,
          },
          body
        )
      ).byteLength > LIVE_LIMITS.messageBytes
    ) {
      return {
        ok: false,
        status: 413,
        code: 'message_too_large',
        message: 'Instance command exceeds the message limit',
      };
    }
    if (
      this.db
        .select()
        .from(presenceCommandRoutes)
        .where(eq(presenceCommandRoutes.command_id, command.commandID))
        .get()
    ) {
      return {
        ok: false,
        status: 409,
        code: 'command_conflict',
        message: 'The command ID is already pending',
      };
    }
    const receipt = this.db
      .select()
      .from(presenceCommandReceipts)
      .where(eq(presenceCommandReceipts.command_id, command.commandID))
      .get();
    if (receipt) {
      if (receipt.expires_at > now) {
        return {
          ok: false,
          status: 409,
          code: 'command_conflict',
          message: 'The command ID is already in use',
        };
      }
      this.db
        .delete(presenceCommandReceipts)
        .where(eq(presenceCommandReceipts.command_id, command.commandID))
        .run();
    }
    if (!runner)
      return {
        ok: false,
        status: 409,
        code: 'instance_offline',
        message: 'The instance is not online',
      };
    const outstanding = this.db.select({ count: count() }).from(presenceCommandRoutes).get();
    if ((outstanding?.count ?? 0) >= COMMAND_ROUTE_LIMIT) {
      return {
        ok: false,
        status: 503,
        code: 'service_overloaded',
        message: 'Presence command routing is full',
      };
    }
    const expiresAt = now + COMMAND_TIMEOUT_MS;
    this.db
      .insert(presenceCommandRoutes)
      .values({
        command_id: command.commandID,
        controller_connection_id: controllerConnectionID,
        runner_connection_id: runner[1].connectionID,
        tenant_type: ticket.tenant.type,
        tenant_id: ticket.tenant.id,
        instance_id: command.instanceID,
        expires_at: expiresAt,
      })
      .run();
    const emitted = this.emitCommand(
      runner[0],
      runner[1],
      command.type,
      body,
      'commands',
      ticket.userID
    );
    if (emitted !== 'sent') {
      if (emitted === 'not_sent') {
        this.db
          .delete(presenceCommandRoutes)
          .where(eq(presenceCommandRoutes.command_id, command.commandID))
          .run();
      } else {
        this.ctx.storage.transactionSync(() => {
          const removed = this.db
            .delete(presenceCommandRoutes)
            .where(eq(presenceCommandRoutes.command_id, command.commandID))
            .returning()
            .all();
          this.recordReceipts(removed, 'unknown', now);
        });
      }
      this.closeAndBroadcast(runner[0], runner[1], 1011, 'Transport unavailable', 'socket_error');
      if (emitted === 'ambiguous')
        return {
          ok: true,
          commandID: command.commandID,
          instanceID: command.instanceID,
          status: 'unknown',
        };
      return {
        ok: false,
        status: 409,
        code: 'instance_offline',
        message: 'The instance is not online',
      };
    }
    liveMetric(this.env, {
      route: 'presence_command',
      role: ticket.role,
      bytes: byteLength(command),
      fanout: 1,
    });
    return {
      ok: true,
      commandID: command.commandID,
      instanceID: command.instanceID,
      expiresAt,
      status: 'pending',
    };
  }

  private acceptReply(ws: WebSocket, state: Attachment, commandID: string, payload: unknown): void {
    const now = Date.now();
    this.expireCommands(now);
    const route = this.db
      .select()
      .from(presenceCommandRoutes)
      .where(eq(presenceCommandRoutes.command_id, commandID))
      .get();
    if (
      !route ||
      route.runner_connection_id !== state.connectionID ||
      route.instance_id !== advertisedRunnerID(state) ||
      route.tenant_type !== state.ticket.tenant.type ||
      route.tenant_id !== state.ticket.tenant.id ||
      !this.online(state, now)
    ) {
      this.emit(ws, state, 'error', {
        code: 'command_not_found',
        message: 'No pending command for this runner',
      });
      return;
    }
    const body = { commandID, instanceID: route.instance_id, payload };
    if (
      encoder.encode(
        encodeLiveEnvelope(
          {
            channel: 'control',
            seq: Number.MAX_SAFE_INTEGER,
            from: state.ticket.userID,
            at: now,
            type: 'reply',
          },
          body
        )
      ).byteLength > LIVE_LIMITS.messageBytes
    ) {
      this.emit(ws, state, 'error', {
        code: 'message_too_large',
        message: 'Instance reply exceeds the message limit',
      });
      return;
    }
    const removed = this.ctx.storage.transactionSync(() => {
      const deleted = this.db
        .delete(presenceCommandRoutes)
        .where(eq(presenceCommandRoutes.command_id, commandID))
        .returning()
        .all();
      this.recordReceipts(deleted, 'replied', now);
      return deleted;
    });
    if (removed.length === 0) {
      this.emit(ws, state, 'error', {
        code: 'command_not_found',
        message: 'No pending command for this runner',
      });
      return;
    }
    const waiter = this.httpWaiters.get(commandID);
    if (waiter) {
      this.httpWaiters.delete(commandID);
      waiter.cancel();
      waiter.resolve(
        Response.json({
          commandID,
          instanceID: route.instance_id,
          status: 'replied',
          body: payload,
        })
      );
    } else if (route.controller_connection_id !== null) {
      const controller = this.connections().find(
        ([, saved]) =>
          saved.connectionID === route.controller_connection_id &&
          saved.ticket.role === 'controller' &&
          saved.ticket.exp * 1000 > now &&
          saved.ticket.tenant.type === route.tenant_type &&
          saved.ticket.tenant.id === route.tenant_id
      );
      if (controller)
        this.emit(controller[0], controller[1], 'reply', body, 'control', state.ticket.userID);
    }
  }

  private notifyUnknown(routes: CommandRoute[]): void {
    if (routes.length === 0) return;
    const now = Date.now();
    let controllers: Map<string, [WebSocket, Attachment]> | undefined;
    for (const route of routes) {
      const waiter = this.httpWaiters.get(route.command_id);
      if (waiter) {
        this.httpWaiters.delete(route.command_id);
        waiter.cancel();
        waiter.resolve(
          Response.json(
            {
              commandID: route.command_id,
              instanceID: route.instance_id,
              status: 'unknown',
            },
            { status: 202 }
          )
        );
        continue;
      }
      if (route.controller_connection_id === null) continue;
      if (!controllers) {
        controllers = new Map();
        for (const entry of this.connections()) {
          const [, saved] = entry;
          if (saved.ticket.role === 'controller' && saved.ticket.exp * 1000 > now)
            controllers.set(saved.connectionID, entry);
        }
      }
      const controller = controllers.get(route.controller_connection_id);
      if (
        controller &&
        !controller[1].closed &&
        controller[1].ticket.exp * 1000 > now &&
        controller[1].ticket.tenant.type === route.tenant_type &&
        controller[1].ticket.tenant.id === route.tenant_id
      )
        this.emit(controller[0], controller[1], 'command_status', {
          commandID: route.command_id,
          instanceID: route.instance_id,
          status: 'unknown',
        });
    }
  }

  private expireCommands(now: number): void {
    const removed = this.ctx.storage.transactionSync(() => {
      const routes = this.db
        .delete(presenceCommandRoutes)
        .where(lte(presenceCommandRoutes.expires_at, now))
        .returning()
        .all();
      this.db
        .delete(presenceCommandReceipts)
        .where(lte(presenceCommandReceipts.expires_at, now))
        .run();
      this.recordReceipts(routes, 'unknown', now);
      this.db
        .delete(presenceCommandRates)
        .where(lt(presenceCommandRates.window, Math.floor(now / 60_000)))
        .run();
      return routes;
    });
    this.notifyUnknown(removed);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const state = this.attachment(ws);
    if (state && !state.closed) this.closeAndBroadcast(ws, state, code, reason, 'socket_closed');
    await this.schedule();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const state = this.attachment(ws);
    if (state) this.closeAndBroadcast(ws, state, 1011, 'Transport unavailable', 'socket_error');
    await this.schedule();
  }

  async watch(input: { tenant: Tenant; sessionID: string; watching: boolean }): Promise<void> {
    const { tenant, sessionID, watching } = watchInputSchema.parse(input);
    await this.sweep();
    const now = Date.now();
    const next = this.watches.filter(
      watch =>
        watch.expiresAt > now &&
        !(sameTenant(watch.tenant, tenant) && watch.sessionID === sessionID)
    );
    if (watching) next.push({ tenant, sessionID, expiresAt: now + WATCH_LEASE_MS });
    if (next.length > WATCH_LIMIT || byteLength(next) > 100_000) {
      diagnostic(this.env, {
        operation: 'relayWatch',
        stage: 'watch_budget',
        tenant: tenant.type,
        outcome: 'error',
        cause: 'watch_budget',
        queueDepth: next.length,
      });
      throw new Error('Presence watch budget exceeded');
    }
    const persisted = phase(
      this.env,
      'relayWatch',
      'watch_storage',
      () => this.ctx.storage.put('watches', next),
      tenant.type
    );
    this.watches = next;
    for (const [ws, state] of this.connections()) {
      if (
        state.ticket.role === 'runner' &&
        sameTenant(state.ticket.tenant, tenant) &&
        this.advertisements.get(state.connectionID)?.value.sessions.includes(sessionID) &&
        this.online(state, now)
      ) {
        this.emit(ws, state, 'watch', { tenant, sessionID, watching });
      }
    }
    await persisted;
    await phase(this.env, 'relayWatch', 'schedule', () => this.schedule(), tenant.type);
  }

  async list(tenant?: Tenant, rpcMetadata?: RpcTraceMetadata): Promise<Instance[]> {
    return tracedRpc('list', rpcMetadata, () => this.listImpl(tenant));
  }

  private async listImpl(tenant?: Tenant): Promise<Instance[]> {
    await this.sweep();
    return this.instances(tenant);
  }

  async alarm(): Promise<void> {
    this.alarmEpoch++;
    this.alarmAt = null;
    await this.sweep();
    await this.schedule();
  }

  private attachment(ws: WebSocket): Attachment | undefined {
    return this.attachments.get(ws);
  }

  private saveAttachment(ws: WebSocket, state: Attachment): boolean {
    let saved = false;
    try {
      ws.serializeAttachment(state);
      saved = true;
    } catch {
      saved = false;
    }
    if (state.closed) this.attachments.delete(ws);
    else if (saved) this.attachments.set(ws, state);
    return saved;
  }

  private connections(): [WebSocket, Attachment][] {
    const result: [WebSocket, Attachment][] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const state = this.attachment(ws);
      if (state && !state.closed) result.push([ws, state]);
    }
    return result;
  }

  private online(state: Attachment, now: number): boolean {
    return (
      !state.closed &&
      state.ticket.exp * 1000 > now &&
      state.lastHeartbeatAt + LIVE_LIMITS.staleMs > now
    );
  }

  /** Instances a viewer could see, with the advertisement text already serialized. */
  private *advertisedInstances(tenant?: Tenant) {
    for (const [, state] of this.connections()) {
      const advertisement = this.advertisements.get(state.connectionID);
      const instanceID = advertisedRunnerID(state);
      if (
        instanceID === undefined ||
        !advertisement ||
        (tenant && !sameTenant(tenant, state.ticket.tenant))
      )
        continue;
      yield {
        instanceID,
        state,
        advertisement: advertisement.value,
        encoded: advertisement.encoded,
      };
    }
  }

  private instances(tenant?: Tenant): Instance[] {
    const now = Date.now();
    const result: Instance[] = [];
    for (const { instanceID, state, advertisement } of this.advertisedInstances(tenant)) {
      result.push({
        instanceID,
        tenant: state.ticket.tenant,
        advertisement,
        online: this.online(state, now),
        lastHeartbeatAt: state.lastHeartbeatAt,
      });
    }
    return result;
  }

  /** Only an advertised runner appears in a viewer's instance list. */
  private contributesToInstances(state: Attachment): boolean {
    return advertisedRunnerID(state) !== undefined && this.advertisements.has(state.connectionID);
  }

  private emit(
    ws: WebSocket,
    state: Attachment,
    type: string,
    body: unknown,
    channel: 'commands' | 'control' = 'control',
    from = 'server'
  ): boolean {
    if (state.closed) return false;
    state.seq++;
    if (
      !this.saveAttachment(ws, state) ||
      !sendEnvelope(
        ws,
        {
          channel,
          seq: state.seq,
          from,
          at: Date.now(),
          type,
        },
        body
      )
    ) {
      this.closeAndBroadcast(ws, state, 1011, 'Transport unavailable', 'socket_error');
      return false;
    }
    return true;
  }

  private emitCommand(
    ws: WebSocket,
    state: Attachment,
    type: string,
    body: unknown,
    channel: 'commands' | 'control',
    from: string
  ): 'sent' | 'not_sent' | 'ambiguous' {
    if (state.closed) return 'not_sent';
    state.seq++;
    if (!this.saveAttachment(ws, state)) return 'not_sent';
    let sent = false;
    try {
      sent = sendEnvelope(
        ws,
        {
          channel,
          seq: state.seq,
          from,
          at: Date.now(),
          type,
        },
        body
      );
    } catch {
      sent = false;
    }
    return sent ? 'sent' : 'ambiguous';
  }

  private recordReceipts(
    routes: readonly CommandRoute[],
    status: CommandStatus,
    now: number
  ): void {
    const rows: CommandReceipt[] = routes.map(route => ({
      command_id: route.command_id,
      tenant_type: route.tenant_type,
      tenant_id: route.tenant_id,
      instance_id: route.instance_id,
      status,
      expires_at: now + COMMAND_RECEIPT_MS,
    }));
    if (rows.length === 0) return;
    this.db
      .delete(presenceCommandReceipts)
      .where(lte(presenceCommandReceipts.expires_at, now))
      .run();
    const existing =
      this.db.select({ count: count() }).from(presenceCommandReceipts).get()?.count ?? 0;
    const overflow = Math.max(
      0,
      Math.min(existing, existing + rows.length - COMMAND_RECEIPT_LIMIT)
    );
    if (overflow > 0) {
      const oldest = this.db
        .select({ commandID: presenceCommandReceipts.command_id })
        .from(presenceCommandReceipts)
        .orderBy(asc(presenceCommandReceipts.expires_at))
        .limit(overflow)
        .all();
      for (const batch of batches(
        oldest.map(row => row.commandID),
        ORPHAN_QUERY_CHUNK
      )) {
        this.db
          .delete(presenceCommandReceipts)
          .where(inArray(presenceCommandReceipts.command_id, batch))
          .run();
      }
    }
    for (const batch of batches(rows, COMMAND_RECEIPT_INSERT_CHUNK)) {
      this.db.insert(presenceCommandReceipts).values(batch).onConflictDoNothing().run();
    }
  }

  private close(ws: WebSocket, state: Attachment, code: number, reason: string): void {
    if (state.closed) {
      this.attachments.delete(ws);
      return;
    }
    state.closed = true;
    this.attachments.delete(ws);
    this.saveAttachment(ws, state);
    this.db
      .delete(presenceAdvertisements)
      .where(eq(presenceAdvertisements.connection_id, state.connectionID))
      .run();
    this.advertisements.delete(state.connectionID);
    const removed = this.ctx.storage.transactionSync(() => {
      const routes = this.db
        .delete(presenceCommandRoutes)
        .where(
          or(
            eq(presenceCommandRoutes.runner_connection_id, state.connectionID),
            eq(presenceCommandRoutes.controller_connection_id, state.connectionID)
          )
        )
        .returning()
        .all();
      this.recordReceipts(routes, 'unknown', Date.now());
      return routes;
    });
    this.notifyUnknown(removed);
    closeSocketQuietly(ws, code, reason);
  }

  private closeAndBroadcast(
    ws: WebSocket,
    state: Attachment,
    code: number,
    closeReason: string,
    reason: BroadcastReason
  ): void {
    if (state.closed) return;
    const visible = this.contributesToInstances(state);
    this.close(ws, state, code, closeReason);
    if (visible) this.broadcast(reason);
  }

  private broadcast(reason: BroadcastReason): void {
    let fanout = 0;
    const snapshots = new Map<string, Instance[]>();
    for (const [ws, state] of this.connections()) {
      if (
        !state.closed &&
        state.ticket.role !== 'runner' &&
        state.subscribed &&
        state.ticket.exp * 1000 > Date.now()
      ) {
        const key = JSON.stringify(state.ticket.tenant);
        let instances = snapshots.get(key);
        if (!instances) {
          instances = this.instances(state.ticket.tenant);
          snapshots.set(key, instances);
        }
        if (this.emit(ws, state, 'instances', { instances })) fanout++;
      }
    }
    liveMetric(this.env, { route: 'presence_broadcast', role: 'viewer', reason, fanout });
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    this.expireCommands(now);
    let reason: BroadcastReason | undefined;
    for (const [ws, state] of this.connections()) {
      const expired = state.ticket.exp * 1000 <= now;
      const stale =
        state.ticket.role === 'runner' && state.lastHeartbeatAt + LIVE_LIMITS.staleMs <= now;
      if (expired || stale) {
        if (this.contributesToInstances(state))
          reason ??= expired ? 'ticket_expired' : 'heartbeat_stale';
        this.close(
          ws,
          state,
          expired ? 4001 : 4000,
          expired ? 'Ticket expired' : 'Heartbeat stale'
        );
      }
    }
    const expired = this.watches.filter(watch => watch.expiresAt <= now);
    if (expired.length > 0) {
      this.watches = this.watches.filter(watch => watch.expiresAt > now);
      const persisted = this.ctx.storage.put('watches', this.watches);
      for (const watch of expired) {
        for (const [ws, state] of this.connections()) {
          if (
            state.ticket.role === 'runner' &&
            sameTenant(state.ticket.tenant, watch.tenant) &&
            this.advertisements.get(state.connectionID)?.value.sessions.includes(watch.sessionID)
          ) {
            this.emit(ws, state, 'watch', {
              tenant: watch.tenant,
              sessionID: watch.sessionID,
              watching: false,
            });
          }
        }
      }
      await persisted;
    }
    if (reason) this.broadcast(reason);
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
    let due = Infinity;
    for (const [, state] of this.connections()) {
      due = Math.min(due, state.ticket.exp * 1000);
      if (state.ticket.role === 'runner')
        due = Math.min(due, state.lastHeartbeatAt + LIVE_LIMITS.staleMs);
    }
    for (const watch of this.watches) due = Math.min(due, watch.expiresAt);
    const command = this.db
      .select()
      .from(presenceCommandRoutes)
      .orderBy(asc(presenceCommandRoutes.expires_at))
      .limit(1)
      .get();
    if (command) due = Math.min(due, command.expires_at);
    const receipt = this.db
      .select()
      .from(presenceCommandReceipts)
      .orderBy(asc(presenceCommandReceipts.expires_at))
      .limit(1)
      .get();
    if (receipt) due = Math.min(due, receipt.expires_at + COMMAND_RECEIPT_SWEEP_MS);
    const rate = this.db
      .select()
      .from(presenceCommandRates)
      .orderBy(asc(presenceCommandRates.window))
      .limit(1)
      .get();
    if (rate) due = Math.min(due, (rate.window + 1) * 60_000);
    const deadline = due === Infinity ? null : Math.max(Date.now() + 1, due);
    if (this.alarmAt === deadline) return;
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

export function getPresenceStub(env: Pick<Env, 'SESSION_PRESENCE_DO'>, userID: string) {
  return env.SESSION_PRESENCE_DO.get(env.SESSION_PRESENCE_DO.idFromName(presenceName(userID)));
}
