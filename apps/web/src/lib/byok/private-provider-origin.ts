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
 * must stay, and every API root of `next` must be on a host the credentials were saved for.
 * Changing the base URL's host, the Bedrock region or the Vertex AI location therefore needs the
 * credentials entered again.
 */
export function findPrivateProviderCredentialsChange(
  stored: ByokPrivateProviderDefinition,
  next: ByokPrivateProviderDefinition | ByokPrivateProviderConnection
): PrivateProviderCredentialsChange | null {
  const change = findConnectionChange(stored, next);
  if (change) return change;
  const changed = getByokPrivateProviderBaseUrls(next).some(url =>
    isOutsidePrivateProviderOrigins(stored, url)
  );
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
  return (
    findConnectionChange(stored, connection) ??
    (isOutsidePrivateProviderOrigins(stored, url) ? 'host' : null)
  );
}
