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

type DispatchResult = 'interrupted' | 'stale' | 'denied' | 'unavailable' | 'unconfirmed';

const RENEWAL_TTL_MS = 15_000;
const MAX_RENEWAL_SESSIONS = 256;

type HeartbeatFrame = Extract<z.infer<typeof messageSchema>, { type: 'heartbeat' }>;
type RosterClaim = { sessionId: string; fence: string };
type RosterMembers = {
  ids: readonly string[];
  members: ReadonlySet<string>;
  stamp: number;
  lastSeen: Record<string, number>;
};
type RenewalRecord = {
  incarnation: string;
  instanceId: string;
  roster: RosterMembers;
  claims: RosterClaim[];
  claimsJson: string;
  expiresAtMs: number;
};
type HeartbeatWaiter = { frame: HeartbeatFrame; resolve: () => void };
type HeartbeatOperation = {
  instanceId: string;
  roster: RosterMembers;
  waiters: HeartbeatWaiter[];
  superseded: boolean;
  generation: number;
};
type SocketState = {
  renewal?: RenewalRecord;
  active?: HeartbeatOperation;
  pending?: HeartbeatOperation;
  generation: number;
  activeWork?: Promise<void>;
};

const UUID_PATTERN =
  /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const STORED_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;

/** Fast path for the common valid heartbeat frame; anything else uses the full schema. */
function parseHeartbeatFrame(input: unknown): HeartbeatFrame | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  if (record.type !== 'heartbeat') return null;
  let keys = 0;
  for (const key in record) {
    keys += 1;
    if (
      key !== 'type' &&
      key !== 'instanceId' &&
      key !== 'sessionIds' &&
      key !== 'confirmationId'
    ) {
      return null;
    }
  }
  const instanceId = record.instanceId;
  const sessionIds = record.sessionIds;
  const confirmationId = record.confirmationId;
  if (
    (keys !== 3 && keys !== 4) ||
    typeof instanceId !== 'string' ||
    !UUID_PATTERN.test(instanceId) ||
    !Array.isArray(sessionIds) ||
    sessionIds.length > 256 ||
    (confirmationId !== undefined &&
      (typeof confirmationId !== 'string' || !UUID_PATTERN.test(confirmationId)))
  ) {
    return null;
  }
  for (const sessionId of sessionIds) {
    if (typeof sessionId !== 'string' || !STORED_SESSION_ID_PATTERN.test(sessionId)) return null;
  }
  return {
    type: 'heartbeat',
    instanceId,
    sessionIds: sessionIds as string[],
    ...(confirmationId === undefined ? {} : { confirmationId }),
  };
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
    if (typeof message !== 'string' || message.length > 16_384) {
      this.invalidateSocket(this.socketState(ws));
      ws.close(1009, 'Invalid heartbeat');
      return;
    }
    let input: unknown;
    try {
      input = JSON.parse(message);
    } catch {
      this.invalidateSocket(this.socketState(ws));
      ws.close(1007, 'Invalid heartbeat');
      return;
    }
    const fastFrame = parseHeartbeatFrame(input);
    let frame: z.infer<typeof messageSchema>;
    if (fastFrame) {
      frame = fastFrame;
    } else {
      const parsed = messageSchema.safeParse(input);
      if (!parsed.success) {
        this.invalidateSocket(this.socketState(ws));
        ws.close(1008, 'Invalid heartbeat');
        return;
      }
      frame = parsed.data;
    }
    if (frame.type === 'response') {
      const pending = this.pending.get(frame.id);
      if (pending?.socket === ws)
        pending.finish(frame.error === undefined && frame.result !== undefined);
      return;
    }

    const state = this.socketState(ws);
    if (ws.readyState !== WebSocket.OPEN) return;
    let grant: Attachment;
    try {
      grant = attachmentSchema.parse(ws.deserializeAttachment());
    } catch {
      this.invalidateSocket(state);
      ws.close(1008, 'Invalid heartbeat');
      return;
    }
    if (grant.expiresAt * 1000 <= Date.now()) {
      this.invalidateSocket(state);
      ws.close(1012, 'Renew roster credential');
      return;
    }
    const expectedInstanceId =
      grant.instanceId ?? state.active?.instanceId ?? state.pending?.instanceId;
    if (expectedInstanceId !== undefined && expectedInstanceId !== frame.instanceId) {
      this.invalidateSocket(state);
      ws.close(1008, 'Instance changed');
      return;
    }
    await this.enqueueHeartbeat(ws, state, frame, grant);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const state = this.sockets.get(ws);
    if (state) this.invalidateSocket(state);
    try {
      await this.releaseRosterClaims(ws);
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
    const state = this.sockets.get(ws);
    if (state) this.invalidateSocket(state);
    try {
      // A transport failure ends the session too, so the lease is released now rather than
      // waiting for its expiry.
      await this.releaseRosterClaims(ws);
    } catch (releaseError) {
      console.error('Failed to release tenant roster claims', {
        errorClass: errorClass(releaseError),
      });
    } finally {
      closeWebSocketQuietly(ws, 1011, 'Connection error');
    }
  }

  private async releaseRosterClaims(ws: WebSocket): Promise<void> {
    await this.sockets.get(ws)?.activeWork;
    const grant = attachmentSchema.parse(ws.deserializeAttachment());
    await releaseLiveRoster(getWorkerDb(this.env.HYPERDRIVE.connectionString), {
      kiloUserId: grant.sub,
      organizationId: grant.organizationId,
      incarnation: grant.incarnation,
      sessionIds: grant.claims.map(claim => claim.sessionId),
    });
  }

  private socketState(ws: WebSocket): SocketState {
    let state = this.sockets.get(ws);
    if (!state) {
      state = { generation: 0 };
      this.sockets.set(ws, state);
    }
    return state;
  }

  private createRoster(sessionIds: readonly string[]): RosterMembers {
    const members = new Set(sessionIds);
    return {
      ids: [...members],
      members,
      stamp: 0,
      lastSeen: Object.create(null) as Record<string, number>,
    };
  }

  private matchesRoster(roster: RosterMembers, sessionIds: readonly string[]): boolean {
    const ids = roster.ids;
    if (sessionIds.length === ids.length) {
      let sameOrder = true;
      for (let index = 0; index < ids.length; index += 1) {
        if (sessionIds[index] !== ids[index]) {
          sameOrder = false;
          break;
        }
      }
      if (sameOrder) return true;
    }
    if (sessionIds.length < roster.members.size) return false;
    const stamp = ++roster.stamp;
    let distinct = 0;
    for (const sessionId of sessionIds) {
      if (!roster.members.has(sessionId)) return false;
      if (roster.lastSeen[sessionId] !== stamp) {
        roster.lastSeen[sessionId] = stamp;
        distinct += 1;
      }
    }
    return distinct === roster.members.size;
  }

  private invalidateSocket(state: SocketState): void {
    state.renewal = undefined;
    state.generation += 1;
    if (state.active) state.active.superseded = true;
    if (state.pending) {
      const pending = state.pending;
      state.pending = undefined;
      for (const waiter of pending.waiters) waiter.resolve();
    }
  }

  private isOperationCurrent(state: SocketState, op: HeartbeatOperation): boolean {
    return state.active === op && state.generation === op.generation && !op.superseded;
  }

  private enqueueHeartbeat(
    ws: WebSocket,
    state: SocketState,
    frame: HeartbeatFrame,
    grant: Attachment
  ): Promise<void> {
    const waiter: HeartbeatWaiter = { frame, resolve: () => undefined };
    const result = new Promise<void>(resolve => {
      waiter.resolve = resolve;
    });

    const active = state.active;
    if (
      active &&
      !active.superseded &&
      active.instanceId === frame.instanceId &&
      this.matchesRoster(active.roster, frame.sessionIds)
    ) {
      active.waiters.push(waiter);
      return result;
    }

    const pending = state.pending;
    if (
      pending &&
      pending.instanceId === frame.instanceId &&
      this.matchesRoster(pending.roster, frame.sessionIds)
    ) {
      pending.waiters.push(waiter);
      return result;
    }

    if (active) {
      if (!active.superseded) {
        active.superseded = true;
        state.generation += 1;
      }
      state.renewal = undefined;
      if (pending) {
        state.pending = undefined;
        for (const dropped of pending.waiters) dropped.resolve();
      }
      state.pending = {
        instanceId: frame.instanceId,
        roster: this.createRoster(frame.sessionIds),
        waiters: [waiter],
        superseded: false,
        generation: state.generation,
      };
      return result;
    }

    const renewal = state.renewal;
    let roster: RosterMembers;
    if (
      renewal &&
      renewal.instanceId === frame.instanceId &&
      this.matchesRoster(renewal.roster, frame.sessionIds)
    ) {
      roster = renewal.roster;
    } else {
      state.renewal = undefined;
      roster = this.createRoster(frame.sessionIds);
    }
    this.startOperation(
      ws,
      state,
      {
        instanceId: frame.instanceId,
        roster,
        waiters: [waiter],
        superseded: false,
        generation: state.generation,
      },
      grant
    );
    return result;
  }

  private startOperation(
    ws: WebSocket,
    state: SocketState,
    op: HeartbeatOperation,
    grant?: Attachment
  ): void {
    state.active = op;
    state.activeWork = this.runOperation(ws, state, op, grant);
  }

  private async runOperation(
    ws: WebSocket,
    state: SocketState,
    op: HeartbeatOperation,
    initialGrant?: Attachment
  ): Promise<void> {
    try {
      await this.processOperation(ws, state, op, initialGrant);
    } finally {
      if (state.active === op) state.active = undefined;
      for (const waiter of op.waiters) waiter.resolve();
      const pending = state.pending;
      if (pending) {
        state.pending = undefined;
        if (ws.readyState === WebSocket.OPEN) {
          this.startOperation(ws, state, pending);
        } else {
          for (const waiter of pending.waiters) waiter.resolve();
        }
      }
    }
  }

  private async processOperation(
    ws: WebSocket,
    state: SocketState,
    op: HeartbeatOperation,
    initialGrant?: Attachment
  ): Promise<void> {
    const frame = op.waiters[0]?.frame;
    if (!frame) return;
    let grant: Attachment;
    if (initialGrant) {
      grant = initialGrant;
    } else {
      try {
        grant = attachmentSchema.parse(ws.deserializeAttachment());
      } catch {
        this.invalidateSocket(state);
        ws.close(1008, 'Invalid heartbeat');
        return;
      }
      if (grant.expiresAt * 1000 <= Date.now()) {
        this.invalidateSocket(state);
        ws.close(1012, 'Renew roster credential');
        return;
      }
      if ((grant.instanceId ?? op.instanceId) !== op.instanceId) {
        this.invalidateSocket(state);
        ws.close(1008, 'Instance changed');
        return;
      }
    }

    try {
      const check = await checkUtsSession(
        this.env,
        { ...grant, org: grant.organizationId },
        promise => this.ctx.waitUntil(promise)
      );
      if (!check.ok) {
        this.invalidateSocket(state);
        ws.close(check.status === 401 ? 4401 : 1013, 'Grant check refused');
        return;
      }
      const now = Date.now();
      if (grant.expiresAt * 1000 <= now) {
        this.invalidateSocket(state);
        ws.close(1012, 'Renew roster credential');
        return;
      }
      if (!this.isOperationCurrent(state, op) || ws.readyState !== WebSocket.OPEN) {
        state.renewal = undefined;
        return;
      }

      const renewal = state.renewal;
      if (
        renewal &&
        renewal.incarnation === grant.incarnation &&
        renewal.instanceId === op.instanceId &&
        renewal.roster === op.roster &&
        now < renewal.expiresAtMs &&
        renewal.claims.length <= MAX_RENEWAL_SESSIONS
      ) {
        this.acknowledge(ws, op, renewal.claimsJson);
        return;
      }

      state.renewal = undefined;
      const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
      const target = {
        kiloUserId: grant.sub,
        organizationId: grant.organizationId,
        incarnation: grant.incarnation,
      };
      const advertised = new Set(frame.sessionIds);
      const claimStartedAt = Date.now();
      const result = await claimLiveRoster(db, {
        ...target,
        sessionIds: frame.sessionIds,
        releaseSessionIds: grant.claims.flatMap(({ sessionId }) =>
          advertised.has(sessionId) ? [] : [sessionId]
        ),
        leaseUntil: new Date(grant.expiresAt * 1000),
      });
      const claimed = [...result.claimed];
      const claimsJson = JSON.stringify(claimed);
      grant.claims = claimed;
      grant.instanceId = frame.instanceId;
      ws.serializeAttachment(grant);

      if (grant.expiresAt * 1000 <= Date.now()) {
        this.invalidateSocket(state);
        ws.close(1012, 'Renew roster credential');
        return;
      }
      if (!this.isOperationCurrent(state, op) || ws.readyState !== WebSocket.OPEN) {
        state.renewal = undefined;
        return;
      }

      const claimedIds = new Set(claimed.map(claim => claim.sessionId));
      const fullyClaimed =
        (result.refused?.length ?? 0) === 0 &&
        advertised.size <= MAX_RENEWAL_SESSIONS &&
        claimed.length === advertised.size &&
        claimedIds.size === advertised.size &&
        claimed.every(claim => advertised.has(claim.sessionId));
      if (fullyClaimed) {
        state.renewal = {
          incarnation: grant.incarnation,
          instanceId: frame.instanceId,
          roster: op.roster,
          claims: claimed.map(({ sessionId, fence }) => ({ sessionId, fence })),
          claimsJson,
          expiresAtMs: Math.min(claimStartedAt + RENEWAL_TTL_MS, grant.expiresAt * 1000),
        };
      } else {
        state.renewal = undefined;
      }
      this.acknowledge(ws, op, claimsJson);
    } catch (error) {
      this.invalidateSocket(state);
      console.error('Tenant roster heartbeat failed', {
        errorClass: errorClass(error),
        scope: 'tenant-roster-heartbeat',
        connectionId: grant.incarnation,
      });
      ws.close(1013, 'Roster unavailable');
    }
  }

  private acknowledge(ws: WebSocket, op: HeartbeatOperation, claimsJson: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    for (const waiter of op.waiters) {
      const confirmationId = waiter.frame.confirmationId;
      ws.send(
        confirmationId === undefined
          ? `{"type":"heartbeat_ack","confirmedClaims":${claimsJson}}`
          : `{"type":"heartbeat_ack","confirmationId":${JSON.stringify(confirmationId)},"confirmedClaims":${claimsJson}}`
      );
    }
  }
}
