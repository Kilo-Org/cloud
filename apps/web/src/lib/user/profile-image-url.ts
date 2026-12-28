import {
  isEmailLocalPartFallback,
  isSearchableDisplayName,
  preferredProfileDisplayName,
} from '@kilocode/uts-contracts';

export { isEmailLocalPartFallback, isSearchableDisplayName, preferredProfileDisplayName };

const MAX_IMAGE_URL_LENGTH = 2048;
export const MAX_SELF_SERVE_DISPLAY_NAME_LENGTH = 100;
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isDisallowedIpv4(host: string): boolean {
  const match = IPV4_LITERAL_RE.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isDisallowedIpv6(bracketedHost: string): boolean {
  const ip = bracketedHost.slice(1, -1).toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;
  return false;
}

function isDisallowedImageHost(hostname: string): boolean {
  if (!hostname) return true;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return isDisallowedIpv6(hostname);
  }
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  return isDisallowedIpv4(host);
}

/**
 * Validates and normalizes an optional profile picture URL. Only credential-free
 * HTTPS URLs pointing to public hosts whose normalized form fits within 2,048
 * characters are accepted.
 */
export function validHttpsImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IMAGE_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      isDisallowedImageHost(parsed.hostname) ||
      parsed.href.length > MAX_IMAGE_URL_LENGTH
    ) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Returns the trimmed replacement name when the stored name is not searchable
 * or is an email local-part fallback, and the incoming OAuth/SSO name is a
 * real searchable name (not an email local-part fallback for any provided
 * email).
 */
export function backfillSearchableDisplayName(
  existingName: unknown,
  incomingName: unknown,
  email?: string | null | readonly (string | null | undefined)[],
  incomingHandle?: string | null
): string | null {
  const existingIsLocalPart = isEmailLocalPartFallback(existingName, email);
  if (isSearchableDisplayName(existingName) && !existingIsLocalPart) {
    return null;
  }
  if (typeof incomingName !== 'string' || !isSearchableDisplayName(incomingName)) return null;
  const trimmedIncoming = incomingName.trim();
  if (isEmailLocalPartFallback(trimmedIncoming, email)) {
    return null;
  }
  if (
    existingIsLocalPart &&
    typeof incomingHandle === 'string' &&
    incomingHandle.trim().length > 0 &&
    trimmedIncoming.toLowerCase() === incomingHandle.trim().toLowerCase()
  ) {
    return null;
  }
  return trimmedIncoming;
}

export function validateEditableDisplayName(
  value: string
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: 'Display name is required' };
  }
  if (trimmed.length > MAX_SELF_SERVE_DISPLAY_NAME_LENGTH) {
    return {
      ok: false,
      error: `Display name must be ${MAX_SELF_SERVE_DISPLAY_NAME_LENGTH} characters or fewer`,
    };
  }
  if (/[@＠]/u.test(trimmed)) {
    return { ok: false, error: 'Display name cannot contain @' };
  }
  if (!isSearchableDisplayName(trimmed) || !/[\p{L}\p{N}]/u.test(trimmed)) {
    return { ok: false, error: 'Enter a valid display name' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Syncs `kilocode_users.google_user_name` from an interactive WorkOS SSO profile.
 * When `userEdited` is false, valid non-fallback IdP renames replace the stored name.
 * When `userEdited` is true, any searchable user-chosen name (including one matching an
 * email local part) is preserved; only non-searchable stored names are repaired.
 */
export function syncSsoDisplayName(
  existingName: unknown,
  incomingName: unknown,
  email?: string | null | readonly (string | null | undefined)[],
  options: { userEdited: boolean; incomingHandle?: string | null } = { userEdited: false }
): string | null {
  if (options.userEdited) {
    if (isSearchableDisplayName(existingName)) return null;
    return backfillSearchableDisplayName(existingName, incomingName, email, options.incomingHandle);
  }
  if (typeof incomingName !== 'string' || !isSearchableDisplayName(incomingName)) return null;
  const trimmedIncoming = incomingName.trim();
  if (isEmailLocalPartFallback(trimmedIncoming, email)) {
    return null;
  }
  if (
    typeof options.incomingHandle === 'string' &&
    options.incomingHandle.trim().length > 0 &&
    trimmedIncoming.toLowerCase() === options.incomingHandle.trim().toLowerCase()
  ) {
    return null;
  }
  const existingTrimmed = typeof existingName === 'string' ? existingName.trim() : '';
  if (existingTrimmed === trimmedIncoming) return null;
  return trimmedIncoming;
}
