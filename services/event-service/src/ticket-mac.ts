const encoder = new TextEncoder();

/**
 * Domain separation from JWT signing: the same NEXTAUTH_SECRET keys both, so the MAC input
 * names this use and never overlaps the input to a signed token.
 */
const TICKET_MAC_DOMAIN = 'event-service:connection-ticket:v1';

const OBJECT_ID_PATTERN = /^[0-9a-f]{64}$/;
const HEX_PATTERN = /^[0-9a-f]+$/;
const MAC_PATTERN = /^[0-9a-f]{64}$/;

export type ParsedConnectionTicket = {
  objectId: string;
  expiresAt: number;
  macHex: string;
  secret: string;
};

function macInput(objectId: string, expiresAt: number): Uint8Array<ArrayBufferLike> {
  return encoder.encode(`${TICKET_MAC_DOMAIN}\0${objectId}\0${expiresAt.toString(16)}`);
}

async function importMacKey(secret: string): Promise<CryptoKey> {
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
 * The signed prefix identifies one ConnectionTicketDO object and its expiry. It is
 * `<object id>_<expiresAt hex>_<HMAC-SHA256 hex>` and is joined to the ticket secret
 * with a single dot, so the wire ticket stays opaque and is not JWT-shaped.
 */
export async function signConnectionTicket(
  keySecret: string,
  objectId: string,
  expiresAt: number
): Promise<string> {
  const key = await importMacKey(keySecret);
  const signature = await crypto.subtle.sign('HMAC', key, macInput(objectId, expiresAt));
  return `${objectId}_${expiresAt.toString(16)}_${toHex(new Uint8Array(signature))}`;
}

/** Parse the signed prefix and secret without reading the key or touching a Durable Object. */
export function parseConnectionTicket(ticket: string): ParsedConnectionTicket | null {
  const parts = ticket.split('.');
  if (parts.length !== 2) return null;
  const [prefix, secret] = parts;
  if (!prefix || !secret) return null;
  const fields = prefix.split('_');
  if (fields.length !== 3) return null;
  const [objectId, expiresHex, macHex] = fields;
  if (!objectId || !expiresHex || !macHex) return null;
  if (!OBJECT_ID_PATTERN.test(objectId)) return null;
  if (!HEX_PATTERN.test(expiresHex) || !MAC_PATTERN.test(macHex)) return null;
  const expiresAt = Number.parseInt(expiresHex, 16);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;
  if (expiresAt.toString(16) !== expiresHex) return null;
  return { objectId, expiresAt, macHex, secret };
}

/** Verify the prefix MAC in constant time via the runtime's HMAC verifier. */
export async function verifyConnectionTicket(
  keySecret: string,
  parsed: ParsedConnectionTicket
): Promise<boolean> {
  const key = await importMacKey(keySecret);
  return crypto.subtle.verify(
    'HMAC',
    key,
    fromHex(parsed.macHex),
    macInput(parsed.objectId, parsed.expiresAt)
  );
}
