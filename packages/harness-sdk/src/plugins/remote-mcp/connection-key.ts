import type { RemoteMcpClientDeps } from './deps.js';
import type { RemoteMcpServer } from './server.js';

/**
 * A connection's cache key covers everything that makes two initialized
 * sessions interchangeable: the endpoint, its auth mode and headers, the
 * caller's function identities, and the credential it was opened with.
 */

const identities = new WeakMap<object, number>();
const identitySequence = { next: 0 };

const identityOf = (value: object): number => {
  const held = identities.get(value);
  if (held !== undefined) {
    return held;
  }
  identitySequence.next += 1;
  identities.set(value, identitySequence.next);
  return identitySequence.next;
};

const identityAt = (holder: object, name: string): number => {
  const value: unknown = Reflect.get(holder, name);
  if (typeof value === 'function' || (typeof value === 'object' && value !== null)) {
    return identityOf(value);
  }
  return 0;
};

const compareText = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

const canonicalEntries = (
  value: Readonly<Record<string, string>> | undefined
): readonly (readonly [string, string])[] => {
  const headers: Readonly<Record<string, string>> = value ?? {};
  return Object.entries(headers).sort(([left], [right]) => compareText(left, right));
};

const connectionKey = (
  server: RemoteMcpServer,
  deps: RemoteMcpClientDeps,
  credential: Readonly<Record<string, string>>
): string =>
  JSON.stringify([
    server.url,
    server.auth.type,
    canonicalEntries(server.headers),
    identityAt(deps, 'fetch'),
    identityAt(deps, 'resolveHostAddresses'),
    identityAt(deps, 'jsonSchemaValidator'),
    identityAt(deps, 'authProvider'),
    canonicalEntries(credential),
  ]);

export { connectionKey };
