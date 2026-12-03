import { DurableObject } from 'cloudflare:workers';
import { getWorkerDb } from '@kilocode/db/client';
import { sessionIdSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import type { Env } from '../env';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import {
  claimLiveRoster,
  liveRosterEnabled,
  readInterruptFence,
  releaseLiveRoster,
} from '../services/live-roster';
import {
  rosterGrantSchema,
  type InterruptTicket,
  type RosterSelection,
} from '../types/tenant-roster';
import { checkUtsSession } from '../uts-user-gate';

const attachmentSchema = rosterGrantSchema.extend({
  incarnation: z.uuid(),
  sessionIds: z.array(sessionIdSchema).max(256),
  instanceId: z.uuid().optional(),
});
type Attachment = z.infer<typeof attachmentSchema>;

const messageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('heartbeat'),
    instanceId: z.uuid(),
    sessionIds: z.array(sessionIdSchema).max(256),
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

export function getTenantConnection(env: Env, userId: string, organizationId: string | null) {
  const namespace = env.TENANT_CONNECTION_DO;
  return namespace.get(namespace.idFromName(JSON.stringify([userId, organizationId])));
}

export const ROSTER_GRANT_HEADER = 'X-Kilo-Roster-Grant';

export class TenantConnectionDO extends DurableObject<Env> {
  private readonly pending = new Map<
    string,
    { socket: WebSocket; finish: (ok: boolean) => void }
  >();
  private readonly heartbeats = new WeakMap<WebSocket, Promise<void>>();

  async fetch(request: Request): Promise<Response> {
    // A WebSocket upgrade carries no body through the stub, so the Worker names the verified grant
    // in a header only it sets; the DO is not reachable from outside the Worker.
    const grant = rosterGrantSchema.parse(
      JSON.parse(request.headers.get(ROSTER_GRANT_HEADER) ?? '')
    );
    const pair = new WebSocketPair();
    const server = pair[1];
    const attachment: Attachment = { ...grant, incarnation: crypto.randomUUID(), sessionIds: [] };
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
        grant.sessionIds.includes(target.sessionId)
      ) {
        return { ws, grant, instanceId: grant.instanceId };
      }
    }
    return null;
  }

  instanceForSelection(sub: string, target: RosterSelection): string | null {
    return this.selectedSocket(sub, target)?.instanceId ?? null;
  }

  async dispatchInterrupt(ticket: InterruptTicket): Promise<DispatchResult> {
    const { grant, target } = ticket;
    if (!liveRosterEnabled(this.env) || grant.organizationId !== target.organizationId) {
      return 'denied';
    }
    const selected = this.selectedSocket(grant.sub, target);
    if (!selected || selected.instanceId !== target.instanceId) return 'stale';
    const waitUntil = (promise: Promise<unknown>) => this.ctx.waitUntil(promise);
    const connectionString = this.env.HYPERDRIVE.connectionString;
    const [browser, cli, account] = await Promise.all([
      checkUtsSession(this.env, grant, waitUntil, 'refresh'),
      checkUtsSession(this.env, selected.grant, waitUntil, 'refresh'),
      findKiloUserPepper(connectionString, grant.sub),
    ]);
    if (!browser.ok) return browser.status === 401 ? 'denied' : 'unavailable';
    if (!cli.ok) return cli.status === 401 ? 'stale' : 'unavailable';
    if (!account || account.blocked) return 'denied';
    const row = await readInterruptFence(getWorkerDb(connectionString), grant.sub, target);
    const current = this.selectedSocket(grant.sub, target);
    if (
      !row ||
      row.fence !== target.fence ||
      row.leaseExpiresAt !== target.leaseExpiresAt ||
      current?.ws !== selected.ws ||
      current.instanceId !== target.instanceId ||
      Math.min(ticket.expiresAt, grant.expiresAt * 1000, row.leaseExpiresAt) <= Date.now()
    ) {
      return 'stale';
    }

    const id = crypto.randomUUID();
    const reply = Promise.withResolvers<boolean>();
    this.pending.set(id, { socket: current.ws, finish: reply.resolve });
    const timeout = setTimeout(() => reply.resolve(false), 3_000);
    try {
      current.ws.send(
        JSON.stringify({
          type: 'command',
          id,
          command: 'interrupt',
          sessionId: target.sessionId,
          data: {},
        })
      );
      return (await reply.promise) ? 'interrupted' : 'unconfirmed';
    } finally {
      clearTimeout(timeout);
      this.pending.delete(id);
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > 16_384) {
      ws.close(1009, 'Invalid heartbeat');
      return;
    }
    let input: unknown;
    try {
      input = JSON.parse(message);
    } catch {
      ws.close(1007, 'Invalid heartbeat');
      return;
    }
    const parsed = messageSchema.safeParse(input);
    if (!parsed.success) {
      ws.close(1008, 'Invalid heartbeat');
      return;
    }
    const frame = parsed.data;
    if (frame.type === 'response') {
      const pending = this.pending.get(frame.id);
      if (pending?.socket === ws)
        pending.finish(frame.error === undefined && frame.result !== undefined);
      return;
    }

    if (this.heartbeats.has(ws) || ws.readyState !== WebSocket.OPEN) return;
    const heartbeat = (async () => {
      const grant = attachmentSchema.parse(ws.deserializeAttachment());
      if (!liveRosterEnabled(this.env)) {
        ws.close(4401, 'Roster disabled');
        return;
      }
      if (grant.expiresAt * 1000 <= Date.now()) {
        ws.close(1012, 'Renew roster credential');
        return;
      }
      if (grant.instanceId !== undefined && grant.instanceId !== frame.instanceId) {
        ws.close(1008, 'Instance changed');
        return;
      }
      try {
        const check = await checkUtsSession(this.env, grant, promise =>
          this.ctx.waitUntil(promise)
        );
        if (!check.ok) {
          ws.close(check.status === 401 ? 4401 : 1013, 'Grant check refused');
          return;
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
        const target = {
          kiloUserId: grant.sub,
          organizationId: grant.organizationId,
          incarnation: grant.incarnation,
        };
        const advertised = new Set(frame.sessionIds);
        await releaseLiveRoster(db, {
          ...target,
          sessionIds: grant.sessionIds.filter(id => !advertised.has(id)),
        });
        const result = await claimLiveRoster(db, {
          ...target,
          sessionIds: frame.sessionIds,
          leaseUntil: new Date(grant.expiresAt * 1000),
        });
        grant.sessionIds = [...result.claimed];
        grant.instanceId = frame.instanceId;
        ws.serializeAttachment(grant);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'heartbeat_ack',
              confirmationId: frame.confirmationId,
              confirmedSessionIds: result.claimed,
            })
          );
        }
      } catch {
        ws.close(1013, 'Roster unavailable');
      }
    })();
    this.heartbeats.set(ws, heartbeat);
    try {
      await heartbeat;
    } finally {
      this.heartbeats.delete(ws);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.heartbeats.get(ws);
    const grant = attachmentSchema.parse(ws.deserializeAttachment());
    await releaseLiveRoster(getWorkerDb(this.env.HYPERDRIVE.connectionString), {
      kiloUserId: grant.sub,
      organizationId: grant.organizationId,
      incarnation: grant.incarnation,
      sessionIds: grant.sessionIds,
    });
  }
}
