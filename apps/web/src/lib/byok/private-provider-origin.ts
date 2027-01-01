import type {
  ByokPrivateProviderConnection,
  ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import { getByokPrivateProviderBaseUrls } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';

/** The origin of a private provider URL; null when it is not a URL. */
export function getPrivateProviderOrigin(url: string): string | null {
  try {
    const { origin } = new URL(url.trim());
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

type PrivateProviderUrlRoot = { origin: string; pathname: string };

function rawPathname(trimmedUrl: string): string | null {
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(trimmedUrl);
  if (!scheme) return null;
  const authorityStart = scheme[0].length;
  let pathStart = trimmedUrl.length;
  for (const delimiter of ['/', '\\', '?', '#']) {
    const index = trimmedUrl.indexOf(delimiter, authorityStart);
    if (index !== -1 && index < pathStart) pathStart = index;
  }
  if (trimmedUrl[pathStart] !== '/' && trimmedUrl[pathStart] !== '\\') return '';
  let pathEnd = trimmedUrl.length;
  for (const delimiter of ['?', '#']) {
    const index = trimmedUrl.indexOf(delimiter, pathStart);
    if (index !== -1 && index < pathEnd) pathEnd = index;
  }
  return trimmedUrl.slice(pathStart, pathEnd);
}

/**
 * Whether a URL or URL reference path contains dot-segments or percent-encoded path separators.
 * Call before resolving a relative reference, since URL parsing resolves dot-segments.
 */
export function privateProviderUrlPathIsUnsafe(url: string): boolean {
  const trimmed = url.trim();
  if (/[\t\n\r]/.test(trimmed)) return true;
  const path = rawPathname(trimmed) ?? trimmed.split(/[?#]/, 1)[0];
  return (
    /%2e|%2f|%5c/i.test(path) ||
    path.split(/[\\/]/).some(segment => segment === '.' || segment === '..')
  );
}

/**
 * The origin and normalized path of a private provider URL, or null when it is not a URL or its
 * path contains dot-segments or percent-encoded path separators. Trailing slashes are trimmed.
 */
function parsePrivateProviderUrl(url: string): PrivateProviderUrlRoot | null {
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.origin === 'null') return null;
  if (rawPathname(trimmed) === null || privateProviderUrlPathIsUnsafe(trimmed)) return null;
  return { origin: parsed.origin, pathname: parsed.pathname.replace(/\/+$/, '') };
}

function isPathPrefix(prefix: string, pathname: string): boolean {
  if (prefix === '') return true;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Whether sending credentials stored for `storedUrl` to `url` would reach another host or leave
 * the stored URL's normalized path prefix. An unparseable URL counts as another host.
 */
export function privateProviderBaseUrlChanged(storedUrl: string, url: string): boolean {
  const stored = parsePrivateProviderUrl(storedUrl);
  const next = parsePrivateProviderUrl(url);
  if (stored === null || next === null) return true;
  return stored.origin !== next.origin || !isPathPrefix(stored.pathname, next.pathname);
}

/**
 * Whether sending credentials stored for `storedUrl` to `url` would reach another host. An
 * unparseable URL counts as another host.
 */
export function privateProviderOriginChanged(storedUrl: string, url: string): boolean {
  const stored = getPrivateProviderOrigin(storedUrl);
  return stored === null || stored !== getPrivateProviderOrigin(url);
}

/**
 * The origins the saved credentials of `definition` may be sent to: those of every API root of its
 * connection (`getByokPrivateProviderBaseUrls`). Unparseable URLs add none.
 */
export function getPrivateProviderOrigins(definition: ByokPrivateProviderDefinition): Set<string> {
  return new Set(
    getByokPrivateProviderBaseUrls(definition).flatMap(url => getPrivateProviderOrigin(url) ?? [])
  );
}

/** Whether `url` is on none of the hosts the saved credentials of `stored` may be sent to. */
export function isOutsidePrivateProviderOrigins(
  stored: ByokPrivateProviderDefinition,
  url: string
): boolean {
  const origin = getPrivateProviderOrigin(url);
  return origin === null || !getPrivateProviderOrigins(stored).has(origin);
}

/** Why the credentials saved with one definition cannot be kept for another. */
export type PrivateProviderCredentialsChange = 'type' | 'credentials_type' | 'host';

export const PRIVATE_PROVIDER_CREDENTIALS_CHANGE_MESSAGES = {
  type: 'Enter the credentials again to change the provider type',
  credentials_type: 'Enter the credentials again to change the credentials type',
  host: 'Enter the credentials again to use a different host',
} as const satisfies Record<PrivateProviderCredentialsChange, string>;

/**
 * Why `connection` cannot keep the credentials saved with `stored`, or null when it can: the
 * provider type and credentials type must stay.
 */
function findConnectionChange(
  stored: Pick<ByokPrivateProviderConnection, 'type' | 'credentials_type'>,
  connection: Pick<ByokPrivateProviderConnection, 'type' | 'credentials_type'>
): PrivateProviderCredentialsChange | null {
  if (stored.type !== connection.type) return 'type';
  if (stored.credentials_type !== connection.credentials_type) return 'credentials_type';
  return null;
}

/**
 * Why `next`, a definition or the connection of a form that is not complete yet, cannot keep the
 * credentials saved with `stored`, or null when it can: the provider type and credentials type
 * must stay, and every API root of `next` must match the host and normalized path of one the
 * credentials were saved for. Changing the base URL's host or path, the Bedrock region or the
 * Vertex AI location therefore needs the credentials entered again.
 */
export function findPrivateProviderCredentialsChange(
  stored: ByokPrivateProviderDefinition,
  next: ByokPrivateProviderDefinition | ByokPrivateProviderConnection
): PrivateProviderCredentialsChange | null {
  const change = findConnectionChange(stored, next);
  if (change) return change;
  const storedRoots = getByokPrivateProviderBaseUrls(stored).flatMap(
    url => parsePrivateProviderUrl(url) ?? []
  );
  const changed = getByokPrivateProviderBaseUrls(next).some(url => {
    const nextRoot = parsePrivateProviderUrl(url);
    return (
      nextRoot === null ||
      !storedRoots.some(
        root => root.origin === nextRoot.origin && root.pathname === nextRoot.pathname
      )
    );
  });
  return changed ? 'host' : null;
}

/**
 * Why model list request `url` for `connection` cannot use the credentials saved with `stored`,
 * or null when it can.
 */
export function findPrivateProviderModelsUrlChange(
  stored: ByokPrivateProviderDefinition,
  connection: ByokPrivateProviderConnection,
  url: string
): PrivateProviderCredentialsChange | null {
  const change = findConnectionChange(stored, connection);
  if (change) return change;
  const storedRoots = getByokPrivateProviderBaseUrls(stored).flatMap(
    rootUrl => parsePrivateProviderUrl(rootUrl) ?? []
  );
  const connectionRootsMatch = getByokPrivateProviderBaseUrls(connection).every(url => {
    const root = parsePrivateProviderUrl(url);
    return (
      root !== null &&
      storedRoots.some(
        storedRoot => storedRoot.origin === root.origin && storedRoot.pathname === root.pathname
      )
    );
  });
  if (!connectionRootsMatch) return 'host';
  const modelsUrl = parsePrivateProviderUrl(url);
  const modelsUrlMatches =
    modelsUrl !== null &&
    storedRoots.some(
      root => root.origin === modelsUrl.origin && isPathPrefix(root.pathname, modelsUrl.pathname)
    );
  return modelsUrlMatches ? null : 'host';
}
