import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { getWorkerDb } from '@kilocode/db/client';
import { storedSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import type { Env } from '../env';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { claimLiveRoster, readInterruptFence, releaseLiveRoster } from '../services/live-roster';
import {
  rosterGrantSchema,
  type InterruptDispatch,
  type RosterSelection,
} from '../types/tenant-roster';
import { checkUtsSession } from '../uts-user-gate';
import { errorClass } from '../util/error-class';
import { closeWebSocketQuietly } from '@kilocode/worker-utils/websocket-close';

const attachmentSchema = rosterGrantSchema.extend({
  incarnation: z.uuid(),
  claims: z.array(z.object({ sessionId: storedSessionIdSchema, fence: z.uuid() })).max(256),
  instanceId: z.uuid().optional(),
});
type Attachment = z.infer<typeof attachmentSchema>;

const messageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('heartbeat'),
    instanceId: z.uuid(),
    sessionIds: z.array(storedSessionIdSchema).max(256),
    confirmationId: z.uuid().optional(),
  }),
  z.object({
    type: z.literal('response'),
    id: z.uuid(),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  }),
]);

type HeartbeatFrame = Extract<z.infer<typeof messageSchema>, { type: 'heartbeat' }>;
type HeartbeatWork = { frame: HeartbeatFrame; sessionIds: string[] };
type PendingHeartbeat = HeartbeatWork & { resolve: () => void };

const MAX_ROSTER_SESSIONS = 256;
const ROSTER_CACHE_MAX_SOCKETS = 512;
const ROSTER_CACHE_TTL_MS = 15_000;

type RosterCacheEntry = {
  instanceId: string;
  sessionIds: string[];
  claims: { sessionId: string; fence: string }[];
  expiresAt: number;
};

type SocketState = {
  active?: Promise<void>;
  activeFrame?: HeartbeatWork;
  pending?: PendingHeartbeat;
  generation: number;
  stopped: boolean;
};

type DispatchResult = 'interrupted' | 'stale' | 'denied' | 'unavailable' | 'unconfirmed';

function normalizeSessionIds(sessionIds: readonly string[]): string[] {
  return [...new Set(sessionIds)].sort();
}

function sameSessionIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((sessionId, index) => sessionId === b[index]);
}

export function getTenantConnection(env: Env, userId: string, organizationId: string | null) {
  return env.TENANT_CONNECTION_DO.getByName(JSON.stringify([userId, organizationId]));
}

export const ROSTER_GRANT_HEADER = 'X-Kilo-Roster-Grant';

export class TenantConnectionDO extends DurableObject<Env> {
  static {
    // Reads the live socket attachments only: no storage, no database, no frame, no close.
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(this.prototype.instanceForSelection);
    /* oxlint-enable typescript/unbound-method */
  }

  private readonly pending = new Map<
    string,
    { socket: WebSocket; finish: (ok: boolean) => void }
  >();
  private readonly sockets = new WeakMap<WebSocket, SocketState>();
  private readonly rosterCache = new WeakMap<WebSocket, RosterCacheEntry>();
  private readonly rosterCacheSockets: WeakRef<WebSocket>[] = [];
  private readonly rosterCacheTracked = new WeakSet<WebSocket>();

