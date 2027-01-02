import type {
  ByokPrivateProviderConnection,
  ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import { getByokPrivateProviderBaseUrls } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';

/** Strips the characters `new URL()` strips from the ends of its input: C0 controls and space. */
function trimUrl(url: string): string {
  let start = 0;
  let end = url.length;
  while (start < end && url.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end -= 1;
  return url.slice(start, end);
}

/** The origin of a private provider URL; null when it is not a URL. */
export function getPrivateProviderOrigin(url: string): string | null {
  try {
    const { origin } = new URL(trimUrl(url));
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

type PrivateProviderUrlRoot = { origin: string; pathname: string };
type PrivateProviderRawUrl = { origin: string; rawPath: string };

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

function pathHasUnsafeSegments(path: string): boolean {
  return (
    /[\t\n\r]/.test(path) ||
    /%2e|%2f|%5c/i.test(path) ||
    path.split(/[\\/]/).some(segment => segment === '.' || segment === '..')
  );
}

function withoutRawPathPrefix(path: string, prefix: string | null): string {
  if (prefix === null || prefix === '') return path;
  if (path === prefix) return '';
  const boundary = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return path.startsWith(boundary) ? path.slice(boundary.length) : path;
}

/**
 * Whether a URL or URL reference path contains dot-segments or percent-encoded path separators.
 * Call before resolving a relative reference, since URL parsing resolves dot-segments.
 */
export function privateProviderUrlPathIsUnsafe(url: string): boolean {
  const trimmed = trimUrl(url);
  if (/[\t\n\r]/.test(trimmed)) return true;
  const path = rawPathname(trimmed) ?? trimmed.split(/[?#]/, 1)[0];
  return pathHasUnsafeSegments(path);
}

/**
 * Whether a URL reference contains dot-segments or percent-encoded path separators beyond the raw
 * path of `baseUrl`. A reference that stays under the stored base path may repeat separators that
 * path already holds. Call before resolving a relative reference, since URL parsing resolves
 * dot-segments.
 */
export function privateProviderUrlPathIsUnsafeRelativeTo(url: string, baseUrl: string): boolean {
  const trimmed = trimUrl(url);
  if (/[\t\n\r]/.test(trimmed)) return true;
  const path = rawPathname(trimmed) ?? trimmed.split(/[?#]/, 1)[0];
  const basePath = rawPathname(trimUrl(baseUrl));
  return pathHasUnsafeSegments(withoutRawPathPrefix(path, basePath));
}

/**
 * The origin and normalized path of a private provider URL, or null when it is not a URL or its
 * path contains dot-segments or percent-encoded path separators. Trailing slashes are trimmed.
 */
function parsePrivateProviderUrl(url: string): PrivateProviderUrlRoot | null {
  const trimmed = trimUrl(url);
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

function parsePrivateProviderRawUrl(url: string): PrivateProviderRawUrl | null {
  const trimmed = trimUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.origin === 'null') return null;
  const rawPath = rawPathname(trimmed);
  if (rawPath === null) return null;
  return { origin: parsed.origin, rawPath };
}

function isPathPrefix(prefix: string, pathname: string): boolean {
  if (prefix === '') return true;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function rawPathIsWithinRoot(rootPath: string, path: string): boolean {
  if (rootPath === path) return true;
  const prefix = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;
  if (!path.startsWith(prefix)) return false;
  return !pathHasUnsafeSegments(path.slice(prefix.length));
}

/**
 * Whether sending credentials stored for `storedUrl` to `url` would reach another host or leave
 * the stored URL's normalized path prefix. An unparseable URL counts as another host. A stored
 * path with ambiguous segments may still be reused for its exact raw path and paths below it.
 */
export function privateProviderBaseUrlChanged(storedUrl: string, url: string): boolean {
  const stored = parsePrivateProviderUrl(storedUrl);
  const next = parsePrivateProviderUrl(url);
  if (stored !== null && next !== null) {
    return stored.origin !== next.origin || !isPathPrefix(stored.pathname, next.pathname);
  }
  if (stored !== null || next !== null) return true;
  const storedRaw = parsePrivateProviderRawUrl(storedUrl);
  const nextRaw = parsePrivateProviderRawUrl(url);
  if (storedRaw === null || nextRaw === null) return true;
  if (storedRaw.origin !== nextRaw.origin) return true;
  return !rawPathIsWithinRoot(storedRaw.rawPath, nextRaw.rawPath);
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
  const storedUrls = getByokPrivateProviderBaseUrls(stored);
  const storedRoots = storedUrls.flatMap(url => parsePrivateProviderUrl(url) ?? []);
  const storedRawRoots = storedUrls.flatMap(url =>
    parsePrivateProviderUrl(url) === null ? (parsePrivateProviderRawUrl(url) ?? []) : []
  );
  const changed = getByokPrivateProviderBaseUrls(next).some(url => {
    const nextRoot = parsePrivateProviderUrl(url);
    if (
      nextRoot !== null &&
      storedRoots.some(
        root => root.origin === nextRoot.origin && root.pathname === nextRoot.pathname
      )
    ) {
      return false;
    }
    const nextRaw = parsePrivateProviderRawUrl(url);
    return !(
      nextRaw !== null &&
      storedRawRoots.some(
        root => root.origin === nextRaw.origin && root.rawPath === nextRaw.rawPath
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
  const storedUrls = getByokPrivateProviderBaseUrls(stored);
  const storedRoots = storedUrls.flatMap(rootUrl => parsePrivateProviderUrl(rootUrl) ?? []);
  const storedRawRoots = storedUrls.flatMap(rootUrl =>
    parsePrivateProviderUrl(rootUrl) === null ? (parsePrivateProviderRawUrl(rootUrl) ?? []) : []
  );
  const connectionRootsMatch = getByokPrivateProviderBaseUrls(connection).every(url => {
    const root = parsePrivateProviderUrl(url);
    if (
      root !== null &&
      storedRoots.some(
        storedRoot => storedRoot.origin === root.origin && storedRoot.pathname === root.pathname
      )
    ) {
      return true;
    }
    const raw = parsePrivateProviderRawUrl(url);
    return (
      raw !== null &&
      storedRawRoots.some(
        storedRaw => storedRaw.origin === raw.origin && storedRaw.rawPath === raw.rawPath
      )
    );
  });
  if (!connectionRootsMatch) return 'host';
  const modelsUrl = parsePrivateProviderUrl(url);
  if (
    modelsUrl !== null &&
    storedRoots.some(
      root => root.origin === modelsUrl.origin && isPathPrefix(root.pathname, modelsUrl.pathname)
    )
  ) {
    return null;
  }
  const modelsUrlRaw = parsePrivateProviderRawUrl(url);
  const modelsUrlMatchesRaw =
    modelsUrlRaw !== null &&
    storedRawRoots.some(
      root =>
        root.origin === modelsUrlRaw.origin &&
        rawPathIsWithinRoot(root.rawPath, modelsUrlRaw.rawPath)
    );
  return modelsUrlMatchesRaw ? null : 'host';
}
