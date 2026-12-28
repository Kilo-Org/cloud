import {
  connectionTicketShardName as sharedConnectionTicketShardName,
  createConnectionTicketCodec,
  type ParsedConnectionTicket,
} from '@kilocode/worker-utils';

/** Warm shard DOs share one object per shard, so tickets are stored under per-secret keys. */
export const CONNECTION_TICKET_SHARD_COUNT = 16;

export type { ParsedConnectionTicket };

const codec = createConnectionTicketCodec({
  macDomain: 'event-service:connection-ticket',
  shardCount: CONNECTION_TICKET_SHARD_COUNT,
  modeInMac: false,
  subscriptionCapability: false,
});

/**
 * The signed prefix identifies one ConnectionTicketDO object and its expiry. It is
 * `<object id>_<expiresAt hex>_<HMAC-SHA256 hex>` and is joined to the ticket secret
 * with a single dot, so the wire ticket stays opaque and is not JWT-shaped.
 */
export function signConnectionTicket(
  keySecret: string,
  objectId: string,
  expiresAt: number
): Promise<string> {
  return codec.signConnectionTicket(keySecret, objectId, expiresAt, false);
}

/** Sign a v2 ticket prefix whose MAC binds the ticket secret, so forged secrets fail at the MAC. */
export function signConnectionTicketV2(
  keySecret: string,
  objectId: string,
  expiresAt: number,
  secret: string
): Promise<string> {
  return codec.signConnectionTicketV2(keySecret, objectId, expiresAt, secret, false);
}

/** Parse the signed prefix and secret without reading the key or touching a Durable Object. */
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

export function connectionTicketShardName(shard: number): string {
  return sharedConnectionTicketShardName(shard);
}

/** Pick a shard uniformly from one CSPRNG byte; 256 is a multiple of 16, so no bias. */
export function pickConnectionTicketShard(): number {
  return codec.pickConnectionTicketShard();
}