  async fetch(request: Request): Promise<Response> {
    // A WebSocket upgrade carries no body through the stub, so the Worker names the verified grant
    // in a header only it sets; the DO is not reachable from outside the Worker.
    const grant = rosterGrantSchema.parse(
      JSON.parse(request.headers.get(ROSTER_GRANT_HEADER) ?? '')
    );
    const pair = new WebSocketPair();
    const server = pair[1];
    const attachment: Attachment = { ...grant, incarnation: crypto.randomUUID(), claims: [] };
    this.ctx.acceptWebSocket(server, [attachment.incarnation]);
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private selectedSocket(sub: string, target: RosterSelection) {
    for (const ws of this.ctx.getWebSockets(target.connectionId)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const grant = attachmentSchema.parse(ws.deserializeAttachment());
      if (
        grant.sub === sub &&
        grant.organizationId === target.organizationId &&
        grant.incarnation === target.connectionId &&
        grant.instanceId &&
        grant.expiresAt * 1000 > Date.now() &&
        grant.claims.some(
          claim => claim.sessionId === target.sessionId && claim.fence === target.fence
        )
      ) {
        return { ws, grant, instanceId: grant.instanceId };
      }
    }
    return null;
  }

  instanceForSelection(sub: string, target: RosterSelection): string | null {
    return this.selectedSocket(sub, target)?.instanceId ?? null;
  }

  async dispatchInterrupt(ticket: InterruptDispatch): Promise<DispatchResult> {
    const { grant, target } = ticket;
    if (grant.organizationId !== target.organizationId) {
      return 'denied';
    }
    const selected = this.selectedSocket(grant.sub, target);
    if (!selected || selected.instanceId !== target.instanceId) return 'stale';
    const waitUntil = (promise: Promise<unknown>) => this.ctx.waitUntil(promise);
    const connectionString = this.env.HYPERDRIVE.connectionString;
    const [browser, cli, account] = await Promise.all([
      checkUtsSession(this.env, { ...grant, org: grant.organizationId }, waitUntil, 'refresh'),
      checkUtsSession(
        this.env,
        { ...selected.grant, org: selected.grant.organizationId },
        waitUntil,
        'refresh'
      ),
      findKiloUserPepper(connectionString, grant.sub),
    ]);
    if (!browser.ok) return browser.status === 401 ? 'denied' : 'unavailable';
    if (!cli.ok) {
      if (cli.status !== 401) return 'unavailable';
      closeWebSocketQuietly(selected.ws, 4401, 'Grant check refused');
      return 'stale';
    }
    if (!account || account.blocked) return 'denied';
    const id = crypto.randomUUID();
    const reply = Promise.withResolvers<boolean>();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const sent = await getWorkerDb(connectionString).transaction(async tx => {
        // Hold the authoritative row lock through send, never through the ACK wait.
        const row = await readInterruptFence(tx, grant.sub, target, true);
        const current = this.selectedSocket(grant.sub, target);
        if (!row || current?.ws !== selected.ws || current.instanceId !== target.instanceId) {
          return false;
        }
        const now = Date.now();
        const expiresAt = Math.min(ticket.expiresAt, row.leaseExpiresAt, now + 3_000);
        if (expiresAt <= now) return false;

        this.pending.set(id, { socket: current.ws, finish: reply.resolve });
        timeout = setTimeout(() => reply.resolve(false), expiresAt - now);
        current.ws.send(
          JSON.stringify({
            type: 'command',
            id,
            command: 'interrupt',
            sessionId: target.sessionId,
            data: { fence: target.fence, expiresAt },
          })
        );
        return true;
      });
      if (!sent) return 'stale';
      return (await reply.promise) ? 'interrupted' : 'unconfirmed';
    } finally {
      clearTimeout(timeout);
      this.pending.delete(id);
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const state = this.socketState(ws);
    if (typeof message !== 'string' || message.length > 16_384) {
      this.closeAndStop(ws, state, 1009, 'Invalid heartbeat');
      return;
    }
    let input: unknown;
    try {
      input = JSON.parse(message);
    } catch {
      this.closeAndStop(ws, state, 1007, 'Invalid heartbeat');
      return;
    }
    const parsed = messageSchema.safeParse(input);
    if (!parsed.success) {
      this.closeAndStop(ws, state, 1008, 'Invalid heartbeat');
      return;
    }
    const frame = parsed.data;
    if (frame.type === 'response') {
      const pending = this.pending.get(frame.id);
      if (pending?.socket === ws)
        pending.finish(frame.error === undefined && frame.result !== undefined);
      return;
    }
    await this.enqueueHeartbeat(ws, state, frame);
  }

  private enqueueHeartbeat(
    ws: WebSocket,
    state: SocketState,
    frame: HeartbeatFrame
  ): Promise<void> {
    if (state.stopped || ws.readyState !== WebSocket.OPEN) return Promise.resolve();
    const work: HeartbeatWork = {
      frame,
      sessionIds: normalizeSessionIds(frame.sessionIds),
    };
    if (state.activeFrame) {
      if (state.activeFrame.frame.instanceId !== frame.instanceId) {
        this.closeAndStop(ws, state, 1008, 'Instance changed');
        return Promise.resolve();
      }
      if (!sameSessionIds(state.activeFrame.sessionIds, work.sessionIds)) {
        this.invalidateRosterCache(ws, state);
      }
      const previous = state.pending;
      const completion = new Promise<void>(resolve => {
        state.pending = { ...work, resolve };
      });
      previous?.resolve();
      return completion;
    }
    return new Promise<void>(resolve => {
      state.activeFrame = work;
      state.active = this.runHeartbeat(ws, state, { ...work, resolve });
    });
  }

  private async runHeartbeat(
    ws: WebSocket,
    state: SocketState,
    first: PendingHeartbeat
  ): Promise<void> {
    let current: PendingHeartbeat | undefined = first;
    try {
      while (current) {
        try {
          await this.processHeartbeat(ws, state, current);
        } finally {
          current.resolve();
        }
        const next = state.pending;
        state.pending = undefined;
        if (next && !state.stopped) {
          current = next;
          state.activeFrame = next;
        } else {
          next?.resolve();
          current = undefined;
        }
      }
    } finally {
      state.active = undefined;
      state.activeFrame = undefined;
    }
  }

  private async processHeartbeat(
    ws: WebSocket,
    state: SocketState,
    { frame, sessionIds }: HeartbeatWork
  ): Promise<void> {
    if (state.stopped || ws.readyState !== WebSocket.OPEN) return;
    const grant = attachmentSchema.parse(ws.deserializeAttachment());
    if (grant.expiresAt * 1000 <= Date.now()) {
      this.closeAndStop(ws, state, 1012, 'Renew roster credential');
      return;
    }
    if (grant.instanceId !== undefined && grant.instanceId !== frame.instanceId) {
      this.closeAndStop(ws, state, 1008, 'Instance changed');
      return;
    }
    const existing = this.rosterCache.get(ws);
    if (
      existing &&
      (existing.instanceId !== frame.instanceId || !sameSessionIds(existing.sessionIds, sessionIds))
    ) {
      this.invalidateRosterCache(ws, state);
    }
    const generation = state.generation;
    try {
      const check = await checkUtsSession(
        this.env,
        { ...grant, org: grant.organizationId },
        promise => this.ctx.waitUntil(promise),
        'refresh'
      );
      if (!check.ok) {
        this.closeAndStop(ws, state, check.status === 401 ? 4401 : 1013, 'Grant check refused');
        return;
      }
      if (state.stopped || ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      if (grant.expiresAt * 1000 <= now) {
        this.closeAndStop(ws, state, 1012, 'Renew roster credential');
        return;
      }
      const cached = this.rosterCache.get(ws);
      if (
        cached &&
        cached.instanceId === frame.instanceId &&
        sameSessionIds(cached.sessionIds, sessionIds) &&
        now < cached.expiresAt &&
        now < grant.expiresAt * 1000
      ) {
        ws.send(
          JSON.stringify({
            type: 'heartbeat_ack',
            confirmationId: frame.confirmationId,
            confirmedClaims: cached.claims,
          })
        );
        return;
      }
      if (cached) {
        // The same roster's cache expired; keep the generation so this fresh claim can replace it.
        this.rosterCache.delete(ws);
      }
      const startedAt = Date.now();
      const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
      const target = {
        kiloUserId: grant.sub,
        organizationId: grant.organizationId,
        incarnation: grant.incarnation,
      };
      const advertised = new Set(frame.sessionIds);
      const result = await claimLiveRoster(db, {
        ...target,
        sessionIds: frame.sessionIds,
        releaseSessionIds: grant.claims.flatMap(({ sessionId }) =>
          advertised.has(sessionId) ? [] : [sessionId]
        ),
        leaseUntil: new Date(grant.expiresAt * 1000),
      });
      grant.claims = [...result.claimed];
      grant.instanceId = frame.instanceId;
      ws.serializeAttachment(grant);
      const fullyClaimed =
        (result.refused?.length ?? 0) === 0 &&
        result.claimed.length === sessionIds.length &&
        sessionIds.every(sessionId => result.claimed.some(claim => claim.sessionId === sessionId));
      if (!fullyClaimed) {
        this.invalidateRosterCache(ws, state);
      } else if (
        state.generation === generation &&
        !state.stopped &&
        ws.readyState === WebSocket.OPEN &&
        sessionIds.length <= MAX_ROSTER_SESSIONS
      ) {
        const expiresAt = Math.min(startedAt + ROSTER_CACHE_TTL_MS, grant.expiresAt * 1000);
        if (expiresAt > Date.now()) {
          this.setRosterCache(ws, {
            instanceId: frame.instanceId,
            sessionIds,
            claims: result.claimed.map(({ sessionId, fence }) => ({ sessionId, fence })),
            expiresAt,
          });
        }
      }
      if (state.stopped || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: 'heartbeat_ack',
          confirmationId: frame.confirmationId,
          confirmedClaims: result.claimed,
        })
      );
    } catch (error) {
      this.invalidateRosterCache(ws, state);
      console.error('Tenant roster heartbeat failed', {
        errorClass: errorClass(error),
        scope: 'tenant-roster-heartbeat',
        connectionId: grant.incarnation,
      });
      this.closeAndStop(ws, state, 1013, 'Roster unavailable');
    }
  }

