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

/** Resolve a ticket from `createConnectionTicket`, or null for a malformed ticket. */
export function resolveConnectionTicket(namespace: ConnectionTicketNamespace, ticket: string) {
  const [objectId, key, suffix, ...rest] = ticket.split('.');
  if (!objectId || !key || rest.length > 0) return null;
  const subscriptionOnly = key === 'subscription' && Boolean(suffix);
  if (suffix !== undefined && !subscriptionOnly) return null;
  let id: DurableObjectId;
  try {
    id = namespace.idFromString(objectId);
  } catch {
    return null;
  }
  return {
    secret: subscriptionOnly ? `${key}.${suffix}` : key,
    subscriptionOnly,
    stub: namespace.get(id),
  };
}
