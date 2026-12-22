import type { Env } from '../env';

type ConnectionTicketNamespace = Pick<
  Env['CONNECTION_TICKET_DO'],
  'newUniqueId' | 'idFromString' | 'get'
>;

/**
 * Create the object and opaque ticket for a new one-use connection ticket.
 *
 * The object uses `newUniqueId`, not `idFromName`: the first access to a named
 * object waits for a global check that no other location created the same
 * name. The object id routes the consume, and the random secret authorizes it.
 * The subscription marker is part of the secret so an old parser cannot upgrade the ticket.
 */
export function createConnectionTicket(
  namespace: ConnectionTicketNamespace,
  subscriptionOnly = false
) {
  const id = namespace.newUniqueId();
  const random = crypto.randomUUID();
  const secret = subscriptionOnly ? `subscription.${random}` : random;
  return {
    ticket: `${id.toString()}.${secret}`,
    secret,
    getStub: () => namespace.get(id),
  };
}

const OBJECT_ID_FORMAT = /^[0-9a-f]{64}$/;
const SECRET_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ParsedConnectionTicket = {
  objectId: string;
  secret: string;
  subscriptionOnly: boolean;
};

/** Split a ticket into its parts without validating the id against a namespace. */
function splitConnectionTicket(ticket: string): ParsedConnectionTicket | null {
  const [objectId, key, suffix, ...rest] = ticket.split('.');
  if (!objectId || !key || rest.length > 0) return null;
  const subscriptionOnly = key === 'subscription' && Boolean(suffix);
  if (suffix !== undefined && !subscriptionOnly) return null;
  return {
    objectId,
    secret: subscriptionOnly ? `${key}.${suffix}` : key,
    subscriptionOnly,
  };
}

/** Whether a ticket matches the format emitted by `createConnectionTicket`. */
export function isConnectionTicketFormat(ticket: string): boolean {
  const parsed = splitConnectionTicket(ticket);
  if (!parsed || !OBJECT_ID_FORMAT.test(parsed.objectId)) return false;
  const secret = parsed.subscriptionOnly
    ? parsed.secret.slice('subscription.'.length)
    : parsed.secret;
  return SECRET_FORMAT.test(secret);
}

/** Resolve a ticket from `createConnectionTicket`, or null for a malformed ticket. */
export function resolveConnectionTicket(namespace: ConnectionTicketNamespace, ticket: string) {
  const parsed = splitConnectionTicket(ticket);
  if (!parsed) return null;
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