  private socketState(ws: WebSocket): SocketState {
    const existing = this.sockets.get(ws);
    if (existing) return existing;
    const state: SocketState = { generation: 0, stopped: false };
    this.sockets.set(ws, state);
    return state;
  }

  private invalidateRosterCache(ws: WebSocket, state: SocketState): void {
    state.generation += 1;
    this.rosterCache.delete(ws);
  }

  private setRosterCache(ws: WebSocket, entry: RosterCacheEntry): void {
    this.rosterCache.set(ws, entry);
    if (this.rosterCacheTracked.has(ws)) return;
    while (this.rosterCacheSockets.length >= ROSTER_CACHE_MAX_SOCKETS) {
      const oldest = this.rosterCacheSockets.shift();
      const socket = oldest?.deref();
      if (socket) {
        this.rosterCache.delete(socket);
        this.rosterCacheTracked.delete(socket);
      }
    }
    this.rosterCacheSockets.push(new WeakRef(ws));
    this.rosterCacheTracked.add(ws);
  }

  private stopSocket(ws: WebSocket, state: SocketState): void {
    state.stopped = true;
    this.invalidateRosterCache(ws, state);
    const pending = state.pending;
    state.pending = undefined;
    pending?.resolve();
  }

  private closeAndStop(ws: WebSocket, state: SocketState, code: number, reason: string): void {
    this.stopSocket(ws, state);
    ws.close(code, reason);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const state = this.socketState(ws);
    this.stopSocket(ws, state);
    try {
      await this.releaseRosterClaims(ws, state);
    } catch (error) {
      // The lease expires on its own; a failed release must not stop the handshake.
      console.error('Failed to release tenant roster claims', { errorClass: errorClass(error) });
    } finally {
      // The peer's frame ended the connection; complete the handshake with its code.
      closeWebSocketQuietly(ws, code, reason);
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error('Tenant connection WebSocket error', { errorClass: errorClass(error) });
    const state = this.socketState(ws);
    this.stopSocket(ws, state);
    try {
      // A transport failure ends the session too, so the lease is released now rather than
      // waiting for its expiry.
      await this.releaseRosterClaims(ws, state);
    } catch (releaseError) {
      console.error('Failed to release tenant roster claims', {
        errorClass: errorClass(releaseError),
      });
    } finally {
      closeWebSocketQuietly(ws, 1011, 'Connection error');
    }
  }

  private async releaseRosterClaims(ws: WebSocket, state = this.socketState(ws)): Promise<void> {
    await state.active;
    const grant = attachmentSchema.parse(ws.deserializeAttachment());
    await releaseLiveRoster(getWorkerDb(this.env.HYPERDRIVE.connectionString), {
      kiloUserId: grant.sub,
      organizationId: grant.organizationId,
      incarnation: grant.incarnation,
      sessionIds: grant.claims.map(claim => claim.sessionId),
    });
  }
}
