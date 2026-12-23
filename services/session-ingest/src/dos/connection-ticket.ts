import { CONNECTION_TICKET_MAX_LENGTH } from '@kilocode/session-ingest-contracts';
import type { Env } from '../env';

type CreateConnectionTicketNamespace = Pick<Env['CONNECTION_TICKET_DO'], 'idFromName' | 'get'>;
type ResolveConnectionTicketNamespace = Pick<Env['CONNECTION_TICKET_DO'], 'idFromString' | 'get'>;

export const CONNECTION_TICKET_SHARD_COUNT = 8;

export function connectionTicketShardName(index: number): string {
  return `ticket-shard-${index}`;
}

const encoder = new TextEncoder();

/**
 * Domain separation from JWT signing: the same NEXTAUTH_SECRET keys both, so the MAC input
 * names this use and never overlaps the input to a signed token or another service's tickets.
 */
const TICKET_MAC_DOMAIN = 'session-ingest:connection-ticket:v1';
const TICKET_MAC_DOMAIN_V2 = 'session-ingest:connection-ticket:v2';

const OBJECT_ID_FORMAT = /^[0-9a-f]{64}$/;
const HEX_FORMAT = /^[0-9a-f]+$/;
const MAC_FORMAT = /^[0-9a-f]{64}$/;
const SECRET_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ParsedConnectionTicket = {
  objectId: string;
  expiresAt: number;
  macHex: string;
  secret: string;
  subscriptionOnly: boolean;
};

function macInput(
  objectId: string,
  expiresAt: number,
  subscriptionOnly: boolean
): Uint8Array<ArrayBufferLike> {
  const mode = subscriptionOnly ? 'subscription' : 'full';
  return encoder.encode(`${TICKET_MAC_DOMAIN}\0${objectId}\0${expiresAt.toString(16)}\0${mode}`);
}

function macInputV2(
  objectId: string,
  expiresAt: number,
  subscriptionOnly: boolean,
  secret: string
): Uint8Array<ArrayBufferLike> {
  const mode = subscriptionOnly ? 'subscription' : 'full';
  return encoder.encode(
    `${TICKET_MAC_DOMAIN_V2}\0${objectId}\0${expiresAt.toString(16)}\0${mode}\0${secret}`
  );
}

