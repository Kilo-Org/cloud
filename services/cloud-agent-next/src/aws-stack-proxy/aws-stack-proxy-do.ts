import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import {
  AWS_STACK_PROXY_EGRESS_CAPACITY_MIN_PROTOCOL_VERSION,
  AWS_STACK_PROXY_EGRESS_DIAGNOSTICS_MIN_PROTOCOL_VERSION,
  AWS_STACK_PROXY_FRESHNESS_MS,
  AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS,
  AWS_STACK_PROXY_MAX_GRANTS,
  awsStackProxyGrantSchema,
  awsStackProxyInstallationIdSchema,
  awsStackProxyMessageSchema,
  awsStackProxyStackSchema,
  awsStackProxySupportsGitSigning,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyStack,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type { AwsProxyStatus } from '@kilocode/worker-utils/aws-onboarding-api';
import {
  AwsStackProxyProofError,
  verifyAwsStackProxyProof,
} from '@kilocode/worker-utils/aws-stack-proxy-proof';
import { markRetryable } from '../utils/retryable-registry.js';
import { assertDoCapability } from '../do-capability.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';
import { answerStackProxyRequest } from './stack-proxy-requests.js';

export type { AwsStackProxyStack } from '@kilocode/worker-utils/aws-stack-proxy';

const LINK_TAG = 'link';
/**
 * One GitHub GraphQL SCM decision carries a base64 body of the 6 MiB policy cap, so the JSON
 * message is larger than every other link message. The fixed envelope holds ids, method, URL and
 * at most two credential headers bounded at 16 KiB each, which JSON escaping can double; 128 KiB
 * covers that, so this cap stays above the schema cap.
 */
const MESSAGE_ENVELOPE_BYTES = 128 * 1024;
const MAX_MESSAGE_BYTES = AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS + MESSAGE_ENVELOPE_BYTES;
/**
 * A body-carrying decision holds the raw frame, the base64 field and the decoded body while it
 * awaits its owner, about 25 MiB at the cap against the 128 MB object limit. Four fit; a fifth is
 * refused so one stack cannot reset the object and drop the link for every sandbox on it.
 */
export const AWS_STACK_PROXY_MAX_BODY_DECISIONS = 4;
const MAX_UNPROVEN_LINKS = 4;
/** Durable Object storage accepts at most 128 keys per delete call. */
const DELETE_BATCH = 128;
/** The proxy measures freshness from receipt, so allow for delivery before trusting expiry. */
const EXPIRY_MARGIN_MS = 5_000;
const CLOSE = { protocol: 4400, unauthorized: 4401, replaced: 4409, unavailable: 4503 } as const;

const revocationSchema = z.object({ requestedAt: z.number().int().nonnegative() });
const disconnectedSchema = z.object({ at: z.number().int().nonnegative() });
const activeLinkSchema = z
  .object({
    seq: z.number().int().positive(),
    instanceId: z.string().min(1),
    protocolVersion: z.number().int().positive(),
    proxyVersion: z.string().min(1).optional(),
    generation: z.uuid().optional(),
    connectedAt: z.number().int().nonnegative(),
  })
  .strict();
type ActiveLink = z.infer<typeof activeLinkSchema>;

/** Socket attachments are the only per-link state that survives hibernation. */
type Link =
  | { phase: 'challenge'; seq: number; nonce: string }
  | { phase: 'proving'; seq: number }
  | {
      phase: 'ready';
      seq: number;
      instanceId: string;
      protocolVersion: number;
      proxyVersion?: string;
      generation?: string;
      snapshotAt: number;
      acknowledged: boolean;
    };

const KEYS = {
  stack: 'stack',
  freshSentAt: 'fresh-sent-at',
  linkSeq: 'link-seq',
  activeLink: 'active-link',
  disconnected: 'disconnected',
  grant: (address: string) => `grant:${address}`,
  revocation: (address: string, allocationId: string) => `revocation:${address}/${allocationId}`,
};

function nonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

/**
 * One per AWS stack, named by its installation ID. It owns the stack proxy's link and the stack's
 * egress grants: which sandbox, allocation and policy each private address has. The Sandbox and
 * Environment Build DOs grant and revoke; the proxy mirrors the grants and asks here for audit and
 * SCM decisions, which go to the grant's owner. The proxy proves its instance role once per link.
 */
export class AwsStackProxy extends DurableObject<Env> {
  static {
    // oxlint-disable-next-line typescript/unbound-method -- The runtime marks the original prototype function.
    markRetryable(this.prototype.releaseHealth);
  }

  private grants: Map<string, AwsStackProxyGrant> | undefined;
  private activeLinkCache: ActiveLink | null | undefined;
  /** Body-carrying decisions in flight. Interleaved handlers share it, so it bounds memory. */
  private bodyDecisions = 0;
  async fetch(request: Request): Promise<Response> {
    const installationId = awsStackProxyInstallationIdSchema.safeParse(this.ctx.id.name);
    if (!installationId.success) return new Response('Not found', { status: 404 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      return new Response('Expected WebSocket upgrade', { status: 426 });
    // The proxy reconnects with backoff, so an unconfigured stack is a retry, not an error.
    if (!(await this.stackAuthority()))
      return new Response('Stack not configured', { status: 503 });
    const links = this.ctx.getWebSockets(LINK_TAG);
    const unproven = links.filter(socket => this.link(socket)?.phase !== 'ready');
    for (const socket of unproven.slice(0, Math.max(0, unproven.length - MAX_UNPROVEN_LINKS + 1)))
      socket.close(CLOSE.unavailable, 'too many links');
    const seq = await this.allocateSeq(links);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [LINK_TAG]);
    const link: Link = { phase: 'challenge', seq, nonce: nonce() };
    pair[1].serializeAttachment(link);
    this.send(pair[1], { type: 'challenge', nonce: link.nonce });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const link = this.link(socket);
    if (!link || typeof data !== 'string' || data.length > MAX_MESSAGE_BYTES)
      return socket.close(CLOSE.protocol, 'protocol error');
    let message: AwsStackProxyMessage;
    try {
      const parsed = awsStackProxyMessageSchema.safeParse(JSON.parse(data));
      if (!parsed.success) return socket.close(CLOSE.protocol, 'protocol error');
      message = parsed.data;
      // Release the raw frame: the parsed message owns the fields it needs.
      data = '';
    } catch {
      return socket.close(CLOSE.protocol, 'protocol error');
    }
    if (link.phase === 'challenge' && message.type === 'proof')
      return this.prove(socket, link, message);
    if (link.phase !== 'ready') return socket.close(CLOSE.protocol, 'protocol error');
    const active = await this.loadActiveLink();
    if (!active || active.seq !== link.seq) return socket.close(CLOSE.replaced, 'replaced');
    switch (message.type) {
      case 'heartbeat':
        return this.heartbeat(socket, link);
      case 'egress_diagnostics': {
        if (link.protocolVersion < AWS_STACK_PROXY_EGRESS_DIAGNOSTICS_MIN_PROTOCOL_VERSION) {
          logger
            .withFields({ reason: 'protocol_unsupported' })
            .warn('AWS stack proxy egress diagnostics ignored');
          return;
        }
        for (const count of message.diagnostics.counts) {
          logger
            .withFields({
              logTag: 'aws_stack_proxy_egress_failures',
              reason: count.reason,
              destinationBucket: count.destinationBucket,
              protocol: count.protocol,
              count: count.count,
              intervalMs: message.diagnostics.intervalMs,
              endedAt: message.diagnostics.endedAt,
            })
            .warn('AWS stack proxy egress failure diagnostics');
        }
        if (
          link.protocolVersion >= AWS_STACK_PROXY_EGRESS_CAPACITY_MIN_PROTOCOL_VERSION &&
          message.diagnostics.capacity
        ) {
          for (const capacity of message.diagnostics.capacity) {
            logger
              .withFields({
                logTag: 'aws_stack_proxy_listener_capacity',
                protocol: capacity.protocol,
                limit: capacity.limit,
                activeSockets: capacity.activeSockets,
                peakSockets: capacity.peakSockets,
                peakUtilization: capacity.peakUtilization,
                rejected: capacity.rejected,
                sustainedHighUtilization: capacity.sustainedHighUtilization,
                intervalMs: message.diagnostics.intervalMs,
                endedAt: message.diagnostics.endedAt,
              })
              .info('AWS stack proxy listener capacity');
            if (!capacity.sustainedHighUtilization) continue;
            logger
              .withFields({
                logTag: 'aws_stack_proxy_listener_capacity_warning',
                protocol: capacity.protocol,
                limit: capacity.limit,
                activeSockets: capacity.activeSockets,
                peakSockets: capacity.peakSockets,
                peakUtilization: capacity.peakUtilization,
                rejected: capacity.rejected,
                intervalMs: message.diagnostics.intervalMs,
                endedAt: message.diagnostics.endedAt,
              })
              .warn('AWS stack proxy listener capacity high');
          }
        }
        return;
      }
      case 'revoked':
        await this.ctx.storage.delete(KEYS.revocation(message.address, message.allocationId));
        return;
      case 'audit':
      case 'secret': {
        const grant = await this.grantFor(message.sandboxId, message.allocationId);
        const reply = await answerStackProxyRequest(this.env, grant, message, this.ctx);
        if (socket.readyState === WebSocket.OPEN) this.send(socket, reply);
        return;
      }
      case 'scm': {
        if (
          message.body !== undefined &&
          this.bodyDecisions >= AWS_STACK_PROXY_MAX_BODY_DECISIONS
        ) {
          logger
            .withFields({
              reason: 'graphql_body_limit',
              sandboxId: message.sandboxId,
              allocationId: message.allocationId,
            })
            .warn('AWS stack proxy SCM decision refused');
          if (socket.readyState === WebSocket.OPEN)
            this.send(socket, {
              type: 'scm_result',
              id: message.id,
              result: { kind: 'deny', status: 503 },
            });
          return;
        }
        const carriesBody = message.body !== undefined;
        if (carriesBody) this.bodyDecisions += 1;
        try {
          const grant = await this.grantFor(message.sandboxId, message.allocationId);
          const reply = await answerStackProxyRequest(this.env, grant, message, this.ctx);
          if (socket.readyState === WebSocket.OPEN) this.send(socket, reply);
        } finally {
          if (carriesBody) this.bodyDecisions -= 1;
        }
        return;
      }
      case 'git_sign': {
        // Signing exists only on protocol 3 and later; an older proxy never receives a
        // negotiated projection, so its signing request is refused before any grant lookup.
        if (!awsStackProxySupportsGitSigning(link.protocolVersion)) {
          logger
            .withFields({
              reason: 'protocol_unsupported',
              sandboxId: message.sandboxId,
              allocationId: message.allocationId,
            })
            .warn('AWS stack proxy signing request refused');
          if (socket.readyState === WebSocket.OPEN)
            this.send(socket, {
              type: 'git_sign_result',
              id: message.id,
              result: { kind: 'deny', status: 503 },
            });
          return;
        }
        // A commit object is at most 1 MiB, so it shares the body budget with GraphQL decisions.
        if (this.bodyDecisions >= AWS_STACK_PROXY_MAX_BODY_DECISIONS) {
          logger
            .withFields({
              reason: 'git_sign_body_limit',
              sandboxId: message.sandboxId,
              allocationId: message.allocationId,
            })
            .warn('AWS stack proxy signing request refused');
          if (socket.readyState === WebSocket.OPEN)
            this.send(socket, {
              type: 'git_sign_result',
              id: message.id,
              result: { kind: 'deny', status: 503 },
            });
          return;
        }
        this.bodyDecisions += 1;
        try {
          const grant = await this.grantFor(message.sandboxId, message.allocationId);
          const reply = await answerStackProxyRequest(this.env, grant, message, this.ctx);
          if (socket.readyState === WebSocket.OPEN) this.send(socket, reply);
        } finally {
          this.bodyDecisions -= 1;
        }
        return;
      }
      default:
        return socket.close(CLOSE.protocol, 'protocol error');
    }
  }

  async webSocketClose(): Promise<void> {}
  async webSocketError(): Promise<void> {}

  /**
   * Records where the stack proxy's instance role lives. Setup calls this before a launch and a
   * connection check calls it after reading the stack. A disconnect is final for the installation:
   * the marker stays, so no later call restores authority. A fresh setup uses a new installation.
   */
  async configure(stack: AwsStackProxyStack, capability?: string): Promise<boolean> {
    this.authorizeCall('configure', capability);
    const next = awsStackProxyStackSchema.parse(stack);
    const current = await this.stackAuthority();
    if (current && JSON.stringify(current) === JSON.stringify(next)) return true;
    // The marker check and the authority write must commit together: a disconnect that runs
    // between them must still leave the installation revoked.
    const authorized = await this.ctx.storage.transaction(async txn => {
      if (disconnectedSchema.safeParse(await txn.get(KEYS.disconnected)).success) return false;
      await txn.put(KEYS.stack, next);
      await txn.delete(KEYS.activeLink);
      return true;
    });
    if (!authorized) return false;
    this.activeLinkCache = null;
    // A link proven against another account must prove itself again.
    for (const socket of this.ctx.getWebSockets(LINK_TAG))
      socket.close(CLOSE.unauthorized, 'stack changed');
    return true;
  }

  /** Disconnects the stack proxy and keeps its authority revoked across later grants and boots. */
  async disconnect(capability?: string): Promise<void> {
    this.authorizeCall('disconnect', capability);
    await this.ctx.storage.put(KEYS.disconnected, { at: Date.now() });
    await this.ctx.storage.delete([KEYS.stack, KEYS.activeLink, KEYS.freshSentAt]);
    this.activeLinkCache = null;
    this.grants = undefined;
    // Fence the live link before cleanup so it cannot renew or answer while grants are deleted.
    for (const socket of this.ctx.getWebSockets(LINK_TAG))
      socket.close(CLOSE.unauthorized, 'stack disconnected');
    const keys = await this.grantKeys();
    for (let start = 0; start < keys.length; start += DELETE_BATCH)
      await this.ctx.storage.delete(keys.slice(start, start + DELETE_BATCH));
  }

  /** A snapshot alone cannot prove that the proxy has applied it. */
  async releaseHealth(account: string, region: string, capability?: string) {
    this.authorizeCall('releaseHealth', capability);
    const requested = awsStackProxyStackSchema.safeParse({ accountId: account, region });
    if (!requested.success) return null;
    const stack = await this.stackAuthority();
    if (
      !stack ||
      stack.accountId !== requested.data.accountId ||
      stack.region !== requested.data.region
    )
      return null;
    const active = await this.loadActiveLink();
    if (!active) return null;
    const heartbeat = await this.ctx.storage.get<number>(KEYS.freshSentAt);
    const socket = this.readyLink(active.seq);
    const link = socket && this.link(socket);
    if (
      link?.phase !== 'ready' ||
      !link.acknowledged ||
      !heartbeat ||
      heartbeat <= active.connectedAt ||
      Date.now() - heartbeat >= AWS_STACK_PROXY_FRESHNESS_MS
    )
      return null;
    return {
      version: active.proxyVersion,
      protocol: active.protocolVersion,
      connectedAt: active.connectedAt,
      heartbeat,
    };
  }

  /** Current live proxy link status for stack verification and settings display. */
  async status(capability?: string): Promise<AwsProxyStatus> {
    this.authorizeCall('status', capability);
    const active = await this.loadActiveLink();
    const ready = active ? this.readyLink(active.seq) : undefined;
    if (!active || !ready) return { connected: false };
    return {
      connected: true,
      instanceId: active.instanceId,
      protocolVersion: active.protocolVersion,
      ...(active.proxyVersion ? { proxyVersion: active.proxyVersion } : {}),
      connectedAt: active.connectedAt,
    };
  }

  /** Gives a sandbox address egress. A newer allocation on the address replaces the older one. */
  async grant(
    stack: AwsStackProxyStack,
    value: AwsStackProxyGrant,
    capability?: string
  ): Promise<void> {
    this.authorizeCall('grant', capability);
    const authority = await this.stackAuthority();
    if (!authority) throw new Error('AWS stack proxy is not configured');
    if (JSON.stringify(authority) !== JSON.stringify(awsStackProxyStackSchema.parse(stack)))
      throw new Error('AWS stack proxy belongs to another stack');
    const grant = awsStackProxyGrantSchema.parse(value);
    const grants = await this.loadGrants();
    if (!grants.has(grant.address) && grants.size >= AWS_STACK_PROXY_MAX_GRANTS)
      throw new Error('AWS stack proxy grant limit reached');
    await this.ctx.storage.put(KEYS.grant(grant.address), grant);
    grants.set(grant.address, grant);
    const active = await this.loadActiveLink();
    const ready = active ? this.readyLink(active.seq) : undefined;
    if (ready) this.send(ready, { type: 'grant', grant });
  }

  /**
   * Withdraws an allocation's egress. `revoked` means the proxy holds no grant for it: it
   * acknowledged the revoke, replaced its grants from a later snapshot, or has had no renewal for
   * longer than its grants last. Only then may the caller stop, reuse or terminate the address.
   */
  async revoke(
    address: string,
    allocationId: string,
    capability?: string
  ): Promise<'revoked' | 'pending'> {
    this.authorizeCall('revoke', capability);
    const key = KEYS.revocation(z.ipv4().parse(address), z.uuid().parse(allocationId));
    const grants = await this.loadGrants();
    if (grants.get(address)?.allocationId === allocationId) {
      // The revocation marker and the grant removal must commit together: a
      // marker without the removal reports 'revoked' while egress stays live.
      await this.ctx.storage.transaction(async txn => {
        await txn.put(key, { requestedAt: Date.now() });
        await txn.delete(KEYS.grant(address));
      });
      grants.delete(address);
    }
    if (!revocationSchema.safeParse(await this.ctx.storage.get(key)).success) return 'revoked';
    const freshSentAt = z
      .number()
      .catch(0)
      .parse(await this.ctx.storage.get(KEYS.freshSentAt));
    if (Date.now() - freshSentAt > AWS_STACK_PROXY_FRESHNESS_MS + EXPIRY_MARGIN_MS) {
      await this.ctx.storage.delete(key);
      return 'revoked';
    }
    // The proxy answers every revoke, so repeating one recovers a message the link lost.
    const active = await this.loadActiveLink();
    const ready = active ? this.readyLink(active.seq) : undefined;
    if (ready) this.send(ready, { type: 'revoke', address, allocationId });
    return 'pending';
  }

  private authorizeCall(method: string, capability: string | undefined): void {
    assertDoCapability(this.env, 'AwsStackProxy', method, this.ctx.id.name, capability);
  }

  private async prove(
    socket: WebSocket,
    link: Extract<Link, { phase: 'challenge' }>,
    message: Extract<AwsStackProxyMessage, { type: 'proof' }>
  ) {
    // A nonce is good for one proof, whatever its outcome.
    socket.serializeAttachment({ phase: 'proving', seq: link.seq } satisfies Link);
    const stack = await this.stackAuthority();
    if (!stack) return socket.close(CLOSE.unavailable, 'stack not configured');
    let instanceId: string;
    try {
      ({ instanceId } = await verifyAwsStackProxyProof({
        proof: message.proof,
        nonce: link.nonce,
        region: stack.region,
        accountId: stack.accountId,
        installationId: this.ctx.id.name ?? '',
      }));
    } catch (error) {
      const code = error instanceof AwsStackProxyProofError ? error.code : 'unavailable';
      logger.withFields({ code }).warn('AWS stack proxy proof rejected');
      return socket.close(
        code === 'unavailable' ? CLOSE.unavailable : CLOSE.unauthorized,
        'proof rejected'
      );
    }
    if (socket.readyState !== WebSocket.OPEN) return;
    // Fence by monotonic link sequence: a slower older handshake can never displace a newer proxy.
    const current = await this.loadActiveLink();
    if (current && link.seq <= current.seq) return socket.close(CLOSE.replaced, 'replaced');
    // Re-check stack authority in case disconnect() or configure() ran during STS verification.
    if (!(await this.stackAuthority())) return socket.close(CLOSE.unauthorized, 'stack changed');
    for (const other of this.ctx.getWebSockets(LINK_TAG))
      if (other !== socket && this.link(other)?.phase === 'ready')
        other.close(CLOSE.replaced, 'replaced');
    const snapshotAt = Date.now();
    const nextActive: ActiveLink = {
      seq: link.seq,
      instanceId,
      protocolVersion: message.protocolVersion,
      ...(message.proxyVersion ? { proxyVersion: message.proxyVersion } : {}),
      ...(message.generation ? { generation: message.generation } : {}),
      connectedAt: snapshotAt,
    };
    await this.ctx.storage.put(KEYS.activeLink, nextActive);
    this.activeLinkCache = nextActive;
    socket.serializeAttachment({
      phase: 'ready',
      seq: link.seq,
      instanceId,
      protocolVersion: message.protocolVersion,
      ...(message.proxyVersion ? { proxyVersion: message.proxyVersion } : {}),
      ...(message.generation ? { generation: message.generation } : {}),
      snapshotAt,
      acknowledged: false,
    } satisfies Link);
    const sent = this.send(socket, {
      type: 'snapshot',
      grants: [...(await this.loadGrants()).values()],
      freshForMs: AWS_STACK_PROXY_FRESHNESS_MS,
    });
    if (sent) await this.ctx.storage.put(KEYS.freshSentAt, snapshotAt);
  }

  private async heartbeat(socket: WebSocket, link: Extract<Link, { phase: 'ready' }>) {
    if (!link.acknowledged) {
      // Messages arrive in order, so this heartbeat proves the proxy applied the snapshot.
      socket.serializeAttachment({ ...link, acknowledged: true } satisfies Link);
      const revocations = await this.ctx.storage.list({ prefix: 'revocation:' });
      const settled = [...revocations]
        .filter(([, value]) => {
          const parsed = revocationSchema.safeParse(value);
          return !parsed.success || parsed.data.requestedAt <= link.snapshotAt;
        })
        .map(([key]) => key);
      if (settled.length) await this.ctx.storage.delete(settled);
    }
    // A heartbeat can arrive in the same millisecond as the snapshot, so keep
    // the renewal timestamp strictly after the snapshot it acknowledges.
    const renewedAt = Math.max(Date.now(), link.snapshotAt + 1);
    const sent = this.send(socket, {
      type: 'renew',
      freshForMs: AWS_STACK_PROXY_FRESHNESS_MS,
    });
    if (sent) await this.ctx.storage.put(KEYS.freshSentAt, renewedAt);
  }

  /** The proxy names a sandbox and allocation; only a matching grant row authorizes the request. */
  private async grantFor(sandboxId: string, allocationId: string) {
    for (const grant of (await this.loadGrants()).values())
      if (grant.allocationId === allocationId && grant.sandboxId === sandboxId) return grant;
    return undefined;
  }

  /** The stack this installation is authorized for, or undefined when never set or disconnected. */
  private async stackAuthority(): Promise<AwsStackProxyStack | undefined> {
    const stack = awsStackProxyStackSchema.safeParse(await this.ctx.storage.get(KEYS.stack));
    if (!stack.success) return undefined;
    if (disconnectedSchema.safeParse(await this.ctx.storage.get(KEYS.disconnected)).success)
      return undefined;
    return stack.data;
  }

  private async grantKeys(): Promise<string[]> {
    return [...(await this.ctx.storage.list({ prefix: 'grant:' })).keys()];
  }

  private async loadGrants() {
    if (this.grants) return this.grants;
    const grants = new Map<string, AwsStackProxyGrant>();
    for (const value of (await this.ctx.storage.list({ prefix: 'grant:' })).values()) {
      const grant = awsStackProxyGrantSchema.parse(value);
      grants.set(grant.address, grant);
    }
    this.grants = grants;
    return grants;
  }

  private async allocateSeq(links: readonly WebSocket[]): Promise<number> {
    const stored = z
      .number()
      .int()
      .nonnegative()
      .catch(0)
      .parse(await this.ctx.storage.get(KEYS.linkSeq));
    const liveMax = Math.max(0, ...links.map(socket => this.link(socket)?.seq ?? 0));
    const next = Math.max(stored, liveMax) + 1;
    await this.ctx.storage.put(KEYS.linkSeq, next);
    return next;
  }

  private async loadActiveLink(): Promise<ActiveLink | null> {
    if (this.activeLinkCache !== undefined) return this.activeLinkCache;
    const parsed = activeLinkSchema.safeParse(await this.ctx.storage.get(KEYS.activeLink));
    this.activeLinkCache = parsed.success ? parsed.data : null;
    return this.activeLinkCache;
  }

  private readyLink(activeSeq: number) {
    return this.ctx.getWebSockets(LINK_TAG).find(socket => {
      const link = this.link(socket);
      return (
        socket.readyState === WebSocket.OPEN && link?.phase === 'ready' && link.seq === activeSeq
      );
    });
  }

  private link(socket: WebSocket): Link | undefined {
    return (socket.deserializeAttachment() as Link | null) ?? undefined;
  }

  /** A dead link must not fail an RPC whose durable writes already committed. */
  private send(socket: WebSocket, message: AwsStackProxyWorkerMessage): boolean {
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }
}
