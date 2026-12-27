import { createConnectionTicketCodec, type ParsedConnectionTicket } from '@kilocode/worker-utils';
import type { Env } from '../env';

type CreateConnectionTicketNamespace = Pick<Env['CONNECTION_TICKET_DO'], 'idFromName' | 'get'>;
type ResolveConnectionTicketNamespace = Pick<Env['CONNECTION_TICKET_DO'], 'idFromString' | 'get'>;

export { connectionTicketShardName } from '@kilocode/worker-utils';
export type { ParsedConnectionTicket };

export const CONNECTION_TICKET_SHARD_COUNT = 8;

const codec = createConnectionTicketCodec({
  macDomain: 'session-ingest:connection-ticket',
  shardCount: CONNECTION_TICKET_SHARD_COUNT,
  modeInMac: true,
  subscriptionCapability: true,
});

/**
 * The signed prefix identifies one ConnectionTicketDO object, its expiry, and the ticket mode.
 * It is `<object id>_<expiresAt hex>_<HMAC-SHA256 hex>` and is joined to the ticket secret
 * with a single dot, so the wire ticket stays opaque and is not JWT-shaped.
 */
export function signConnectionTicket(
  keySecret: string,
  objectId: string,
  expiresAt: number,
  subscriptionOnly = false
): Promise<string> {
  return codec.signConnectionTicket(keySecret, objectId, expiresAt, subscriptionOnly);
}

/**
 * Sign a v2 ticket prefix that binds the per-ticket secret into the MAC alongside the
 * shard object id, expiry, and ticket mode, so a forged secret paired with a captured
 * prefix fails edge MAC verification before touching any Durable Object shard.
 */
export function signConnectionTicketV2(
  keySecret: string,
  objectId: string,
  expiresAt: number,
  secret: string,
  subscriptionOnly = false
): Promise<string> {
  return codec.signConnectionTicketV2(keySecret, objectId, expiresAt, secret, subscriptionOnly);
}

/**
 * Parse a ticket without reading a secret or touching a Durable Object. The prefix must be
 * strict and canonical; the secret is a UUID, optionally capability-marked for subscription.
 */
export function parseConnectionTicket(ticket: string): ParsedConnectionTicket | null {
  return codec.parseConnectionTicket(ticket);
}

/** Verify the prefix MAC in constant time via the runtime's HMAC verifier. */
export function verifyConnectionTicket(
  keySecret: string,
  parsed: ParsedConnectionTicket
): Promise<boolean> {
  return codec.verifyConnectionTicket(keySecret, parsed);
}

/** Whether a ticket matches the signed format emitted by `createConnectionTicket`. */
export function isConnectionTicketFormat(ticket: string): boolean {
  return codec.isConnectionTicketFormat(ticket);
}

/**
 * Create the object and opaque signed ticket for a new one-use connection ticket.
 *
 * Minting picks one of `CONNECTION_TICKET_SHARD_COUNT` warm named shards
 * (`ticket-shard-0`..`ticket-shard-7`) with the runtime CSPRNG instead of a fresh
 * unnamed object id, so tickets avoid per-ticket cold SQLite Durable Object
 * provisioning while preserving the exact signed opaque wire format. Each shard
 * stores a per-secret keyed slot. The object id routes the consume, the expiry
 * bounds it, and the random secret authorizes it. Newly minted tickets use the
 * v2 secret-bound MAC (`signConnectionTicketV2`), while `verifyConnectionTicket`
 * retains v1 fallback so in-flight pre-cutover tickets redeem cleanly. The
 * subscription marker is part of the secret and MAC so an old parser or stripped
 * capability cannot upgrade the ticket.
 */
export function createConnectionTicket(
  namespace: CreateConnectionTicketNamespace,
  signingSecret: string,
  expiresAt: number,
  subscriptionOnly = false
) {
  return codec.createConnectionTicket(namespace, signingSecret, expiresAt, subscriptionOnly);
}

/**
 * Resolve a ticket from `createConnectionTicket`, or null for a malformed, expired,
 * forged, or unknown ticket. Format and expiry are checked first; the MAC is verified
 * before the Durable Object namespace is touched.
 */
export function resolveConnectionTicket(
  namespace: ResolveConnectionTicketNamespace,
  ticket: string,
  signingSecret: string,
  now = Date.now()
) {
  return codec.resolveConnectionTicket(namespace, ticket, signingSecret, now);
}