async function importMacKey(secret: string): Promise<CryptoKey> {
  if (secret === '') throw new Error('Connection ticket signing secret is empty');
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * The signed prefix identifies one ConnectionTicketDO object, its expiry, and the ticket mode.
 * It is `<object id>_<expiresAt hex>_<HMAC-SHA256 hex>` and is joined to the ticket secret
 * with a single dot, so the wire ticket stays opaque and is not JWT-shaped.
 */
export async function signConnectionTicket(
  keySecret: string,
  objectId: string,
  expiresAt: number,
  subscriptionOnly = false
): Promise<string> {
  if (!OBJECT_ID_FORMAT.test(objectId) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new TypeError('Invalid connection ticket prefix input');
  }
  const key = await importMacKey(keySecret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    macInput(objectId, expiresAt, subscriptionOnly)
  );
  return `${objectId}_${expiresAt.toString(16)}_${toHex(new Uint8Array(signature))}`;
}

function isValidTicketSecret(secret: string, subscriptionOnly: boolean): boolean {
  if (subscriptionOnly) {
    return (
      secret.startsWith('subscription.') && SECRET_FORMAT.test(secret.slice('subscription.'.length))
    );
  }
  return SECRET_FORMAT.test(secret);
}

/**
 * Sign a v2 ticket prefix that binds the per-ticket secret into the MAC alongside the
 * shard object id, expiry, and ticket mode, so a forged secret paired with a captured
 * prefix fails edge MAC verification before touching any Durable Object shard.
 */
export async function signConnectionTicketV2(
  keySecret: string,
  objectId: string,
  expiresAt: number,
  secret: string,
  subscriptionOnly = false
): Promise<string> {
  if (
    !OBJECT_ID_FORMAT.test(objectId) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0 ||
    secret === '' ||
    !isValidTicketSecret(secret, subscriptionOnly)
  ) {
    throw new TypeError('Invalid connection ticket prefix input');
  }
  const key = await importMacKey(keySecret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    macInputV2(objectId, expiresAt, subscriptionOnly, secret)
  );
  return `${objectId}_${expiresAt.toString(16)}_${toHex(new Uint8Array(signature))}`;
}

/**
 * Parse a ticket without reading a secret or touching a Durable Object. The prefix must be
 * strict and canonical; the secret is a UUID, optionally capability-marked for subscription.
 */
export function parseConnectionTicket(ticket: string): ParsedConnectionTicket | null {
  if (ticket.length > CONNECTION_TICKET_MAX_LENGTH) return null;
  const parts = ticket.split('.');
  if (parts.length < 2 || parts.length > 3) return null;
  const [prefix, first, third] = parts;
  if (!prefix || !first) return null;

  let secret: string;
  let subscriptionOnly: boolean;
  if (parts.length === 2) {
    if (!SECRET_FORMAT.test(first)) return null;
    secret = first;
    subscriptionOnly = false;
  } else {
    if (first !== 'subscription' || !third || !SECRET_FORMAT.test(third)) return null;
    secret = `subscription.${third}`;
    subscriptionOnly = true;
  }

  const fields = prefix.split('_');
  if (fields.length !== 3) return null;
  const [objectId, expiresHex, macHex] = fields;
  if (!objectId || !expiresHex || !macHex) return null;
  if (!OBJECT_ID_FORMAT.test(objectId)) return null;
  if (!HEX_FORMAT.test(expiresHex) || !MAC_FORMAT.test(macHex)) return null;
  const expiresAt = Number.parseInt(expiresHex, 16);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;
  if (expiresAt.toString(16) !== expiresHex) return null;

  return { objectId, expiresAt, macHex, secret, subscriptionOnly };
}

/** Verify the prefix MAC in constant time via the runtime's HMAC verifier. */
export async function verifyConnectionTicket(
  keySecret: string,
  parsed: ParsedConnectionTicket
): Promise<boolean> {
  if (keySecret === '') return false;
  const key = await importMacKey(keySecret);
  const macBytes = fromHex(parsed.macHex);
  if (
    await crypto.subtle.verify(
      'HMAC',
      key,
      macBytes,
      macInputV2(parsed.objectId, parsed.expiresAt, parsed.subscriptionOnly, parsed.secret)
    )
  ) {
    return true;
  }
  return crypto.subtle.verify(
    'HMAC',
    key,
    macBytes,
    macInput(parsed.objectId, parsed.expiresAt, parsed.subscriptionOnly)
  );
}

/** Whether a ticket matches the signed format emitted by `createConnectionTicket`. */
export function isConnectionTicketFormat(ticket: string): boolean {
  return parseConnectionTicket(ticket) !== null;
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
export async function createConnectionTicket(
  namespace: CreateConnectionTicketNamespace,
  signingSecret: string,
  expiresAt: number,
  subscriptionOnly = false
) {
  if (signingSecret === '') throw new Error('Connection ticket signing secret is empty');
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new TypeError('Invalid connection ticket expiry');
  }
  const shardBytes = new Uint8Array(1);
  crypto.getRandomValues(shardBytes);
  const shard = (shardBytes[0] ?? 0) % CONNECTION_TICKET_SHARD_COUNT;
  const id = namespace.idFromName(connectionTicketShardName(shard));
  const random = crypto.randomUUID();
  const secret = subscriptionOnly ? `subscription.${random}` : random;
  const prefix = await signConnectionTicketV2(
    signingSecret,
    id.toString(),
    expiresAt,
    secret,
    subscriptionOnly
  );
  return {
    ticket: `${prefix}.${secret}`,
    secret,
    getStub: () => namespace.get(id),
  };
}

/**
 * Resolve a ticket from `createConnectionTicket`, or null for a malformed, expired,
 * forged, or unknown ticket. Format and expiry are checked first; the MAC is verified
 * before the Durable Object namespace is touched.
 */
export async function resolveConnectionTicket(
  namespace: ResolveConnectionTicketNamespace,
  ticket: string,
  signingSecret: string,
  now = Date.now()
) {
  const parsed = parseConnectionTicket(ticket);
  if (!parsed || parsed.expiresAt <= now) return null;
  if (!(await verifyConnectionTicket(signingSecret, parsed))) return null;
  let id: DurableObjectId;
  try {
    id = namespace.idFromString(parsed.objectId);
  } catch {
    return null;
  }
  return {
    secret: parsed.secret,
    subscriptionOnly: parsed.subscriptionOnly,
    stub: namespace.get(id),
  };
}
