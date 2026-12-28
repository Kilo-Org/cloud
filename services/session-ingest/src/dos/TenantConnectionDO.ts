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
  private readonly heartbeats = new WeakMap<WebSocket, Promise<void>>();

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
      if (grant.expiresAt * 1000 <= Date.now()) {
        ws.close(1012, 'Renew roster credential');
        return;
      }
      if (grant.instanceId !== undefined && grant.instanceId !== frame.instanceId) {
        ws.close(1008, 'Instance changed');
        return;
      }
      try {
        const check = await checkUtsSession(
          this.env,
          { ...grant, org: grant.organizationId },
          promise => this.ctx.waitUntil(promise)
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
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'heartbeat_ack',
              confirmationId: frame.confirmationId,
              confirmedClaims: result.claimed,
            })
          );
        }
      } catch (error) {
        console.error('Tenant roster heartbeat failed', {
          errorClass: errorClass(error),
          scope: 'tenant-roster-heartbeat',
          connectionId: grant.incarnation,
        });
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

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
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
    await this.heartbeats.get(ws);
    const grant = attachmentSchema.parse(ws.deserializeAttachment());
    await releaseLiveRoster(getWorkerDb(this.env.HYPERDRIVE.connectionString), {
      kiloUserId: grant.sub,
      organizationId: grant.organizationId,
      incarnation: grant.incarnation,
      sessionIds: grant.claims.map(claim => claim.sessionId),
    });
  }
}
